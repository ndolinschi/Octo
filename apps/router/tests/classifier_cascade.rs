//! Behavioral checks for `route_for_step_classifier` vs compose `route` cascade split.
//! attempt_03 / quality_q97 thresholds in `config_patch.json` were validated under MCP
//! `eval_lift` (see `docs/models/router_real/REPORT.md` §4, preset quality_q97 taus).

use std::sync::Arc;

use octo::auto::ml_composition::{
    CascadeMode, Layer1Router, MlCompositionSettings, RawMlOutputs, StubLogitsBackend,
};
use serde::Deserialize;

const STUB_LOGITS: RawMlOutputs = RawMlOutputs {
    tier_logits: [4.0, -2.0, -3.0],
    delta_probs: [0.15, 0.05],
    effort_logits: [-2.0, -2.0, 3.5],
    exec_logits: [0.0, 0.0, 0.0],
};

#[tokio::test]
async fn classifier_path_defaults_to_eval_lift_compose_keeps_unified_strict() {
    let settings = MlCompositionSettings {
        cascade_mode: CascadeMode::UnifiedStrict,
        ..Default::default()
    };
    let backend = Arc::new(StubLogitsBackend {
        raw: STUB_LOGITS,
        model_tag: "test:stub".into(),
    });
    let router = Layer1Router::from_backends(settings, backend, None).expect("router");
    let compose = router.route("refactor tests in src/lib.rs").await;
    let classify = router
        .route_for_step_classifier("refactor tests in src/lib.rs")
        .await;
    assert_ne!(
        compose.signal.tier, classify.signal.tier,
        "eval_lift vs unified_strict should diverge on high effort with tier-0 logits"
    );
    assert_eq!(compose.signal.tier, 2);
    assert_eq!(classify.signal.tier, 1);
}

#[tokio::test]
async fn classifier_cascade_mode_override_unifies_with_compose() {
    let settings = MlCompositionSettings {
        cascade_mode: CascadeMode::UnifiedStrict,
        classifier_cascade_mode: Some(CascadeMode::UnifiedStrict),
        ..Default::default()
    };
    let backend = Arc::new(StubLogitsBackend {
        raw: STUB_LOGITS,
        model_tag: "test:stub".into(),
    });
    let router = Layer1Router::from_backends(settings, backend, None).expect("router");
    let compose = router.route("refactor tests in src/lib.rs").await;
    let classify = router
        .route_for_step_classifier("refactor tests in src/lib.rs")
        .await;
    assert_eq!(compose.signal.tier, classify.signal.tier);
}

#[test]
fn classifier_cascade_mode_parses_from_toml() {
    #[derive(Deserialize)]
    struct File {
        ml_composition: MlCompositionSettings,
    }
    let file: File = toml::from_str(
        r#"
        [ml_composition]
        cascade_mode = "unified_strict"
        classifier_cascade_mode = "unified_strict"
        "#,
    )
    .expect("toml");
    assert_eq!(file.ml_composition.cascade_mode, CascadeMode::UnifiedStrict);
    assert_eq!(
        file.ml_composition.classifier_cascade_mode,
        Some(CascadeMode::UnifiedStrict)
    );
}
