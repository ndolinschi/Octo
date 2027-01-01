use std::time::Instant;

use axum::body::Bytes;
use serde_json::Value;

use super::super::action::{Compact, Forward, Turn};
use super::super::body::{self, compaction_body, ShapeInPlacePlan};
use super::super::catalog::{self, CachedCatalog, LargerFitCached, RequestShape, Tiers};
use super::super::metrics::{self, context_estimate};
use super::super::ml_composition::StepClassifier;
use super::super::routing::{self, RouteMeta};
use super::super::session::SessionChoice;
use super::models::counted_bytes;
use super::sticky::{cap_for_budget_with, StickyOutcome};
use super::{Auto, Limits};

pub(super) struct Served {
    pub model: String,
    pub decided_tier: Option<String>,
}

fn swap_target(
    tiers: &Tiers,
    limits: &Limits,
    catalog: Option<&CachedCatalog>,
    reserve: u64,
    band: &str,
) -> Option<&'static str> {
    tiers.price_swap_where(band, limits.max_band, limits.shape, |target| {
        tiers.swap_fits_window_cached(catalog, band, target, limits.shape, reserve)
    })
}

/// The model served for a decided one: the price rule's pick unless the rule is off, the policy is `fixed`, the
/// model came from the window upgrade, or the cheaper tier's window cannot hold the request.
pub(super) fn serve(
    tiers: &Tiers,
    limits: &Limits,
    catalog: Option<&CachedCatalog>,
    reserve: u64,
    decided: &str,
) -> Served {
    if !limits.fixed && !limits.no_swap {
        let band = tiers.band(decided);
        if let Some(to) = swap_target(tiers, limits, catalog, reserve, band) {
            return Served {
                model: tiers.slug(to),
                decided_tier: Some(band.to_string()),
            };
        }
    }
    Served {
        model: decided.to_string(),
        decided_tier: None,
    }
}

fn served_tier_before(
    tiers: &Tiers,
    limits: &Limits,
    catalog: Option<&CachedCatalog>,
    reserve: u64,
    tier_before: &str,
) -> String {
    if limits.fixed {
        return tier_before.to_string();
    }
    swap_target(tiers, limits, catalog, reserve, tier_before)
        .unwrap_or(tier_before)
        .to_string()
}

pub(super) struct RoutePlan {
    pub model: String,
    pub tools: Vec<String>,
    pub reason: Option<String>,
    pub tier_before: String,
    pub reserve: u64,
    pub allow_compact: bool,
    pub persist: bool,
    pub sticky_band: String,
    pub escalate_remaining: u32,
    pub escalate_band: Option<String>,
    pub last_stall: Option<String>,
    pub pending_down_band: Option<String>,
    pub down_count: u32,
    pub trimmed_from_tokens: Option<u64>,
    pub spent_micros: u64,
    pub limits: super::Limits,
    pub classifier: Option<super::super::calls::ClassifierRecord>,
    pub decided_by: Option<String>,
    pub step_classifier: StepClassifier,
}

pub(super) struct RouteCtx<'a> {
    pub auto: &'a Auto,
    pub body: Value,
    pub session_key: Option<&'a str>,
    pub catalog: Option<&'a CachedCatalog>,
    pub previous_model: Option<String>,
    pub plan: RoutePlan,
}

struct OverflowCtx<'a> {
    auto: &'a Auto,
    outgoing: Value,
    stripped: Vec<String>,
    session_key: Option<&'a str>,
    catalog: Option<&'a CachedCatalog>,
    served: Served,
    input_tokens_est: u64,
    plan: RoutePlan,
}

struct RememberPlan<'a> {
    auto: &'a Auto,
    session_key: Option<&'a str>,
    model: &'a str,
    tools: &'a [String],
    prev_input_tokens_est: u64,
    awaiting_compact: bool,
    sticky_band: &'a str,
    escalate_remaining: u32,
    escalate_band: Option<&'a str>,
    last_stall: Option<&'a str>,
    pending_down_band: Option<&'a str>,
    down_count: u32,
}

pub(super) struct RepeatCompact<'a> {
    pub auto: &'a Auto,
    pub body: Value,
    pub model: &'a str,
    pub decided_tier: Option<String>,
    pub catalog: Option<&'a CachedCatalog>,
    pub limits: &'a Limits,
    pub step_classifier: StepClassifier,
}

fn restore_reversible_fields(
    body: &mut Value,
    orig_max_tokens: &Option<Value>,
    orig_thinking: &Option<Value>,
) {
    let Some(object) = body.as_object_mut() else {
        return;
    };
    match orig_max_tokens {
        Some(value) => {
            object.insert("max_tokens".to_string(), value.clone());
        }
        None => {
            object.remove("max_tokens");
        }
    }
    match orig_thinking {
        Some(value) => {
            object.insert("thinking".to_string(), value.clone());
        }
        None => {
            object.remove("thinking");
        }
    }
}

pub(super) fn run(mut ctx: RouteCtx<'_>) -> Turn {
    let mut plan = ctx.plan;
    if plan.model.is_empty() {
        plan.model = ctx.auto.tiers.mid.clone();
    }
    let mut served = serve(
        &ctx.auto.tiers,
        &plan.limits,
        ctx.catalog,
        plan.reserve,
        &plan.model,
    );
    let previous_served = ctx.previous_model.as_deref().map(|model| {
        serve(
            &ctx.auto.tiers,
            &plan.limits,
            ctx.catalog,
            plan.reserve,
            model,
        )
        .model
    });
    let previous = previous_served.as_deref();
    // Save the two tiny model-dependent fields (~50 bytes) so a rare larger-fit upgrade can re-shape in place
    // without ever cloning the up-to-32 MiB messages/tools payload.
    let orig_max_tokens = ctx.body.get("max_tokens").cloned();
    let orig_thinking = ctx.body.get("thinking").cloned();
    let mut stripped = shape_in_place_args(
        &mut ctx.body,
        &served.model,
        previous,
        ctx.catalog,
        &ctx.auto.tiers,
    );
    let mut input_tokens_est = None;
    if let Some(window) = catalog::cached_context_length(ctx.catalog, &served.model) {
        let estimate = context_estimate(counted_bytes(&ctx.body), window, plan.reserve);
        input_tokens_est = Some(estimate.input_tokens_est);
        tracing::debug!(
            input_tokens_est = estimate.input_tokens_est,
            fill = estimate.fill,
            "autoroute"
        );
        if estimate.fill < metrics::FILL_THRESHOLD && estimate.usable >= 1024 {
            if let Some(id) = ctx.session_key {
                ctx.auto.rearm_compaction(id);
            }
        }
        if estimate.usable < 1024 {
            return finish_overflow(OverflowCtx {
                auto: ctx.auto,
                outgoing: ctx.body,
                stripped,
                session_key: ctx.session_key,
                catalog: ctx.catalog,
                served,
                input_tokens_est: estimate.input_tokens_est,
                plan,
            });
        }
        if estimate.fill >= metrics::FILL_THRESHOLD {
            if skips_fill_upgrade(plan.reason.as_deref()) {
                return finish_overflow(OverflowCtx {
                    auto: ctx.auto,
                    outgoing: ctx.body,
                    stripped,
                    session_key: ctx.session_key,
                    catalog: ctx.catalog,
                    served,
                    input_tokens_est: estimate.input_tokens_est,
                    plan,
                });
            }
            let need = estimate.input_tokens_est.saturating_mul(4) / 3 + 1;
            let tiers: Vec<&str> = ctx
                .auto
                .tiers
                .candidates()
                .into_iter()
                .filter(|slug| match plan.limits.max_band {
                    Some(max) => {
                        catalog::band_rank(ctx.auto.tiers.band(slug)) <= catalog::band_rank(max)
                    }
                    None => true,
                })
                .collect();
            if let Some(slug) = catalog::larger_fit_cached(LargerFitCached {
                candidates: &tiers,
                catalog: ctx.catalog,
                input_tokens: need,
                max_tokens: plan.reserve,
                current: &served.model,
            }) {
                plan.model = slug;
                let mut upgraded = StickyOutcome {
                    model: plan.model.clone(),
                    sticky_band: plan.sticky_band.clone(),
                    escalate_remaining: plan.escalate_remaining,
                    escalate_band: plan.escalate_band.clone(),
                    last_stall: plan.last_stall.clone(),
                    pending_down_band: plan.pending_down_band.clone(),
                    down_count: plan.down_count,
                    reason: Some("upgrade".to_string()),
                };
                cap_for_budget_with(
                    &mut upgraded,
                    &ctx.auto.tiers,
                    plan.limits.budget_micros,
                    plan.spent_micros,
                    RequestShape {
                        input_tokens: estimate.input_tokens_est,
                        output_tokens: plan.reserve.min(1024),
                    },
                );
                plan.model = upgraded.model;
                plan.sticky_band = upgraded.sticky_band;
                plan.reason = upgraded.reason;
                if plan.reason.as_deref() == Some("upgrade") {
                    // the upgrade picked this model for its window; the price rule must not swap it back
                    plan.limits.no_swap = true;
                }
                let prev_served_model = served.model.clone();
                served = serve(
                    &ctx.auto.tiers,
                    &plan.limits,
                    ctx.catalog,
                    plan.reserve,
                    &plan.model,
                );
                if served.model != prev_served_model {
                    restore_reversible_fields(&mut ctx.body, &orig_max_tokens, &orig_thinking);
                    let extra = shape_in_place_args(
                        &mut ctx.body,
                        &served.model,
                        previous,
                        ctx.catalog,
                        &ctx.auto.tiers,
                    );
                    for field in extra {
                        if !stripped.contains(&field) {
                            stripped.push(field);
                        }
                    }
                }
                let grew = catalog::cached_context_length(ctx.catalog, &served.model)
                    .is_some_and(|next| next > window);
                if !grew {
                    return finish_overflow(OverflowCtx {
                        auto: ctx.auto,
                        outgoing: ctx.body,
                        stripped,
                        session_key: ctx.session_key,
                        catalog: ctx.catalog,
                        served,
                        input_tokens_est: estimate.input_tokens_est,
                        plan,
                    });
                }
                if let Some(next_window) =
                    catalog::cached_context_length(ctx.catalog, &served.model)
                {
                    let again =
                        context_estimate(counted_bytes(&ctx.body), next_window, plan.reserve);
                    input_tokens_est = Some(again.input_tokens_est);
                    if again.usable < 1024 || again.fill >= metrics::FILL_THRESHOLD {
                        return finish_overflow(OverflowCtx {
                            auto: ctx.auto,
                            outgoing: ctx.body,
                            stripped,
                            session_key: ctx.session_key,
                            catalog: ctx.catalog,
                            served,
                            input_tokens_est: again.input_tokens_est,
                            plan,
                        });
                    }
                }
            } else {
                return finish_overflow(OverflowCtx {
                    auto: ctx.auto,
                    outgoing: ctx.body,
                    stripped,
                    session_key: ctx.session_key,
                    catalog: ctx.catalog,
                    served,
                    input_tokens_est: estimate.input_tokens_est,
                    plan,
                });
            }
        }
    } else {
        tracing::debug!(model = %served.model, "autoroute catalog miss; skip fill/compact");
    }
    let input_tokens_est =
        input_tokens_est.unwrap_or_else(|| metrics::estimate_tokens(counted_bytes(&ctx.body)));
    if plan.persist {
        remember(RememberPlan {
            auto: ctx.auto,
            session_key: ctx.session_key,
            model: &plan.model,
            tools: &plan.tools,
            prev_input_tokens_est: input_tokens_est,
            awaiting_compact: false,
            sticky_band: &plan.sticky_band,
            escalate_remaining: plan.escalate_remaining,
            escalate_band: plan.escalate_band.as_deref(),
            last_stall: plan.last_stall.as_deref(),
            pending_down_band: plan.pending_down_band.as_deref(),
            down_count: plan.down_count,
        });
    }
    let tier_after = if plan.sticky_band == "small" {
        "small".to_string()
    } else {
        ctx.auto.tiers().band(&served.model).to_string()
    };
    let tier_before = served_tier_before(
        &ctx.auto.tiers,
        &plan.limits,
        ctx.catalog,
        plan.reserve,
        &plan.tier_before,
    );
    let meta = RouteMeta::from_plan(tier_before, tier_after, plan.reason.as_deref())
        .with_stripped(&stripped)
        .with_decided_tier(served.decided_tier)
        .with_classifier(plan.classifier.clone())
        .with_decided_by(plan.decided_by.clone());
    encode_forward(&ctx.body, meta, plan.trimmed_from_tokens)
}

fn skips_fill_upgrade(reason: Option<&str>) -> bool {
    matches!(
        reason,
        Some("housekeeping" | "housekeeping_trimmed" | "permission_check" | "background_model")
    )
}

fn finish_overflow(ctx: OverflowCtx<'_>) -> Turn {
    let plan = ctx.plan;
    let served = ctx.served;
    if !plan.allow_compact {
        if plan.persist {
            remember(RememberPlan {
                auto: ctx.auto,
                session_key: ctx.session_key,
                model: &plan.model,
                tools: &plan.tools,
                prev_input_tokens_est: ctx.input_tokens_est,
                awaiting_compact: false,
                sticky_band: &plan.sticky_band,
                escalate_remaining: plan.escalate_remaining,
                escalate_band: plan.escalate_band.as_deref(),
                last_stall: plan.last_stall.as_deref(),
                pending_down_band: plan.pending_down_band.as_deref(),
                down_count: plan.down_count,
            });
        }
        let tier_after = ctx.auto.tiers().band(&served.model).to_string();
        let tier_before = served_tier_before(
            &ctx.auto.tiers,
            &plan.limits,
            ctx.catalog,
            plan.reserve,
            &plan.tier_before,
        );
        let meta = RouteMeta::from_plan(tier_before, tier_after, plan.reason.as_deref())
            .with_stripped(&ctx.stripped)
            .with_decided_tier(served.decided_tier)
            .with_classifier(plan.classifier.clone())
            .with_decided_by(plan.decided_by.clone());
        return encode_forward(&ctx.outgoing, meta, plan.trimmed_from_tokens);
    }
    if plan.persist {
        remember(RememberPlan {
            auto: ctx.auto,
            session_key: ctx.session_key,
            model: &plan.model,
            tools: &plan.tools,
            prev_input_tokens_est: ctx.input_tokens_est,
            awaiting_compact: true,
            sticky_band: &plan.sticky_band,
            escalate_remaining: plan.escalate_remaining,
            escalate_band: plan.escalate_band.as_deref(),
            last_stall: plan.last_stall.as_deref(),
            pending_down_band: plan.pending_down_band.as_deref(),
            down_count: plan.down_count,
        });
    }
    repeat_compact(RepeatCompact {
        auto: ctx.auto,
        body: ctx.outgoing,
        model: &served.model,
        decided_tier: served.decided_tier,
        catalog: ctx.catalog,
        limits: &plan.limits,
        step_classifier: plan.step_classifier,
    })
}

pub(super) struct Passthrough<'a> {
    pub auto: &'a Auto,
    pub body: Value,
    pub catalog: Option<&'a CachedCatalog>,
    pub step_classifier: StepClassifier,
}

pub(super) fn passthrough(mut plan: Passthrough<'_>) -> Turn {
    let model = plan
        .body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let stripped = shape_in_place_args(
        &mut plan.body,
        &model,
        Some(&model),
        plan.catalog,
        &plan.auto.tiers,
    );
    let meta = RouteMeta::from_plan("unset".to_string(), "unset".to_string(), None)
        .with_stripped(&stripped)
        .with_decided_by(routing::local_model_decided_by(
            plan.step_classifier,
            None,
            "client_passthrough",
        ));
    encode_forward(&plan.body, meta, None)
}

pub(super) fn repeat_compact(plan: RepeatCompact<'_>) -> Turn {
    let fallback = catalog::cached_context_length(plan.catalog, plan.model)
        .filter(|_| !plan.limits.fixed)
        .and_then(|current_window| {
            plan.auto
                .tiers
                .candidates()
                .into_iter()
                .filter_map(|slug| {
                    if catalog::ids_match(slug, plan.model) {
                        return None;
                    }
                    if let Some(max) = plan.limits.max_band {
                        if catalog::band_rank(plan.auto.tiers.band(slug)) > catalog::band_rank(max)
                        {
                            return None;
                        }
                    }
                    let window = catalog::cached_context_length(plan.catalog, slug)?;
                    (window > current_window).then_some((window, slug))
                })
                .min_by_key(|(window, _)| *window)
                .map(|(_, slug)| slug)
        });
    match serde_json::to_vec(&compaction_body(&plan.body, plan.model)) {
        Ok(body) => Turn::Compact(Compact {
            body,
            model: plan.model.to_string(),
            fallback_model: fallback.map(str::to_string),
            decided_tier: plan.decided_tier,
            decided_by: routing::local_model_decided_by(
                plan.step_classifier,
                Some("compact"),
                "compact",
            ),
        }),
        Err(err) => {
            tracing::error!(%err, "autoroute compact encode failed");
            passthrough(Passthrough {
                auto: plan.auto,
                body: plan.body,
                catalog: plan.catalog,
                step_classifier: StepClassifier::Jev,
            })
        }
    }
}

fn shape_in_place_args(
    body: &mut Value,
    model: &str,
    previous_model: Option<&str>,
    catalog: Option<&CachedCatalog>,
    tiers: &Tiers,
) -> Vec<String> {
    body::shape_in_place(
        body,
        ShapeInPlacePlan {
            model,
            previous_model,
            catalog,
            provider_order: &tiers.provider_order,
            allow_fallbacks: tiers.allow_fallbacks,
            strip_fields: &tiers.strip_fields,
            require_parameters: tiers.require_parameters,
            default_max_tokens: tiers.default_max_tokens,
        },
    )
}

fn remember(plan: RememberPlan<'_>) {
    let Some(id) = plan.session_key else {
        return;
    };
    let Ok(mut sessions) = plan.auto.sessions.lock() else {
        return;
    };
    let existing = sessions.get(id);
    let cost_micros = existing.as_ref().map(|row| row.cost_micros).unwrap_or(0);
    let compact_suppressed = existing.as_ref().is_some_and(|row| row.compact_suppressed);
    let compact_suppressed_requests = existing
        .as_ref()
        .map(|row| row.compact_suppressed_requests)
        .unwrap_or(0);
    sessions.insert(
        id.to_string(),
        SessionChoice {
            model: plan.model.to_string(),
            tools: plan.tools.to_vec(),
            prev_input_tokens_est: plan.prev_input_tokens_est,
            awaiting_compact: plan.awaiting_compact,
            compact_issued: plan.awaiting_compact,
            compact_suppressed,
            compact_suppressed_requests,
            seen: Instant::now(),
            sticky_band: plan.sticky_band.to_string(),
            escalate_remaining: plan.escalate_remaining,
            escalate_band: plan.escalate_band.map(str::to_string),
            last_stall: plan.last_stall.map(str::to_string),
            pending_down_band: plan.pending_down_band.map(str::to_string),
            down_count: plan.down_count,
            cost_micros,
        },
    );
}

fn encode_forward(body: &Value, meta: RouteMeta, trimmed_from_tokens: Option<u64>) -> Turn {
    let served_model = body
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string);
    let tool_names = body::tool_names(body);
    match serde_json::to_vec(body) {
        Ok(bytes) => Turn::Forward(Forward {
            body: Bytes::from(bytes),
            served_model,
            tool_names,
            meta,
            trimmed_from_tokens,
        }),
        Err(err) => {
            tracing::error!(%err, "autoroute encode failed");
            Turn::Forward(Forward {
                body: Bytes::new(),
                served_model: None,
                tool_names: Vec::new(),
                meta: RouteMeta::from_plan("unset".to_string(), "unset".to_string(), None),
                trimmed_from_tokens: None,
            })
        }
    }
}
