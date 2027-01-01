#![cfg(feature = "ml-onnx")]

use std::path::PathBuf;

use octo::auto::ml_composition::{backend_for_model_dir, ModelConfig};

fn synthetic_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/mcp/test/fixtures/synthetic")
}

#[tokio::test]
async fn synthetic_onnx_emits_non_fallback_logits() {
    let dir = synthetic_dir();
    if !dir.join("synthetic_router_int8.onnx").is_file() {
        return;
    }
    let cfg = ModelConfig::load_dir(&dir, "quality_q97").expect("synthetic config");
    let backend = backend_for_model_dir(&dir.to_string_lossy(), &cfg);
    let (raw, meta) = backend
        .infer("refactor the database migration tests", &cfg)
        .await;
    assert_eq!(meta.model_used, "onnx:v7");
    assert!(meta.fallback_reason.is_none());
    assert!(raw.tier_logits.iter().all(|v| v.is_finite()));
}
