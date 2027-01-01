use std::time::Duration;

use reqwest::Client;
use serde_json::Value;

use crate::history::{DecisionRow, History};

use super::super::body;
use super::super::calls::ClassifierRecord;
use super::super::catalog::Tiers;
use super::super::jev;
use super::super::ml_composition;
use super::super::Auto;
use super::super::StepClassifier;

pub(super) struct ClassifyCtx<'a> {
    pub auto: &'a Auto,
    pub history: &'a History,
    pub session_id: Option<String>,
    pub budget_key: Option<String>,
    pub client: &'a Client,
    pub decisions_url: &'a str,
    pub api_key: &'a str,
    pub body: &'a Value,
    pub question: &'a str,
    pub all_tools: &'a [String],
    pub tiers: &'a Tiers,
    pub current_tier: &'a str,
    pub task: Option<&'a str>,
    pub ml_composition: Option<&'a ml_composition::MlCompositionState>,
    pub step_classifier: StepClassifier,
}

pub(super) struct ClassifyTurn<'a> {
    pub ctx: &'a ClassifyCtx<'a>,
    pub preferred: Option<&'a str>,
    pub current: &'a [String],
    pub purpose: &'a str,
}

pub(super) struct ClassifiedPick {
    pub complexity: jev::Complexity,
    pub model: String,
    pub tools: Vec<String>,
    pub classifier: ClassifierRecord,
}

pub(super) async fn fresh(
    ctx: &ClassifyCtx<'_>,
    preferred: Option<&str>,
) -> Option<ClassifiedPick> {
    turn(ClassifyTurn {
        ctx,
        preferred,
        current: &[],
        purpose: "classify",
    })
    .await
}

pub(super) async fn turn(plan: ClassifyTurn<'_>) -> Option<ClassifiedPick> {
    if plan.ctx.step_classifier == StepClassifier::LocalModel {
        if let Some(ml) = plan.ctx.ml_composition {
            return ml_classify(plan, ml).await;
        }
    }
    if plan.ctx.api_key.is_empty() {
        return None;
    }
    let timeout_ms = plan.ctx.tiers.classifier_timeout_ms;
    if timeout_ms == 0 {
        return None;
    }
    let user_text = plan.ctx.question;
    let facts = jev::inspect(plan.ctx.body, user_text);
    let with_task = match plan.ctx.task {
        Some(task) => format!("Task: {task}\n\n{user_text}"),
        None => user_text.to_string(),
    };
    let classifier_text = body::cap_classifier_text(&with_task);
    let asked = match tokio::time::timeout(
        Duration::from_millis(timeout_ms),
        jev::classify(jev::ClassifyRequest {
            client: plan.ctx.client,
            decisions_url: plan.ctx.decisions_url,
            api_key: plan.ctx.api_key,
            user_text: &classifier_text,
            tool_names: plan.ctx.all_tools,
            current_tools: plan.current,
            facts: &facts,
            current_tier: plan.ctx.current_tier,
            thresholds: jev::Thresholds {
                hard: plan.ctx.tiers.hard_threshold,
                easy: plan.ctx.tiers.easy_threshold,
            },
        }),
    )
    .await
    {
        Ok(asked) => asked,
        Err(_) => {
            tracing::warn!(
                timeout_ms,
                purpose = plan.purpose,
                session_id = plan.ctx.session_id.as_deref().unwrap_or(""),
                "autoroute classifier timed out; falling back"
            );
            return None;
        }
    };
    record(RecordPlan {
        auto: plan.ctx.auto,
        history: plan.ctx.history,
        session_id: plan.ctx.session_id.clone(),
        budget_key: plan.ctx.budget_key.clone(),
        purpose: plan.purpose,
        asked: &asked,
    });
    let classified = asked.parsed?;
    let complexity =
        bump_tool_inspection_off_easy(classified.complexity, plan.ctx.all_tools, user_text);
    let model = plan.ctx.tiers.pick(complexity, plan.preferred);
    let tools = jev::needed_tools(jev::ToolNeed {
        all: plan.ctx.all_tools,
        current: plan.current,
        enough: classified.tools_enough,
        missing: &classified.missing_tools,
    });
    Some(ClassifiedPick {
        complexity,
        model,
        tools,
        classifier: ClassifierRecord {
            source: "jev".to_string(),
            model: "typesafe/jev-1.13".to_string(),
            fallback_reason: None,
            applied: false,
        },
    })
}

pub(in crate::auto) fn bump_tool_inspection_off_easy(
    complexity: jev::Complexity,
    tools: &[String],
    user_text: &str,
) -> jev::Complexity {
    if !matches!(complexity, jev::Complexity::Low) || tools.is_empty() {
        return complexity;
    }
    if jev::asks_file_or_repo_inspection(user_text) {
        jev::Complexity::Mid
    } else {
        complexity
    }
}

pub(in crate::auto) struct RecordPlan<'a> {
    pub auto: &'a Auto,
    pub history: &'a History,
    pub session_id: Option<String>,
    pub budget_key: Option<String>,
    pub purpose: &'a str,
    pub asked: &'a jev::Asked,
}

pub(in crate::auto) struct Recorded {
    pub cost: Option<crate::history::CostMicros>,
    pub cost_source: &'static str,
}

pub(in crate::auto) fn record(plan: RecordPlan<'_>) -> Recorded {
    let parsed = plan.asked.parsed.as_ref();
    let usage = crate::history::usage_from_output(&plan.asked.response_body);
    let resolved =
        crate::history::resolve_cost(&usage, Some("typesafe/jev-1.13"), &plan.history.prices());
    let cost = resolved.cost.or(plan.asked.cost);
    let cost_source = if resolved.cost.is_none() && plan.asked.cost.is_some() {
        "reported"
    } else {
        crate::providers::utils::cost_source_label(resolved.source)
    };
    if let Some(cost) = cost {
        if plan.session_id.is_some() || plan.budget_key.is_some() {
            plan.auto.charge(
                plan.history,
                plan.session_id.as_deref(),
                plan.budget_key.as_deref(),
                cost.0,
            );
        }
    }
    plan.history.record_decision(DecisionRow {
        session_id: plan.session_id,
        purpose: plan.purpose.to_string(),
        model: "typesafe/jev-1.13".to_string(),
        status: plan.asked.status,
        latency_ms: plan.asked.latency_ms,
        user_text: body::cap_decision_text(&user_text_from_request(&plan.asked.request_body)),
        is_hard: parsed.and_then(|row| row.is_hard),
        is_easy: parsed.and_then(|row| row.is_easy),
        is_hard_score: parsed.and_then(|row| row.is_hard_score),
        is_easy_score: parsed.and_then(|row| row.is_easy_score),
        tools_enough: parsed.and_then(|row| row.tools_enough_raw.clone()),
        complexity: parsed.map(|row| match row.complexity {
            jev::Complexity::Low => "low",
            jev::Complexity::Mid => "mid",
            jev::Complexity::High => "high",
        }),
        choice_rule: plan.asked.choice_rule.to_string(),
        missing_tools: parsed.map(|row| row.missing_tools.join(",")),
        request_payload: plan.asked.request_body.clone(),
        response_payload: plan.asked.response_body.clone(),
        cost,
        or_cost: resolved.or_cost,
        upstream_cost: resolved.upstream_cost,
        estimated_cost: resolved.estimated_cost,
        cost_source: resolved.source.as_str().to_string(),
    });
    Recorded { cost, cost_source }
}

async fn ml_classify(
    plan: ClassifyTurn<'_>,
    ml: &ml_composition::MlCompositionState,
) -> Option<ClassifiedPick> {
    let user_text = plan.ctx.question;
    let with_task = match plan.ctx.task {
        Some(task) => format!("Task: {task}\n\n{user_text}"),
        None => user_text.to_string(),
    };
    let classifier_text = body::cap_classifier_text(&with_task);
    let l1 = ml
        .engine
        .layer1
        .route_for_step_classifier(&classifier_text)
        .await;
    let complexity = match l1.signal.tier {
        0 => jev::Complexity::Low,
        1 => jev::Complexity::Mid,
        _ => jev::Complexity::High,
    };
    let served_model = plan.ctx.tiers.pick(complexity, plan.preferred);
    let (source, decision_model, fallback_reason) = if l1.model_used.starts_with("onnx:") {
        ("local_model", l1.model_used.clone(), None)
    } else {
        (
            "fallback",
            "fallback".to_string(),
            l1.fallback_reason
                .clone()
                .or(Some("local_model_unavailable".to_string())),
        )
    };
    let classifier = ClassifierRecord {
        source: source.to_string(),
        model: decision_model.clone(),
        fallback_reason: fallback_reason.clone(),
        applied: false,
    };
    plan.ctx.history.record_decision(DecisionRow {
        session_id: plan.ctx.session_id.clone(),
        purpose: plan.purpose.to_string(),
        model: decision_model,
        status: 200,
        latency_ms: 0,
        user_text: body::cap_decision_text(&classifier_text),
        is_hard: None,
        is_easy: None,
        is_hard_score: None,
        is_easy_score: None,
        tools_enough: None,
        complexity: Some(match complexity {
            jev::Complexity::Low => "low",
            jev::Complexity::Mid => "mid",
            jev::Complexity::High => "high",
        }),
        choice_rule: fallback_reason
            .clone()
            .unwrap_or_else(|| "local_model".to_string()),
        missing_tools: None,
        request_payload: String::new(),
        response_payload: String::new(),
        cost: None,
        or_cost: None,
        upstream_cost: None,
        estimated_cost: None,
        cost_source: "none".to_string(),
    });
    let tools = jev::needed_tools(jev::ToolNeed {
        all: plan.ctx.all_tools,
        current: plan.current,
        enough: true,
        missing: &[],
    });
    Some(ClassifiedPick {
        complexity,
        model: served_model,
        tools,
        classifier,
    })
}

fn user_text_from_request(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("state")
                .and_then(|state| state.get("user_text"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default()
}
