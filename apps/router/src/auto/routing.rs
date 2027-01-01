pub fn local_model_decided_by(
    step: super::ml_composition::StepClassifier,
    reason: Option<&str>,
    when_absent: &str,
) -> Option<String> {
    if step != super::ml_composition::StepClassifier::LocalModel {
        return None;
    }
    let trigger = normalize_trigger(reason);
    if trigger == "none" {
        Some(when_absent.to_string())
    } else {
        Some(trigger)
    }
}

pub fn normalize_trigger(reason: Option<&str>) -> String {
    let Some(reason) = reason else {
        return "none".to_string();
    };
    if let Some(kind) = reason.strip_prefix("stall_escalate:") {
        return format!("stall:{kind}");
    }
    match reason {
        "tool_update" => "reclassify".to_string(),
        "upstream_retry" => "retry".to_string(),
        other => other.to_string(),
    }
}

pub fn rerouting_from_tiers(tier_before: &str, tier_after: &str) -> i64 {
    i64::from(tier_before != tier_after)
}

#[derive(Debug, Clone, PartialEq)]
pub struct RouteMeta {
    pub tier_before: String,
    pub tier_after: String,
    pub trigger: String,
    pub stripped: Option<String>,
    pub decided_tier: Option<String>,
    pub classifier: Option<super::calls::ClassifierRecord>,
    pub decided_by: Option<String>,
}

impl RouteMeta {
    pub fn housekeeping(tier_before: &str) -> Self {
        Self {
            tier_before: tier_before.to_string(),
            tier_after: "low".to_string(),
            trigger: "housekeeping".to_string(),
            stripped: None,
            decided_tier: None,
            classifier: None,
            decided_by: None,
        }
    }

    pub fn from_plan(tier_before: String, tier_after: String, reason: Option<&str>) -> Self {
        Self {
            tier_before,
            tier_after,
            trigger: normalize_trigger(reason),
            stripped: None,
            decided_tier: None,
            classifier: None,
            decided_by: None,
        }
    }

    pub fn with_classifier(mut self, classifier: Option<super::calls::ClassifierRecord>) -> Self {
        self.classifier = classifier;
        self
    }

    pub fn with_decided_by(mut self, decided_by: Option<String>) -> Self {
        self.decided_by = decided_by;
        self
    }

    /// Records the tier the router decided when the price rule served a cheaper tier above it.
    pub fn with_decided_tier(mut self, decided: Option<String>) -> Self {
        self.decided_tier = decided;
        self
    }

    pub fn price_swapped(&self) -> bool {
        self.decided_tier.is_some()
    }

    pub fn with_stripped(mut self, stripped: &[String]) -> Self {
        if stripped.is_empty() {
            self.stripped = None;
        } else {
            self.stripped = Some(stripped.join(","));
        }
        self
    }

    pub fn rerouting(&self) -> i64 {
        rerouting_from_tiers(&self.tier_before, &self.tier_after)
    }

    pub fn legacy_reason(&self) -> Option<String> {
        let stripped = self
            .stripped
            .as_ref()
            .map(|keys| format!("stripped:{keys}"));
        match (self.trigger.as_str(), stripped) {
            ("none", None) => None,
            ("none", Some(label)) => Some(label),
            (trigger, None) => Some(trigger.to_string()),
            (trigger, Some(label)) => Some(format!("{trigger};{label}")),
        }
    }
}
