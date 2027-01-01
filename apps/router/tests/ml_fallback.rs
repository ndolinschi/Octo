#![cfg(feature = "ml-onnx")]

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use octo::auto::ml_composition::{
    backend_for_model_dir, default_v7_config, Layer1Router, MlCompositionSettings, ModelConfig,
};

fn models_dir() -> Option<PathBuf> {
    std::env::var("OCTO_ML_MODELS_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| p.join("octo_router_v7_int8.onnx").is_file())
}

fn load_cfg(dir: &Path) -> ModelConfig {
    ModelConfig::load_dir(dir, "quality_q97").unwrap_or_else(|_| default_v7_config())
}

fn scratch_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("octo-ml-fallback-{}-{}", tag, std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("scratch dir");
    dir
}

#[tokio::test]
async fn missing_onnx_file_uses_fallback_not_onnx_prefix() {
    let Some(real) = models_dir() else {
        return;
    };
    let dir = scratch_dir("missing-onnx");
    let patch_src = real.join("config_patch.json");
    if patch_src.is_file() {
        fs::copy(patch_src, dir.join("config_patch.json")).unwrap();
    }
    fs::create_dir_all(dir.join("tokenizer")).unwrap();
    if real.join("tokenizer/tokenizer.json").is_file() {
        fs::copy(
            real.join("tokenizer/tokenizer.json"),
            dir.join("tokenizer/tokenizer.json"),
        )
        .unwrap();
    }
    let cfg = load_cfg(&dir);
    let backend = backend_for_model_dir(&dir.to_string_lossy(), &cfg);
    let (_raw, meta) = backend.infer("Fix unit tests", &cfg).await;
    assert_eq!(meta.model_used, "fallback");
    assert!(
        !meta.model_used.starts_with("onnx:"),
        "must not label missing weights as onnx"
    );
    assert_eq!(meta.fallback_reason.as_deref(), Some("onnx_load_error"));
}

#[tokio::test]
async fn sha_mismatch_uses_explicit_fallback_marker() {
    let Some(real) = models_dir() else {
        return;
    };
    let dir = scratch_dir("sha");
    fs::copy(
        real.join("octo_router_v7_int8.onnx"),
        dir.join("octo_router_v7_int8.onnx"),
    )
    .unwrap();
    fs::create_dir_all(dir.join("tokenizer")).unwrap();
    fs::copy(
        real.join("tokenizer/tokenizer.json"),
        dir.join("tokenizer/tokenizer.json"),
    )
    .unwrap();
    let mut patch: serde_json::Value = if real.join("config_patch.json").is_file() {
        serde_json::from_slice(&fs::read(real.join("config_patch.json")).unwrap()).unwrap()
    } else {
        serde_json::json!({})
    };
    patch["onnx_sha256"] = serde_json::Value::String("0".repeat(64));
    fs::write(
        dir.join("config_patch.json"),
        serde_json::to_vec_pretty(&patch).unwrap(),
    )
    .unwrap();
    let cfg = load_cfg(&dir);
    let backend = backend_for_model_dir(&dir.to_string_lossy(), &cfg);
    let (_raw, meta) = backend.infer("Refactor architecture", &cfg).await;
    assert_eq!(meta.model_used, "fallback");
    assert_eq!(meta.fallback_reason.as_deref(), Some("sha_mismatch"));
    assert!(!meta.model_used.starts_with("onnx:"));
}

#[tokio::test]
async fn missing_tokenizer_uses_explicit_fallback_marker() {
    let Some(real) = models_dir() else {
        return;
    };
    let dir = scratch_dir("tok");
    fs::copy(
        real.join("octo_router_v7_int8.onnx"),
        dir.join("octo_router_v7_int8.onnx"),
    )
    .unwrap();
    if real.join("config_patch.json").is_file() {
        fs::copy(
            real.join("config_patch.json"),
            dir.join("config_patch.json"),
        )
        .unwrap();
    }
    let cfg = load_cfg(&dir);
    let backend = backend_for_model_dir(&dir.to_string_lossy(), &cfg);
    let (_raw, meta) = backend.infer("Debug the race", &cfg).await;
    assert_eq!(meta.model_used, "fallback");
    assert_eq!(meta.fallback_reason.as_deref(), Some("tokenizer_missing"));
}

#[tokio::test]
async fn non_english_uses_no_v8_fallback_when_load_v8_false_and_no_onnx() {
    let settings = MlCompositionSettings {
        load_v8: false,
        preset: "quality_q97".into(),
        ..Default::default()
    };
    let router = Layer1Router::from_settings(&settings).expect("layer1 settings");
    let out = router.route("这是一段中文说明，用于测试语言检测").await;
    assert_eq!(out.fallback_reason.as_deref(), Some("non_english_no_v8"));
    assert_eq!(out.model_used, "fallback");
}

#[tokio::test]
async fn non_english_uses_no_v8_fallback_with_default_load_v8_and_v7_onnx() {
    let Some(real) = models_dir() else {
        return;
    };
    let settings = MlCompositionSettings {
        v7_model_dir: real.to_string_lossy().into_owned(),
        load_v8: true,
        v8_model_dir: String::new(),
        preset: "quality_q97".into(),
        ..Default::default()
    };
    let router = Layer1Router::from_settings(&settings).expect("layer1 settings");
    let out = router.route("这是一段中文说明，用于测试语言检测").await;
    assert_eq!(out.fallback_reason.as_deref(), Some("non_english_no_v8"));
    assert_eq!(out.model_used, "fallback");
    assert!(!out.model_used.starts_with("onnx:"));
}

#[tokio::test]
async fn corrupt_onnx_runtime_error_falls_back_without_onnx_label() {
    let Some(real) = models_dir() else {
        return;
    };
    std::env::set_var("OCTO_ML_SKIP_ONNX_SHA256", "1");
    let dir = scratch_dir("corrupt-onnx");
    fs::write(dir.join("octo_router_v7_int8.onnx"), b"not-onnx").unwrap();
    fs::create_dir_all(dir.join("tokenizer")).unwrap();
    fs::copy(
        real.join("tokenizer/tokenizer.json"),
        dir.join("tokenizer/tokenizer.json"),
    )
    .unwrap();
    if real.join("config_patch.json").is_file() {
        fs::copy(
            real.join("config_patch.json"),
            dir.join("config_patch.json"),
        )
        .unwrap();
    }
    let start = Instant::now();
    let settings = MlCompositionSettings {
        v7_model_dir: dir.to_string_lossy().into_owned(),
        preset: "quality_q97".into(),
        ..Default::default()
    };
    let router = Layer1Router::from_settings(&settings).expect("layer1 settings");
    let out = tokio::time::timeout(Duration::from_secs(5), router.route("hello world"))
        .await
        .expect("route timed out (hang?)");
    assert!(
        start.elapsed() < Duration::from_secs(5),
        "route took too long"
    );
    assert_eq!(out.model_used, "fallback");
    assert!(
        out.fallback_reason
            .as_deref()
            .is_some_and(|r| r.contains("onnx_infer_error") || r == "onnx_load_error"),
        "{:?}",
        out.fallback_reason
    );
    assert!(!out.model_used.starts_with("onnx:"));
    std::env::remove_var("OCTO_ML_SKIP_ONNX_SHA256");
}
