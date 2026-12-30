pub(in crate::auto) mod classify;
mod gate;
mod models;
mod route;
pub(crate) mod sticky;

use std::collections::HashMap;
use std::sync::{Arc, Mutex as SyncMutex, RwLock as SyncRwLock};
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use reqwest::Client;
use serde_json::Value;

use crate::history::History;

use super::action::{Reject, Turn};
use super::body;
use super::catalog::{self, CachedCatalog, CatalogCache, Tiers};
use super::hints::{Hints, TierPolicy};
use super::jev::Complexity;
use super::metrics;
use super::stall;

use super::catalog::{BudgetAction, RequestShape};
use super::session::SessionChoice;
use classify::{ClassifyCtx, ClassifyTurn};
use gate::SessionGate;
use route::{RepeatCompact, RouteCtx, RoutePlan};
use sticky::{apply as apply_sticky, cap_for_budget_with, StickyOutcome, StickyPlan};

const SESSION_TTL: Duration = Duration::from_secs(60 * 60);
const CATALOG_TTL: Duration = Duration::from_secs(10 * 60);
const CLASSIFIER_FAILURE_REASON: &str = "classifier_failure";

struct ClassifierApplyTrace {
    consulted: bool,
    pick_model: Option<String>,
    had_session: bool,
    tier_overridden: bool,
}

fn classifier_outcome_counts_as_win(classify_reason: Option<&str>) -> bool {
    match classify_reason {
        None => true,
        Some(reason) => {
            let trigger = super::routing::normalize_trigger(Some(reason));
            trigger == "classify" || trigger == "reclassify"
        }
    }
}

fn finalize_step_classifier(
    mut classifier: Option<super::calls::ClassifierRecord>,
    trace: ClassifierApplyTrace,
    served_model: &str,
    final_reason: &Option<String>,
    classify_reason: Option<&str>,
    step: super::ml_composition::StepClassifier,
) -> (Option<super::calls::ClassifierRecord>, Option<String>) {
    let won = classifier_outcome_counts_as_win(classify_reason);
    if let Some(row) = classifier.as_mut() {
        row.applied = trace.consulted
            && won
            && trace.pick_model.as_ref().is_some_and(|pick| {
                !trace.tier_overridden && super::catalog::ids_match(pick, served_model)
            });
    }
    let applied = classifier.as_ref().is_some_and(|row| row.applied);
    let decided_by = if step != super::ml_composition::StepClassifier::LocalModel {
        None
    } else if applied {
        Some(if trace.had_session {
            "reclassify".to_string()
        } else {
            "classify".to_string()
        })
    } else {
        let when_absent = if trace.consulted {
            "sticky"
        } else {
            "session_reuse"
        };
        super::routing::local_model_decided_by(step, final_reason.as_deref(), when_absent)
    };
    (classifier, decided_by)
}
const COMPACT_NOT_APPLIED_REASON: &str = "compact_not_applied";

#[derive(Clone)]
pub struct Auto {
    tiers: Tiers,
    sessions: Arc<SyncMutex<super::session::Sessions>>,
    catalog: Arc<SyncRwLock<CatalogCache>>,
    catalog_fetch: Arc<Mutex<()>>,
    gates: Arc<SyncMutex<HashMap<String, Arc<Mutex<()>>>>>,
    ledger: Arc<SyncMutex<super::ledger::BudgetLedger>>,
    calls: Arc<SyncMutex<super::calls::CallStore>>,
}

impl Auto {
    pub fn new(tiers: Tiers) -> Self {
        Self {
            tiers,
            sessions: Arc::new(SyncMutex::new(super::session::Sessions::new(SESSION_TTL))),
            catalog: Arc::new(SyncRwLock::new(CatalogCache::new(CATALOG_TTL))),
            catalog_fetch: Arc::new(Mutex::new(())),
            gates: Arc::new(SyncMutex::new(HashMap::new())),
            ledger: Arc::new(SyncMutex::new(super::ledger::BudgetLedger::new(
                SESSION_TTL,
            ))),
            calls: Arc::new(SyncMutex::new(super::calls::CallStore::default())),
        }
    }

    pub fn tiers(&self) -> &Tiers {
        &self.tiers
    }

    pub(super) fn catalog_read(&self) -> std::sync::RwLockReadGuard<'_, CatalogCache> {
        self.catalog
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn record_catalog_failure(&self) {
        self.catalog
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .record_failure();
    }

    pub fn cached_catalog(&self) -> Option<Arc<CachedCatalog>> {
        self.catalog_read().fresh_arc()
    }

    pub async fn cached_models(&self) -> Option<crate::providers::openrouter::OpenRouterModels> {
        self.catalog_read().fresh()
    }

    pub fn seed_catalog_sync(
        &self,
        models: crate::providers::openrouter::OpenRouterModels,
    ) -> Arc<CachedCatalog> {
        self.catalog
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .store(models)
    }

    fn gate(&self, session_id: &str) -> SessionGate {
        SessionGate::new(Arc::clone(&self.gates), session_id)
    }

    pub fn mark_awaiting_compact(&self, session_id: &str) {
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        if let Some(mut choice) = sessions.get(session_id) {
            choice.awaiting_compact = true;
            choice.seen = Instant::now();
            sessions.insert(session_id.to_string(), choice);
        }
    }

    pub fn mark_compact_issued(&self, session_id: &str) {
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        if let Some(mut choice) = sessions.get(session_id) {
            choice.awaiting_compact = true;
            choice.compact_issued = true;
            choice.seen = Instant::now();
            sessions.insert(session_id.to_string(), choice);
        }
    }

    pub fn mark_compaction_unapplied(&self, session_id: &str) {
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        if let Some(mut choice) = sessions.get(session_id) {
            choice.awaiting_compact = false;
            choice.compact_issued = false;
            choice.compact_suppressed = true;
            choice.compact_suppressed_requests = 0;
            choice.seen = Instant::now();
            sessions.insert(session_id.to_string(), choice);
        }
    }

    pub fn rearm_compaction(&self, session_id: &str) {
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        if let Some(mut choice) = sessions.get(session_id) {
            if choice.compact_suppressed {
                choice.compact_suppressed = false;
                choice.compact_suppressed_requests = 0;
                choice.seen = Instant::now();
                sessions.insert(session_id.to_string(), choice);
            }
        }
    }

    pub fn tick_compaction_cooldown(&self, session_id: &str, cooldown_requests: u32) {
        if cooldown_requests == 0 {
            return;
        }
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        if let Some(mut choice) = sessions.get(session_id) {
            if !choice.compact_suppressed {
                return;
            }
            choice.compact_suppressed_requests =
                choice.compact_suppressed_requests.saturating_add(1);
            if choice.compact_suppressed_requests >= cooldown_requests {
                choice.compact_suppressed = false;
                choice.compact_suppressed_requests = 0;
            }
            sessions.insert(session_id.to_string(), choice);
        }
    }

    pub fn bind_budget_key(&self, session_key: &str, budget_key: &str) {
        if let Ok(mut ledger) = self.ledger.lock() {
            ledger.bind(session_key, budget_key);
        }
    }

    pub fn bind_hints(&self, session_key: Option<&str>, hints: &Hints) {
        let Some(budget_key) = hints.budget_key.as_deref() else {
            return;
        };
        let Ok(mut ledger) = self.ledger.lock() else {
            return;
        };
        match session_key {
            Some(session) => ledger.bind(session, budget_key),
            None => ledger.touch(budget_key),
        }
        if let Some(micros) = hints.budget_micros.filter(|&m| m > 0) {
            ledger.set_limit(budget_key, micros);
        }
    }

    pub fn effective_budget(&self, budget_key: Option<&str>) -> Budget {
        let configured = Budget {
            micros: self.tiers.session_budget_micros,
            action: self.tiers.session_budget_action,
            from_header: false,
        };
        let Some(limit) = budget_key
            .and_then(|key| self.ledger.lock().ok()?.limit(key))
            .filter(|&limit| limit > 0)
        else {
            return configured;
        };
        if configured.micros > 0 && configured.micros < limit {
            return configured;
        }
        Budget {
            micros: limit,
            action: BudgetAction::Reject,
            from_header: true,
        }
    }

    pub fn budget_status(
        &self,
        session_key: Option<&str>,
        budget_key: Option<&str>,
    ) -> Option<(u64, u64)> {
        let key = budget_key
            .map(str::to_string)
            .or_else(|| session_key.and_then(|id| self.budget_key_of(id)));
        let budget = self.effective_budget(key.as_deref());
        if budget.micros == 0 {
            return None;
        }
        let spent = match key.as_deref() {
            Some(key) => self.budget_spent(key),
            None => session_key
                .map(|id| self.session_cost_micros(id))
                .unwrap_or(0),
        };
        Some((budget.micros, spent))
    }

    pub fn budget_spent(&self, budget_key: &str) -> u64 {
        self.ledger
            .lock()
            .map(|mut ledger| ledger.spent(budget_key))
            .unwrap_or(0)
    }

    pub fn add_cost(&self, session_key: Option<&str>, budget_key: Option<&str>, micros: u64) {
        if micros == 0 {
            return;
        }
        if let Some(key) = budget_key {
            if let Ok(mut ledger) = self.ledger.lock() {
                ledger.add(key, micros);
            }
            return;
        }
        if let Some(session) = session_key {
            self.add_session_cost(session, micros);
        }
    }

    pub async fn restore_budget_key(&self, history: &History, budget_key: &str) {
        if !history.enabled() {
            return;
        }
        let known = self
            .ledger
            .lock()
            .map(|mut ledger| ledger.is_restored(budget_key))
            .unwrap_or(true);
        if known {
            return;
        }
        match history.budget_spent_micros(budget_key).await {
            Ok(micros) => {
                if let Ok(mut ledger) = self.ledger.lock() {
                    ledger.seed(budget_key, micros.unwrap_or(0));
                }
            }
            Err(err) => tracing::warn!(%err, "budget spend restore failed"),
        }
    }

    /// Updates the in-memory budget/session ledger and returns `(spent_after, db_spend_to_persist)` so callers
    /// can coalesce `budget_spend` into a single SQLite transaction alongside `calls` and `autoroute_calls`.
    pub fn charge_in_memory(
        &self,
        session_key: Option<&str>,
        budget_key: Option<&str>,
        micros: u64,
    ) -> (Option<u64>, Option<(String, u64)>) {
        let key = budget_key
            .map(str::to_string)
            .or_else(|| session_key.and_then(|id| self.budget_key_of(id)));
        let Some(key) = key else {
            self.add_cost(session_key, budget_key, micros);
            return (None, None);
        };
        let after = self.ledger.lock().ok().map(|mut ledger| {
            if micros > 0 {
                ledger.add(&key, micros);
            }
            ledger.spent(&key)
        });
        let persist = (micros > 0).then_some((key, micros));
        (after, persist)
    }

    /// Charges a call and returns the budget key's spend once it was charged (micro-USD), under one lock so
    /// overlapping calls each see a value that includes their own cost. `None` when the call has no budget key.
    pub fn charge(
        &self,
        history: &History,
        session_key: Option<&str>,
        budget_key: Option<&str>,
        micros: u64,
    ) -> Option<u64> {
        let (after, persist) = self.charge_in_memory(session_key, budget_key, micros);
        if let Some((key, amount)) = persist {
            history.add_budget_spend(key, amount);
        }
        after
    }

    pub fn record_call_persisted(&self, history: &History, call: super::calls::PersistedCall) {
        let key = call.budget_key.clone().or_else(|| {
            call.session_id
                .as_deref()
                .and_then(|id| self.budget_key_of(id))
        });
        history.record_call_row(
            &call.request_id,
            call.session_id.as_deref(),
            key.as_deref(),
            &call.row,
        );
        self.record_call(call.request_id, call.row);
    }

    pub fn record_call(&self, request_id: String, row: super::calls::CallRow) {
        if let Ok(mut calls) = self.calls.lock() {
            calls.insert(request_id, row);
        }
    }

    pub fn call(&self, request_id: &str) -> Option<super::calls::CallRow> {
        self.calls.lock().ok()?.get(request_id)
    }

    pub fn budget_key_of(&self, session_key: &str) -> Option<String> {
        self.ledger.lock().ok()?.key_for(session_key)
    }

    pub fn mark_text_tool_call_escalate(&self, session_id: &str) {
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        let mut choice = sessions.get(session_id).unwrap_or_else(|| {
            SessionChoice::fresh(self.tiers.mid.clone(), Vec::new(), "unset".to_string())
        });
        let base = choice
            .escalate_band
            .as_deref()
            .filter(|_| choice.escalate_remaining > 0)
            .unwrap_or(choice.sticky_band.as_str());
        let next = catalog::bump_band(base).to_string();
        choice.escalate_band = Some(next.clone());
        choice.escalate_remaining = self.tiers.escalate_turns.max(1);
        choice.last_stall = Some("text_tool_call".to_string());
        if choice.model.is_empty()
            || catalog::band_rank(&choice.sticky_band) < catalog::band_rank(&next)
        {
            choice.model = self.tiers.slug(&next);
        }
        choice.seen = Instant::now();
        sessions.insert(session_id.to_string(), choice);
    }

    pub fn clear_awaiting_compact(&self, session_id: &str) {
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        if let Some(mut choice) = sessions.get(session_id) {
            choice.awaiting_compact = false;
            choice.seen = Instant::now();
            sessions.insert(session_id.to_string(), choice);
        }
    }

    pub fn session_cost_micros(&self, session_key: &str) -> u64 {
        if let Some(budget_key) = self.budget_key_of(session_key) {
            return self
                .ledger
                .lock()
                .map(|mut ledger| ledger.spent(&budget_key))
                .unwrap_or(0);
        }
        let restored = self
            .ledger
            .lock()
            .ok()
            .and_then(|mut ledger| ledger.restored(session_key))
            .unwrap_or(0);
        let Ok(mut sessions) = self.sessions.lock() else {
            return restored;
        };
        sessions
            .get(session_key)
            .map(|row| row.cost_micros)
            .unwrap_or(0)
            .saturating_add(restored)
    }

    pub fn add_session_cost(&self, session_key: &str, micros: u64) {
        if micros == 0 {
            return;
        }
        if let Some(budget_key) = self.budget_key_of(session_key) {
            if let Ok(mut ledger) = self.ledger.lock() {
                ledger.add(&budget_key, micros);
            }
            return;
        }
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        let mut row = sessions.get(session_key).unwrap_or_else(|| {
            SessionChoice::fresh(self.tiers.mid.clone(), Vec::new(), "unset".to_string())
        });
        if row.model.is_empty() {
            row.model = self.tiers.mid.clone();
        }
        row.cost_micros = row.cost_micros.saturating_add(micros);
        row.seen = Instant::now();
        sessions.insert(session_key.to_string(), row);
    }

    pub fn sync_session_cost_floor(&self, session_key: &str, floor_micros: u64) {
        if self.budget_key_of(session_key).is_some() {
            return;
        }
        if let Ok(mut ledger) = self.ledger.lock() {
            ledger.restore(session_key, floor_micros);
        }
        if floor_micros == 0 {
            return;
        }
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        let Some(mut row) = sessions.peek(session_key) else {
            return;
        };
        if floor_micros > row.cost_micros {
            row.cost_micros = floor_micros;
            row.seen = Instant::now();
            sessions.insert(session_key.to_string(), row);
        }
    }

    pub fn session_has_spend(&self, session_key: &str) -> bool {
        if self.budget_key_of(session_key).is_some() {
            return true;
        }
        if self
            .ledger
            .lock()
            .ok()
            .and_then(|mut ledger| ledger.restored(session_key))
            .is_some()
        {
            return true;
        }
        self.session_cost_micros(session_key) > 0
    }

    pub fn seed_session(&self, session_key: &str, choice: SessionChoice) {
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        sessions.insert(session_key.to_string(), choice);
    }

    pub fn session_snapshot(&self, session_key: &str) -> Option<SessionChoice> {
        let Ok(mut sessions) = self.sessions.lock() else {
            return None;
        };
        sessions.peek(session_key)
    }

    pub fn latest_session_id(&self) -> Option<String> {
        let Ok(mut sessions) = self.sessions.lock() else {
            return None;
        };
        sessions.latest_id()
    }

    pub async fn seed_catalog(&self, models: crate::providers::openrouter::OpenRouterModels) {
        self.seed_catalog_sync(models);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    pub micros: u64,
    pub action: BudgetAction,
    /// The limit came from the request's `x-octo-budget-usd` header, not from the config.
    pub from_header: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Limits {
    pub budget_micros: u64,
    pub max_band: Option<&'static str>,
    pub fixed: bool,
    /// Set when the model was picked by the context-window upgrade: the price rule must not swap it back.
    pub no_swap: bool,
    pub shape: RequestShape,
}

pub struct DecideRequest<'a> {
    pub auto: &'a Auto,
    pub history: &'a History,
    pub client: &'a Client,
    pub decisions_url: &'a str,
    pub api_key: &'a str,
    pub body: Value,
    pub allow_compact: bool,
    pub ml_composition: Option<&'a super::MlCompositionState>,
    pub step_classifier: super::StepClassifier,
}

pub fn request_shape(body: &Value) -> RequestShape {
    RequestShape {
        input_tokens: metrics::estimate_tokens(models::counted_bytes(body)),
        output_tokens: body::max_tokens(body).min(1024),
    }
}

pub async fn decide(req: DecideRequest<'_>) -> Turn {
    decide_with(req, &Hints::default()).await
}

pub async fn decide_with(mut req: DecideRequest<'_>, hints: &Hints) -> Turn {
    let preferred = body::preferred_model(&req.body);
    let all_tools = body::tool_names(&req.body);
    let reserve = body::max_tokens(&req.body);
    let client_tokens = metrics::estimate_tokens(models::counted_bytes(&req.body));
    let actor = body::session_key(&req.body);
    if hints.budget_key.is_none() {
        if let Some(id) = actor.as_deref() {
            if req.history.enabled() && !req.auto.session_has_spend(id) {
                if let Ok(floor) = req.history.session_cost_micros(id).await {
                    req.auto.sync_session_cost_floor(id, floor);
                }
            }
        }
    }
    let _session_turn = match actor.as_deref() {
        Some(id) => Some(req.auto.gate(id).acquire().await),
        None => None,
    };
    let loaded = models::load(req.auto, req.client, req.decisions_url).await;
    let catalog = loaded.as_deref();
    let mut choice = match actor.as_deref() {
        Some(id) => req
            .auto
            .sessions
            .lock()
            .ok()
            .and_then(|mut sessions| sessions.get(id)),
        None => None,
    };
    let cooldown = req.auto.tiers.compact_cooldown_requests;
    if let (Some(id), Some(row)) = (actor.as_ref(), choice.as_mut()) {
        if row.compact_suppressed && cooldown > 0 {
            req.auto.tick_compaction_cooldown(id, cooldown);
            row.compact_suppressed_requests = row.compact_suppressed_requests.saturating_add(1);
            if row.compact_suppressed_requests >= cooldown {
                row.compact_suppressed = false;
                row.compact_suppressed_requests = 0;
            }
        }
    }
    let mut allow_compact =
        req.allow_compact && !choice.as_ref().is_some_and(|row| row.compact_suppressed);
    let mut compact_event: Option<&'static str> = None;
    let raw_text = body::last_user_text(&req.body);
    let question = body::strip_question_noise(&raw_text);
    let persist = !all_tools.is_empty();
    let tier_before = choice
        .as_ref()
        .map(|row| row.sticky_band.clone())
        .unwrap_or_else(|| "unset".to_string());

    let budget_key = hints
        .budget_key
        .clone()
        .or_else(|| actor.as_deref().and_then(|id| req.auto.budget_key_of(id)));
    let spent = match budget_key.as_deref() {
        Some(key) => req.auto.budget_spent(key),
        None => actor
            .as_ref()
            .map(|id| req.auto.session_cost_micros(id))
            .unwrap_or(0),
    };
    let budget = req.auto.effective_budget(budget_key.as_deref());
    if budget.micros > 0 && spent >= budget.micros && budget.action == BudgetAction::Reject {
        return Turn::Reject(Reject {
            budget_micros: budget.micros,
            spent_micros: spent,
            budget_key: budget_key.clone(),
            from_header: budget.from_header,
        });
    }
    let max_band = match hints.policy {
        TierPolicy::Ceiling | TierPolicy::Fixed => hints.tier,
        TierPolicy::Auto => None,
    };
    let budget_shape = RequestShape {
        input_tokens: client_tokens,
        output_tokens: reserve.min(1024),
    };
    let limits = Limits {
        budget_micros: budget.micros,
        max_band,
        fixed: hints.policy == TierPolicy::Fixed,
        no_swap: false,
        shape: budget_shape,
    };

    if body::is_permission_check(&raw_text) {
        let row = choice.as_ref();
        let model = row
            .map(|row| row.model.clone())
            .filter(|model| !model.is_empty())
            .or_else(|| preferred.clone())
            .unwrap_or_else(|| req.auto.tiers.mid.clone());
        let mut plan = RoutePlan {
            model,
            tools: row
                .map(|row| row.tools.clone())
                .unwrap_or_else(|| all_tools.clone()),
            reason: Some("permission_check".to_string()),
            tier_before,
            reserve,
            allow_compact,
            persist: false,
            sticky_band: row
                .map(|row| row.sticky_band.clone())
                .unwrap_or_else(|| "unset".to_string()),
            escalate_remaining: row.map(|row| row.escalate_remaining).unwrap_or(0),
            escalate_band: row.and_then(|row| row.escalate_band.clone()),
            last_stall: row.and_then(|row| row.last_stall.clone()),
            pending_down_band: row.and_then(|row| row.pending_down_band.clone()),
            down_count: row.map(|row| row.down_count).unwrap_or(0),
            trimmed_from_tokens: None,
            spent_micros: spent,
            limits: limits.clone(),
            classifier: None,
            decided_by: super::routing::local_model_decided_by(
                req.step_classifier,
                Some("permission_check"),
                "permission_check",
            ),
            step_classifier: req.step_classifier,
        };
        clamp_plan(&mut plan, &req.auto.tiers);
        return route::run(RouteCtx {
            auto: req.auto,
            body: req.body,
            session_key: actor.as_deref(),
            catalog,
            previous_model: row.map(|row| row.model.clone()),
            plan,
        });
    }

    if body::is_housekeeping(&raw_text) {
        return low_no_sticky(LowNoSticky {
            auto: req.auto,
            body: req.body,
            session_key: actor.as_deref(),
            catalog,
            choice: choice.as_ref(),
            preferred: preferred.as_deref(),
            all_tools: &all_tools,
            client_tokens,
            tier_before,
            reserve,
            allow_compact,
            reason_base: "housekeeping",
            trim: true,
            persist: false,
            spent_micros: spent,
            limits: limits.clone(),
            step_classifier: req.step_classifier,
        });
    }

    if req.auto.tiers.background_by_client_model
        && body::bg_signal(
            preferred.as_deref(),
            &req.auto.tiers.background_model_patterns,
        )
    {
        return low_no_sticky(LowNoSticky {
            auto: req.auto,
            body: req.body,
            session_key: actor.as_deref(),
            catalog,
            choice: choice.as_ref(),
            preferred: preferred.as_deref(),
            all_tools: &all_tools,
            client_tokens,
            tier_before,
            reserve,
            allow_compact,
            reason_base: "background_model",
            trim: true,
            persist: false,
            spent_micros: spent,
            limits: limits.clone(),
            step_classifier: req.step_classifier,
        });
    }

    let mut forced_reason = None;
    if let Some(row) = choice.clone() {
        if row.awaiting_compact {
            if metrics::dropped(row.prev_input_tokens_est, client_tokens) {
                choice = None;
                forced_reason = Some("reclassify".to_string());
            } else if row.compact_issued {
                tracing::warn!(
                    session_id = actor.as_deref().unwrap_or(""),
                    input_tokens_est = client_tokens,
                    previous_input_tokens_est = row.prev_input_tokens_est,
                    "autoroute compaction was not applied by the client; forwarding normally and suppressing further compaction until the context shrinks"
                );
                if let Some(id) = actor.as_ref() {
                    req.auto.mark_compaction_unapplied(id);
                }
                compact_event = Some(COMPACT_NOT_APPLIED_REASON);
                allow_compact = false;
            } else if allow_compact {
                let served = route::serve(&req.auto.tiers, &limits, catalog, reserve, &row.model);
                body::shape_in_place(
                    &mut req.body,
                    body::ShapeInPlacePlan {
                        model: &served.model,
                        previous_model: Some(served.model.as_str()),
                        catalog,
                        provider_order: &req.auto.tiers.provider_order,
                        allow_fallbacks: req.auto.tiers.allow_fallbacks,
                        strip_fields: &req.auto.tiers.strip_fields,
                        require_parameters: req.auto.tiers.require_parameters,
                        default_max_tokens: req.auto.tiers.default_max_tokens,
                    },
                );
                tracing::debug!(input_tokens_est = client_tokens, "autoroute compact");
                if let Some(id) = actor.as_ref() {
                    req.auto.mark_compact_issued(id);
                }
                return route::repeat_compact(RepeatCompact {
                    auto: req.auto,
                    body: req.body,
                    model: &served.model,
                    decided_tier: served.decided_tier,
                    catalog,
                    limits: &limits,
                    step_classifier: req.step_classifier,
                });
            } else if let Some(id) = actor.as_deref() {
                req.auto.clear_awaiting_compact(id);
            }
        }
    }

    if let (TierPolicy::Fixed, Some(band)) = (hints.policy, hints.tier) {
        let is_small = band == "small";
        let mut sticky = StickyOutcome {
            model: req.auto.tiers.slug(band),
            sticky_band: band.to_string(),
            escalate_remaining: 0,
            escalate_band: None,
            last_stall: None,
            pending_down_band: None,
            down_count: 0,
            reason: Some("hint".to_string()),
        };
        if !is_small {
            cap_for_budget_with(
                &mut sticky,
                &req.auto.tiers,
                limits.budget_micros,
                spent,
                budget_shape,
            );
        }
        let mut route_limits = limits.clone();
        if is_small {
            route_limits.fixed = true;
            route_limits.no_swap = true;
        }
        let row = choice.as_ref();
        return route::run(RouteCtx {
            auto: req.auto,
            previous_model: row.map(|row| row.model.clone()),
            body: req.body,
            session_key: actor.as_deref(),
            catalog,
            plan: RoutePlan {
                model: sticky.model,
                tools: row
                    .map(|row| row.tools.clone())
                    .unwrap_or_else(|| all_tools.clone()),
                reason: compact_event.map(str::to_string).or(sticky.reason),
                tier_before,
                reserve,
                allow_compact: if is_small { false } else { allow_compact },
                persist: if is_small { false } else { persist },
                sticky_band: sticky.sticky_band,
                escalate_remaining: 0,
                escalate_band: None,
                last_stall: None,
                pending_down_band: None,
                down_count: 0,
                trimmed_from_tokens: None,
                spent_micros: spent,
                limits: route_limits,
                classifier: None,
                decided_by: super::routing::local_model_decided_by(
                    req.step_classifier,
                    Some("hint"),
                    "hint",
                ),
                step_classifier: req.step_classifier,
            },
        });
    }

    let stall = stall::detect(&req.body, req.auto.tiers.stall_window);
    let tool_results_only = body::last_user_tool_results_only(&req.body);
    let current_tier = choice
        .as_ref()
        .map(|row| row.sticky_band.as_str())
        .unwrap_or("unset");
    let classify_ctx = ClassifyCtx {
        auto: req.auto,
        history: req.history,
        session_id: actor.clone(),
        budget_key: budget_key.clone(),
        client: req.client,
        decisions_url: req.decisions_url,
        api_key: req.api_key,
        body: &req.body,
        question: &question,
        all_tools: &all_tools,
        tiers: &req.auto.tiers,
        current_tier,
        task: hints.task.as_deref(),
        ml_composition: req.ml_composition,
        step_classifier: req.step_classifier,
    };

    if let Some(row) = hold_without_classify(HoldWithoutClassify {
        choice: choice.as_ref(),
        stall,
        tool_results_only,
        question_text: &question,
    }) {
        return route::run(RouteCtx {
            auto: req.auto,
            body: req.body,
            session_key: actor.as_deref(),
            catalog,
            previous_model: Some(row.model.clone()),
            plan: session_plan_budget(SessionPlanBudget {
                row: &row,
                tier_before,
                reason: compact_event.map(str::to_string),
                reserve,
                allow_compact,
                persist,
                spent,
                tiers: &req.auto.tiers,
                shape: budget_shape,
                limits: &limits,
                step_classifier: req.step_classifier,
            }),
        });
    }

    let subagent_unset = choice
        .as_ref()
        .is_none_or(|row| row.sticky_band == "unset" || row.model.is_empty());
    if subagent_unset
        && !hints.has_tier()
        && actor.as_deref().is_some_and(body::is_subagent_key)
        && !question.trim().is_empty()
        && stall.is_none()
    {
        return low_no_sticky(LowNoSticky {
            auto: req.auto,
            body: req.body,
            session_key: actor.as_deref(),
            catalog,
            choice: choice.as_ref(),
            preferred: preferred.as_deref(),
            all_tools: &all_tools,
            client_tokens,
            tier_before,
            reserve,
            allow_compact,
            reason_base: "subagent_default",
            trim: false,
            persist,
            spent_micros: spent,
            limits: limits.clone(),
            step_classifier: req.step_classifier,
        });
    }

    let mut classifier_failed = false;
    let mut step_classifier: Option<super::calls::ClassifierRecord> = None;
    let mut hint_pick_model: Option<String> = None;
    let hint_start = match hints.tier {
        Some(band) if subagent_unset => {
            let mut complexity = band_complexity(band);
            let mut tools = all_tools.clone();
            let mut reason = "hint";
            if hints.is_sub() && !question.trim().is_empty() {
                if let Some(pick) = classify::fresh(&classify_ctx, preferred.as_deref()).await {
                    hint_pick_model = Some(pick.model.clone());
                    step_classifier = Some(pick.classifier);
                    tools = pick.tools;
                    if catalog::band_rank(catalog::complexity_band(pick.complexity))
                        < catalog::band_rank(band)
                    {
                        complexity = pick.complexity;
                        reason = "classify";
                    }
                }
            }
            Some((complexity, tools, reason.to_string()))
        }
        _ => None,
    };
    let hinted = hint_start.is_some();
    let picked = if hinted {
        None
    } else if choice.is_some() {
        if question.trim().is_empty() {
            None
        } else {
            classify::turn(ClassifyTurn {
                ctx: &classify_ctx,
                preferred: preferred.as_deref(),
                current: choice
                    .as_ref()
                    .map(|row| row.tools.as_slice())
                    .unwrap_or(&[]),
                purpose: "reclassify",
            })
            .await
        }
    } else if question.trim().is_empty() {
        if stall.is_none() {
            return route::passthrough(route::Passthrough {
                auto: req.auto,
                body: req.body,
                catalog,
                step_classifier: req.step_classifier,
            });
        }
        None
    } else {
        match classify::fresh(&classify_ctx, preferred.as_deref()).await {
            Some(pick) => Some(pick),
            None => {
                if forced_reason.is_some() {
                    if let Some(id) = actor.as_deref() {
                        req.auto.clear_awaiting_compact(id);
                    }
                }
                if req.api_key.is_empty() {
                    if stall.is_none() {
                        return route::passthrough(route::Passthrough {
                            auto: req.auto,
                            body: req.body,
                            catalog,
                            step_classifier: req.step_classifier,
                        });
                    }
                } else {
                    tracing::warn!(
                        session_id = actor.as_deref().unwrap_or(""),
                        tier = %req.auto.tiers.classifier_failure_tier,
                        "autoroute classifier failed; using classifier_failure_tier"
                    );
                    classifier_failed = true;
                }
                None
            }
        }
    };

    let picked_classifier = picked.as_ref().map(|pick| pick.classifier.clone());
    let pick_model = picked
        .as_ref()
        .map(|pick| pick.model.clone())
        .or(hint_pick_model);
    let (classified, tools, classify_reason) = if let Some((complexity, tools, reason)) = hint_start
    {
        (complexity, tools, Some(reason))
    } else {
        match (picked, choice.clone()) {
            (Some(pick), Some(row)) => {
                let reason = if !catalog::ids_match(&pick.model, &row.model) {
                    Some("reclassify".to_string())
                } else if pick.tools != row.tools {
                    Some("tool_update".to_string())
                } else {
                    None
                };
                (pick.complexity, pick.tools, reason)
            }
            (Some(pick), None) => (
                pick.complexity,
                pick.tools,
                Some(forced_reason.unwrap_or_else(|| "classify".to_string())),
            ),
            (None, Some(row)) => (band_complexity(&row.sticky_band), row.tools.clone(), None),
            (None, None) if classifier_failed => (
                band_complexity(&req.auto.tiers.classifier_failure_tier),
                all_tools.clone(),
                Some(CLASSIFIER_FAILURE_REASON.to_string()),
            ),
            (None, None) => (
                if stall.is_some() {
                    Complexity::Low
                } else {
                    Complexity::Mid
                },
                all_tools.clone(),
                forced_reason,
            ),
        }
    };

    if step_classifier.is_none() {
        step_classifier = picked_classifier.or_else(|| {
            classifier_failed.then(|| super::calls::ClassifierRecord {
                source: "fallback".to_string(),
                model: "fallback".to_string(),
                fallback_reason: Some(CLASSIFIER_FAILURE_REASON.to_string()),
                applied: false,
            })
        });
    }

    let mut sticky = apply_sticky(StickyPlan {
        tiers: &req.auto.tiers,
        choice: choice.as_ref().filter(|_| !hinted),
        classified,
        preferred: preferred.as_deref(),
        stall,
        tool_results_only,
    });
    let clamped = clamp_sticky(&mut sticky, &req.auto.tiers, limits.max_band);
    if clamped {
        sticky.reason = Some("hint".to_string());
    }
    let model_after_sticky = sticky.model.clone();
    cap_for_budget_with(
        &mut sticky,
        &req.auto.tiers,
        limits.budget_micros,
        spent,
        budget_shape,
    );
    let previous_model = choice.as_ref().map(|row| row.model.clone());
    let had_session = choice.is_some();
    let consulted = pick_model.is_some();
    let tier_overridden = clamped || sticky.model != model_after_sticky;
    let classify_reason_for_finalize = classify_reason.clone();
    let reason = sticky
        .reason
        .or(classify_reason)
        .or_else(|| compact_event.map(str::to_string));
    let (step_classifier, decided_by) = finalize_step_classifier(
        step_classifier,
        ClassifierApplyTrace {
            consulted,
            pick_model,
            had_session,
            tier_overridden,
        },
        &sticky.model,
        &reason,
        classify_reason_for_finalize.as_deref(),
        req.step_classifier,
    );
    route::run(RouteCtx {
        auto: req.auto,
        body: req.body,
        session_key: actor.as_deref(),
        catalog,
        previous_model,
        plan: RoutePlan {
            model: sticky.model,
            tools,
            reason,
            tier_before,
            reserve,
            allow_compact,
            persist,
            sticky_band: sticky.sticky_band,
            escalate_remaining: sticky.escalate_remaining,
            escalate_band: sticky.escalate_band,
            last_stall: sticky.last_stall,
            pending_down_band: sticky.pending_down_band,
            down_count: sticky.down_count,
            trimmed_from_tokens: None,
            spent_micros: spent,
            limits,
            classifier: step_classifier,
            decided_by,
            step_classifier: req.step_classifier,
        },
    })
}

struct HoldWithoutClassify<'a> {
    choice: Option<&'a super::session::SessionChoice>,
    stall: Option<stall::StallTrigger>,
    tool_results_only: bool,
    question_text: &'a str,
}

fn hold_without_classify(plan: HoldWithoutClassify<'_>) -> Option<super::session::SessionChoice> {
    let row = plan.choice?;
    if plan.stall.is_some() {
        return None;
    }
    if plan.tool_results_only || plan.question_text.trim().is_empty() {
        return Some(row.clone());
    }
    None
}

struct LowNoSticky<'a> {
    auto: &'a Auto,
    body: Value,
    session_key: Option<&'a str>,
    catalog: Option<&'a CachedCatalog>,
    choice: Option<&'a super::session::SessionChoice>,
    preferred: Option<&'a str>,
    all_tools: &'a [String],
    client_tokens: u64,
    tier_before: String,
    reserve: u64,
    allow_compact: bool,
    reason_base: &'static str,
    trim: bool,
    persist: bool,
    spent_micros: u64,
    limits: Limits,
    step_classifier: super::ml_composition::StepClassifier,
}

fn low_no_sticky(plan: LowNoSticky<'_>) -> Turn {
    let model = plan.auto.tiers.pick(Complexity::Low, plan.preferred);
    let row = plan.choice;
    let (body, trimmed_from_tokens, reason) = if plan.trim {
        let trimmed = body::trim_housekeeping(
            &plan.body,
            plan.auto.tiers.housekeeping_keep_messages,
            plan.client_tokens,
        );
        let reason = if plan.reason_base == "housekeeping" && trimmed.shortened {
            "housekeeping_trimmed"
        } else {
            plan.reason_base
        };
        (trimmed.body, trimmed.trimmed_from_tokens, reason)
    } else {
        (plan.body, None, plan.reason_base)
    };
    route::run(RouteCtx {
        auto: plan.auto,
        body,
        session_key: plan.session_key,
        catalog: plan.catalog,
        previous_model: row.map(|row| row.model.clone()),
        plan: RoutePlan {
            model,
            tools: row
                .map(|row| row.tools.clone())
                .unwrap_or_else(|| plan.all_tools.to_vec()),
            reason: Some(reason.to_string()),
            tier_before: plan.tier_before,
            reserve: plan.reserve,
            allow_compact: plan.allow_compact,
            persist: plan.persist,
            sticky_band: if plan.persist {
                "low".to_string()
            } else {
                row.map(|row| row.sticky_band.clone())
                    .unwrap_or_else(|| "unset".to_string())
            },
            escalate_remaining: row.map(|row| row.escalate_remaining).unwrap_or(0),
            escalate_band: row.and_then(|row| row.escalate_band.clone()),
            last_stall: row.and_then(|row| row.last_stall.clone()),
            pending_down_band: row.and_then(|row| row.pending_down_band.clone()),
            down_count: row.map(|row| row.down_count).unwrap_or(0),
            trimmed_from_tokens,
            spent_micros: plan.spent_micros,
            limits: plan.limits,
            classifier: None,
            decided_by: super::routing::local_model_decided_by(
                plan.step_classifier,
                Some(reason),
                plan.reason_base,
            ),
            step_classifier: plan.step_classifier,
        },
    })
}

fn session_plan_budget(plan: SessionPlanBudget<'_>) -> RoutePlan {
    let model = if plan.row.model.is_empty() {
        plan.tiers.mid.clone()
    } else {
        plan.row.model.clone()
    };
    let mut sticky = StickyOutcome {
        model,
        sticky_band: plan.row.sticky_band.clone(),
        escalate_remaining: plan.row.escalate_remaining,
        escalate_band: plan.row.escalate_band.clone(),
        last_stall: plan.row.last_stall.clone(),
        pending_down_band: plan.row.pending_down_band.clone(),
        down_count: plan.row.down_count,
        reason: plan.reason,
    };
    cap_for_budget_with(
        &mut sticky,
        plan.tiers,
        plan.limits.budget_micros,
        plan.spent,
        plan.shape,
    );
    let decided_by = super::routing::local_model_decided_by(
        plan.step_classifier,
        sticky.reason.as_deref(),
        "session_reuse",
    );
    let mut ceiled = RoutePlan {
        model: sticky.model,
        tools: plan.row.tools.clone(),
        reason: sticky.reason,
        tier_before: plan.tier_before,
        reserve: plan.reserve,
        allow_compact: plan.allow_compact,
        persist: plan.persist,
        sticky_band: sticky.sticky_band,
        escalate_remaining: plan.row.escalate_remaining,
        escalate_band: plan.row.escalate_band.clone(),
        last_stall: plan.row.last_stall.clone(),
        pending_down_band: plan.row.pending_down_band.clone(),
        down_count: plan.row.down_count,
        trimmed_from_tokens: None,
        spent_micros: plan.spent,
        limits: plan.limits.clone(),
        classifier: None,
        decided_by,
        step_classifier: plan.step_classifier,
    };
    clamp_plan(&mut ceiled, plan.tiers);
    ceiled
}

struct SessionPlanBudget<'a> {
    row: &'a super::session::SessionChoice,
    tier_before: String,
    reason: Option<String>,
    reserve: u64,
    allow_compact: bool,
    persist: bool,
    spent: u64,
    tiers: &'a Tiers,
    shape: RequestShape,
    limits: &'a Limits,
    step_classifier: super::ml_composition::StepClassifier,
}

fn band_complexity(band: &str) -> Complexity {
    match band {
        "low" => Complexity::Low,
        "high" => Complexity::High,
        _ => Complexity::Mid,
    }
}

fn model_rank(tiers: &Tiers, model: &str) -> u8 {
    match tiers.band(model) {
        "custom" => catalog::band_rank("high"),
        band => catalog::band_rank(band),
    }
}

fn clamp_sticky(out: &mut StickyOutcome, tiers: &Tiers, max_band: Option<&str>) -> bool {
    let Some(max) = max_band else {
        return false;
    };
    let cap = catalog::band_rank(max);
    let mut changed = false;
    if model_rank(tiers, &out.model) > cap {
        out.model = tiers.slug(max);
        changed = true;
    }
    if catalog::band_rank(&out.sticky_band) > cap {
        out.sticky_band = max.to_string();
    }
    if out
        .escalate_band
        .as_deref()
        .is_some_and(|band| catalog::band_rank(band) > cap)
    {
        out.escalate_band = Some(max.to_string());
    }
    changed
}

fn clamp_plan(plan: &mut RoutePlan, tiers: &Tiers) {
    let Some(max) = plan.limits.max_band else {
        return;
    };
    let cap = catalog::band_rank(max);
    if model_rank(tiers, &plan.model) > cap {
        plan.model = tiers.slug(max);
        plan.reason = Some("hint".to_string());
    }
    if catalog::band_rank(&plan.sticky_band) > cap {
        plan.sticky_band = max.to_string();
    }
    if plan
        .escalate_band
        .as_deref()
        .is_some_and(|band| catalog::band_rank(band) > cap)
    {
        plan.escalate_band = Some(max.to_string());
    }
}

#[cfg(test)]
mod finalize_step_classifier_tests {
    use super::super::calls::ClassifierRecord;
    use super::super::ml_composition::StepClassifier;
    use super::*;

    fn trace(consulted: bool, pick: &str, had_session: bool) -> ClassifierApplyTrace {
        ClassifierApplyTrace {
            consulted,
            pick_model: consulted.then(|| pick.to_string()),
            had_session,
            tier_overridden: false,
        }
    }

    #[test]
    fn decided_by_classify_iff_applied() {
        let model = "low-model";
        let row = ClassifierRecord {
            source: "local_model".into(),
            model: "onnx:v7".into(),
            fallback_reason: None,
            applied: false,
        };
        let (out, db) = finalize_step_classifier(
            Some(row),
            trace(true, model, false),
            model,
            &Some("hint".to_string()),
            Some("hint"),
            StepClassifier::LocalModel,
        );
        let row = out.unwrap();
        assert!(!row.applied);
        assert_eq!(db.as_deref(), Some("hint"));
    }

    #[test]
    fn hint_path_same_model_still_not_applied() {
        let model = "mid-model";
        let row = ClassifierRecord {
            source: "local_model".into(),
            model: "onnx:v7".into(),
            fallback_reason: None,
            applied: false,
        };
        let (out, db) = finalize_step_classifier(
            Some(row),
            trace(true, model, false),
            model,
            &Some("hint".to_string()),
            Some("hint"),
            StepClassifier::LocalModel,
        );
        let row = out.unwrap();
        assert!(!row.applied);
        assert_ne!(db.as_deref(), Some("classify"));
    }

    #[test]
    fn classify_win_sets_applied_and_decided_by() {
        let model = "low-model";
        let row = ClassifierRecord {
            source: "local_model".into(),
            model: "onnx:v7".into(),
            fallback_reason: None,
            applied: false,
        };
        let (out, db) = finalize_step_classifier(
            Some(row),
            trace(true, model, false),
            model,
            &Some("classify".to_string()),
            Some("classify"),
            StepClassifier::LocalModel,
        );
        let row = out.unwrap();
        assert!(row.applied);
        assert_eq!(db.as_deref(), Some("classify"));
    }

    #[test]
    fn consulted_but_lost_falls_back_to_sticky_not_session_reuse() {
        let model = "mid-model";
        let row = ClassifierRecord {
            source: "local_model".into(),
            model: "onnx:v7".into(),
            fallback_reason: None,
            applied: false,
        };
        let (out, db) = finalize_step_classifier(
            Some(row),
            trace(true, "low-model", true),
            model,
            &None,
            None,
            StepClassifier::LocalModel,
        );
        assert!(!out.unwrap().applied);
        assert_eq!(db.as_deref(), Some("sticky"));
    }
}
