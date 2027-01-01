use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use super::config::{CascadeMode, MlCompositionSettings, ModelConfig, OodGateConfig};
use super::language::detect_non_english;
use super::validate::{logits_finite, validate_sidecar_url, SIDECAR_RESPONSE_MAX_BYTES};

pub const LEARNED_VERSION: &str = "learned-ml-v1";

pub const TIERS: [&str; 3] = ["low", "mid", "high"];
pub const EFFORTS: [&str; 3] = ["low", "medium", "high"];
pub const EXEC_MODES: [&str; 3] = ["direct", "subagent", "swarm"];

const SIDECAR_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct MlRouterSignal {
    pub tier: u8,
    pub effort: u8,
    pub exec_mode: u8,
    pub p_low: f64,
    pub p_mid: f64,
    pub p_high: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Layer1Output {
    pub signal: MlRouterSignal,
    pub model_used: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    pub lang_hint: &'static str,
    pub non_english: bool,
    pub probabilities: [f64; 3],
}

#[derive(Clone, Debug)]
pub struct InferMeta {
    pub model_used: String,
    pub fallback_reason: Option<String>,
}

#[derive(Clone, Debug)]
pub struct RawMlOutputs {
    pub tier_logits: [f64; 3],
    pub delta_probs: [f64; 2],
    pub effort_logits: [f64; 3],
    pub exec_logits: [f64; 3],
}

#[async_trait]
pub trait MlRouterBackend: Send + Sync {
    async fn infer(&self, prompt: &str, config: &ModelConfig) -> (RawMlOutputs, InferMeta);
    fn name(&self) -> &'static str;
}

#[derive(Default)]
pub struct CalibratedFallbackBackend {
    pub reason: Option<&'static str>,
}

impl CalibratedFallbackBackend {
    pub fn with_reason(reason: &'static str) -> Self {
        Self {
            reason: Some(reason),
        }
    }
}

#[async_trait]
impl MlRouterBackend for CalibratedFallbackBackend {
    fn name(&self) -> &'static str {
        "calibrated_fallback"
    }

    async fn infer(&self, prompt: &str, _config: &ModelConfig) -> (RawMlOutputs, InferMeta) {
        (
            sync_fallback_infer(prompt),
            InferMeta {
                model_used: "fallback".to_string(),
                fallback_reason: self
                    .reason
                    .map(str::to_string)
                    .or_else(|| Some("heuristic_default".to_string())),
            },
        )
    }
}

/// Returns fixed logits for cascade / routing tests.
#[derive(Clone)]
pub struct StubLogitsBackend {
    pub raw: RawMlOutputs,
    pub model_tag: String,
}

#[async_trait]
impl MlRouterBackend for StubLogitsBackend {
    fn name(&self) -> &'static str {
        "onnx_native"
    }

    async fn infer(&self, _prompt: &str, _config: &ModelConfig) -> (RawMlOutputs, InferMeta) {
        (
            self.raw.clone(),
            InferMeta {
                model_used: self.model_tag.clone(),
                fallback_reason: None,
            },
        )
    }
}

fn sync_fallback_infer(prompt: &str) -> RawMlOutputs {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in prompt.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let len = prompt.chars().count() as f64;
    let words = prompt.split_whitespace().count() as f64;
    let hard_kw = prompt.to_ascii_lowercase().contains("refactor")
        || prompt.contains("architecture")
        || prompt.contains("debug");
    let tier_base = (hash % 1000) as f64 / 1000.0;
    let tier_logits = [
        0.4 + tier_base * 0.5 - words * 0.01,
        0.2 + (len / 500.0).min(1.0) * 0.3,
        if hard_kw { 0.85 } else { 0.1 + tier_base * 0.2 },
    ];
    let effort_logits = [
        -0.2,
        0.3 + (words / 80.0).min(0.8),
        if hard_kw { 0.9 } else { -0.1 },
    ];
    let exec_logits = [
        0.5,
        if words > 40.0 { 0.6 } else { -0.2 },
        if hard_kw && words > 60.0 { 0.7 } else { -0.5 },
    ];
    RawMlOutputs {
        tier_logits,
        delta_probs: [0.15 + tier_base * 0.2, 0.08 + tier_base * 0.1],
        effort_logits,
        exec_logits,
    }
}

#[cfg(feature = "ml-onnx")]
pub mod onnx {
    use std::path::Path;
    use std::sync::Arc;

    use super::*;
    use crate::auto::ml_composition::onnx as ort_backend;
    use crate::auto::ml_composition::onnx::OnnxLoadError;

    pub struct OnnxRouterBackend {
        inner: Arc<ort_backend::OnnxRouterBackend>,
        model_tag: String,
    }

    impl OnnxRouterBackend {
        pub fn try_new(models_dir: &Path, cfg: &ModelConfig) -> Result<Self, OnnxLoadError> {
            let inner = ort_backend::OnnxRouterBackend::new(models_dir, cfg)?;
            let model_tag = inner.model_tag().to_string();
            Ok(Self {
                inner: Arc::new(inner),
                model_tag,
            })
        }
    }

    #[async_trait]
    impl MlRouterBackend for OnnxRouterBackend {
        fn name(&self) -> &'static str {
            "onnx_native"
        }

        async fn infer(&self, prompt: &str, config: &ModelConfig) -> (RawMlOutputs, InferMeta) {
            let inner = Arc::clone(&self.inner);
            let prompt_owned = prompt.to_string();
            let prompt_for_panic = prompt_owned.clone();
            let config = config.clone();
            let model_tag = self.model_tag.clone();
            tokio::task::spawn_blocking(move || match inner.infer_sync(&prompt_owned, &config) {
                Ok(raw) => (
                    raw,
                    InferMeta {
                        model_used: model_tag,
                        fallback_reason: None,
                    },
                ),
                Err(e) => (
                    sync_fallback_infer(&prompt_owned),
                    InferMeta {
                        model_used: "fallback".to_string(),
                        fallback_reason: Some(format!("onnx_infer_error: {e}")),
                    },
                ),
            })
            .await
            .unwrap_or_else(|_| {
                (
                    sync_fallback_infer(&prompt_for_panic),
                    InferMeta {
                        model_used: "fallback".to_string(),
                        fallback_reason: Some("onnx_task_panic".to_string()),
                    },
                )
            })
        }
    }
}

#[derive(Clone)]
pub struct HttpSidecarBackend {
    pub base_url: String,
    client: reqwest::Client,
}

impl HttpSidecarBackend {
    pub fn new(base_url: String) -> Result<Self, String> {
        let base_url = validate_sidecar_url(&base_url)?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(SIDECAR_TIMEOUT)
            .build()
            .map_err(|e| format!("sidecar http client: {e}"))?;
        Ok(Self { base_url, client })
    }
}

#[derive(Deserialize)]
struct SidecarResponse {
    tier_logits: Vec<f64>,
    delta_probs: Vec<f64>,
    effort_logits: Vec<f64>,
    exec_logits: Vec<f64>,
}

#[async_trait]
impl MlRouterBackend for HttpSidecarBackend {
    fn name(&self) -> &'static str {
        "http_sidecar"
    }

    async fn infer(&self, prompt: &str, config: &ModelConfig) -> (RawMlOutputs, InferMeta) {
        let url = format!("{}/infer", self.base_url.trim_end_matches('/'));
        let body = serde_json::json!({ "prompt": prompt });
        let Ok(resp) = self.client.post(&url).json(&body).send().await else {
            return CalibratedFallbackBackend::with_reason("sidecar_unreachable")
                .infer(prompt, config)
                .await;
        };
        if !resp.status().is_success() {
            return CalibratedFallbackBackend::with_reason("sidecar_http_error")
                .infer(prompt, config)
                .await;
        }
        let Some(bytes) = read_capped_sidecar_body(resp).await else {
            return CalibratedFallbackBackend::with_reason("sidecar_oversized")
                .infer(prompt, config)
                .await;
        };
        let Ok(parsed) = serde_json::from_slice::<SidecarResponse>(&bytes) else {
            return CalibratedFallbackBackend::with_reason("sidecar_invalid_json")
                .infer(prompt, config)
                .await;
        };
        let tier_logits = three(&parsed.tier_logits, [0.0, 0.0, 0.0]);
        let delta_probs = two(&parsed.delta_probs, [0.1, 0.05]);
        let effort_logits = three(&parsed.effort_logits, [0.0, 0.0, 0.0]);
        let exec_logits = three(&parsed.exec_logits, [0.0, 0.0, 0.0]);
        let all = [
            tier_logits.as_slice(),
            delta_probs.as_slice(),
            effort_logits.as_slice(),
            exec_logits.as_slice(),
        ];
        if all.iter().all(|s| logits_finite(s)) {
            return (
                RawMlOutputs {
                    tier_logits,
                    delta_probs,
                    effort_logits,
                    exec_logits,
                },
                InferMeta {
                    model_used: "http_sidecar".to_string(),
                    fallback_reason: None,
                },
            );
        }
        CalibratedFallbackBackend::with_reason("sidecar_non_finite")
            .infer(prompt, config)
            .await
    }
}

async fn read_capped_sidecar_body(mut resp: reqwest::Response) -> Option<Vec<u8>> {
    if resp
        .content_length()
        .is_some_and(|n| n > SIDECAR_RESPONSE_MAX_BYTES as u64)
    {
        return None;
    }
    let mut buf = Vec::new();
    loop {
        let chunk = match resp.chunk().await {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(_) => return None,
        };
        if buf.len().saturating_add(chunk.len()) > SIDECAR_RESPONSE_MAX_BYTES {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    Some(buf)
}

fn three(src: &[f64], default: [f64; 3]) -> [f64; 3] {
    let mut out = default;
    for (i, v) in src.iter().take(3).enumerate() {
        out[i] = *v;
    }
    out
}

fn two(src: &[f64], default: [f64; 2]) -> [f64; 2] {
    let mut out = default;
    for (i, v) in src.iter().take(2).enumerate() {
        out[i] = *v;
    }
    out
}

pub fn backend_for_model_dir(model_dir: &str, cfg: &ModelConfig) -> Arc<dyn MlRouterBackend> {
    #[cfg(feature = "ml-onnx")]
    {
        let dir = Path::new(model_dir);
        match onnx::OnnxRouterBackend::try_new(dir, cfg) {
            Ok(b) => Arc::new(b),
            Err(super::onnx::OnnxLoadError::TokenizerMissing) => {
                Arc::new(CalibratedFallbackBackend::with_reason("tokenizer_missing"))
            }
            Err(super::onnx::OnnxLoadError::ShaMismatch) => {
                Arc::new(CalibratedFallbackBackend::with_reason("sha_mismatch"))
            }
            Err(super::onnx::OnnxLoadError::OrtDylibMissing) => {
                Arc::new(CalibratedFallbackBackend::with_reason("ort_dylib_missing"))
            }
            Err(super::onnx::OnnxLoadError::OrtDylibLoadFailed(_)) => Arc::new(
                CalibratedFallbackBackend::with_reason("ort_dylib_load_failed"),
            ),
            Err(super::onnx::OnnxLoadError::Runtime(ref msg))
                if msg.starts_with("ort_dylib_load_failed") =>
            {
                Arc::new(CalibratedFallbackBackend::with_reason(
                    "ort_dylib_load_failed",
                ))
            }
            Err(_) => Arc::new(CalibratedFallbackBackend::with_reason("onnx_load_error")),
        }
    }
    #[cfg(not(feature = "ml-onnx"))]
    {
        let _ = (model_dir, cfg);
        Arc::new(CalibratedFallbackBackend::with_reason(
            "onnx_feature_disabled",
        ))
    }
}

#[derive(Clone)]
pub struct Layer1Router {
    pub v7: ModelConfig,
    pub v8: Option<ModelConfig>,
    pub v9: Option<ModelConfig>,
    active_en: String,
    cascade: CascadeMode,
    cascade_classifier: CascadeMode,
    ood: OodGateConfig,
    backend: Arc<dyn MlRouterBackend>,
    /// Multilingual ONNX when `v8_model_dir` loads a real model; not default_v8 config + v7 weights.
    v8_onnx: Option<Arc<dyn MlRouterBackend>>,
}

impl Layer1Router {
    pub fn from_settings(settings: &MlCompositionSettings) -> Result<Self, String> {
        let v7 = if settings.v7_model_dir.is_empty() {
            super::config::default_v7_config()
        } else {
            ModelConfig::load_dir(Path::new(&settings.v7_model_dir), &settings.preset)?
        };
        let v8 = if settings.load_v8 {
            if settings.v8_model_dir.is_empty() {
                Some(super::config::default_v8_config())
            } else {
                Some(ModelConfig::load_dir(
                    Path::new(&settings.v8_model_dir),
                    &settings.preset,
                )?)
            }
        } else {
            None
        };
        let v9 = if settings.active_en_router == "v9a" || settings.active_en_router == "v9b" {
            if !settings.v7_model_dir.is_empty() {
                Some(ModelConfig::load_dir(
                    Path::new(&settings.v7_model_dir),
                    &settings.preset,
                )?)
            } else {
                None
            }
        } else {
            None
        };
        let backend: Arc<dyn MlRouterBackend> = if !settings.sidecar_url.is_empty() {
            Arc::new(HttpSidecarBackend::new(settings.sidecar_url.clone())?)
        } else if !settings.v7_model_dir.is_empty() {
            backend_for_model_dir(&settings.v7_model_dir, &v7)
        } else {
            Arc::new(CalibratedFallbackBackend::with_reason("no_models_dir"))
        };
        let v8_onnx = if settings.load_v8 && !settings.v8_model_dir.is_empty() {
            let v8_cfg =
                ModelConfig::load_dir(Path::new(&settings.v8_model_dir), &settings.preset)?;
            let candidate = backend_for_model_dir(&settings.v8_model_dir, &v8_cfg);
            (candidate.name() == "onnx_native").then_some(candidate)
        } else {
            None
        };
        let cascade_classifier = settings.classifier_cascade_mode.unwrap_or_else(|| {
            if v7.version == "v7" {
                CascadeMode::EvalLift
            } else {
                settings.cascade_mode
            }
        });
        Ok(Self {
            v7,
            v8,
            v9,
            active_en: settings.active_en_router.clone(),
            cascade: settings.cascade_mode,
            cascade_classifier,
            ood: settings.ood_gate.clone(),
            backend,
            v8_onnx,
        })
    }

    /// Inject backends for integration tests (English prompts avoid non-English gating).
    pub fn from_backends(
        settings: MlCompositionSettings,
        backend: Arc<dyn MlRouterBackend>,
        v8_onnx: Option<Arc<dyn MlRouterBackend>>,
    ) -> Result<Self, String> {
        let v7 = if settings.v7_model_dir.is_empty() {
            super::config::default_v7_config()
        } else {
            ModelConfig::load_dir(Path::new(&settings.v7_model_dir), &settings.preset)?
        };
        let v8 = if settings.load_v8 {
            if settings.v8_model_dir.is_empty() {
                Some(super::config::default_v8_config())
            } else {
                Some(ModelConfig::load_dir(
                    Path::new(&settings.v8_model_dir),
                    &settings.preset,
                )?)
            }
        } else {
            None
        };
        let cascade_classifier = settings.classifier_cascade_mode.unwrap_or_else(|| {
            if v7.version == "v7" {
                CascadeMode::EvalLift
            } else {
                settings.cascade_mode
            }
        });
        Ok(Self {
            v7,
            v8,
            v9: None,
            active_en: settings.active_en_router.clone(),
            cascade: settings.cascade_mode,
            cascade_classifier,
            ood: settings.ood_gate.clone(),
            backend,
            v8_onnx,
        })
    }

    pub async fn route(&self, prompt: &str) -> Layer1Output {
        self.route_with_cascade(prompt, self.cascade).await
    }

    /// Step classifier (`step_classifier = local_model`) uses thresholds calibrated for this cascade.
    pub async fn route_for_step_classifier(&self, prompt: &str) -> Layer1Output {
        self.route_with_cascade(prompt, self.cascade_classifier)
            .await
    }

    async fn route_with_cascade(&self, prompt: &str, cascade: CascadeMode) -> Layer1Output {
        let (non_en, lang_hint) = if std::env::var("OCTO_ML_PARITY_IGNORE_LANGUAGE")
            .ok()
            .as_deref()
            == Some("1")
        {
            (false, "en")
        } else {
            detect_non_english(prompt)
        };
        let config = if non_en {
            self.v8.as_ref().unwrap_or(&self.v7)
        } else if self.active_en == "v9a" || self.active_en == "v9b" {
            self.v9.as_ref().unwrap_or(&self.v7)
        } else {
            &self.v7
        };
        let v7_onnx_only = self.backend.name() == "onnx_native" && self.v8_onnx.is_none();
        let non_english_no_v8 =
            non_en && self.v8_onnx.is_none() && (self.v8.is_none() || v7_onnx_only);
        let (raw, mut meta) = if non_english_no_v8 {
            CalibratedFallbackBackend::with_reason("non_english_no_v8")
                .infer(prompt, config)
                .await
        } else if non_en {
            if let Some(v8b) = &self.v8_onnx {
                v8b.infer(prompt, config).await
            } else {
                self.backend.infer(prompt, config).await
            }
        } else {
            self.backend.infer(prompt, config).await
        };
        let probs = blend_probs(&raw.tier_logits, &raw.delta_probs, &config.temperatures);
        let effort_idx = argmax3(&raw.effort_logits);
        let exec_idx = argmax3(&raw.exec_logits);
        let mut tier_idx = cascade_route(
            probs,
            effort_idx,
            config.preset.tau_low,
            config.preset.tau_mid,
            cascade,
            &config.version,
        );
        if self.ood.enabled {
            let spread = (probs[2] - probs[0]).abs();
            if spread < self.ood.min_confidence || spread > self.ood.max_prob_spread {
                tier_idx = tier_idx.max(1);
            }
        }
        let signal = MlRouterSignal {
            tier: tier_idx,
            effort: effort_idx,
            exec_mode: exec_idx,
            p_low: probs[0],
            p_mid: probs[1],
            p_high: probs[2],
        };
        if meta.fallback_reason.is_some() {
            meta.model_used = "fallback".to_string();
        }
        Layer1Output {
            signal,
            model_used: meta.model_used,
            fallback_reason: meta.fallback_reason,
            lang_hint,
            non_english: non_en,
            probabilities: probs,
        }
    }
}

fn sigmoid(x: f64) -> f64 {
    let clipped = x.clamp(-30.0, 30.0);
    1.0 / (1.0 + (-clipped).exp())
}

pub fn blend_probs(tier_logits: &[f64; 3], deltas: &[f64; 2], temps: &[f64; 3]) -> [f64; 3] {
    let mut p_sig = [0.0; 3];
    for (i, logit) in tier_logits.iter().enumerate() {
        p_sig[i] = sigmoid(logit / temps[i]);
    }
    let p_from_d = [
        p_sig[0],
        (p_sig[0] + deltas[0]).clamp(0.0, 1.0),
        (p_sig[0] + deltas[0] + deltas[1]).clamp(0.0, 1.0),
    ];
    [
        0.5 * p_sig[0] + 0.5 * p_from_d[0],
        0.5 * p_sig[1] + 0.5 * p_from_d[1],
        0.5 * p_sig[2] + 0.5 * p_from_d[2],
    ]
}

pub fn cascade_route(
    probs: [f64; 3],
    effort_idx: u8,
    tau_low: f64,
    tau_mid: f64,
    mode: CascadeMode,
    version: &str,
) -> u8 {
    match mode {
        CascadeMode::UnifiedStrict => cascade_unified_strict(probs, effort_idx, tau_low, tau_mid),
        CascadeMode::EvalLift => cascade_eval_lift(probs, effort_idx, tau_low, tau_mid, version),
    }
}

pub fn cascade_unified_strict(probs: [f64; 3], effort_idx: u8, tau_low: f64, tau_mid: f64) -> u8 {
    if effort_idx == 2 {
        return 2;
    }
    if probs[0] >= tau_low && effort_idx == 0 {
        return 0;
    }
    if probs[1] >= tau_mid {
        return 1;
    }
    2
}

pub fn cascade_eval_lift(
    probs: [f64; 3],
    effort_idx: u8,
    tau_low: f64,
    tau_mid: f64,
    version: &str,
) -> u8 {
    if version == "v7" {
        if probs[0] >= tau_low {
            return if effort_idx == 2 { 1 } else { 0 };
        }
        if probs[1] >= tau_mid {
            return 1;
        }
        return 2;
    }
    if probs[0] >= tau_low && effort_idx != 2 {
        return 0;
    }
    if effort_idx == 2 || probs[1] < tau_mid {
        return 2;
    }
    1
}

fn argmax3(vals: &[f64; 3]) -> u8 {
    let mut best = 0u8;
    let mut score = vals[0];
    for (i, v) in vals.iter().enumerate().skip(1) {
        if *v > score {
            score = *v;
            best = i as u8;
        }
    }
    best
}

pub fn tier_to_band(tier: u8) -> crate::auto::delegate::Band {
    match tier {
        0 => crate::auto::delegate::Band::Easy,
        1 => crate::auto::delegate::Band::Medium,
        _ => crate::auto::delegate::Band::Hard,
    }
}
