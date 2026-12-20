use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::config::{CascadeMode, MlCompositionSettings, ModelConfig, OodGateConfig};
use super::language::detect_non_english;

pub const LEARNED_VERSION: &str = "learned-ml-v1";

pub const TIERS: [&str; 3] = ["low", "mid", "high"];
pub const EFFORTS: [&str; 3] = ["low", "medium", "high"];
pub const EXEC_MODES: [&str; 3] = ["direct", "subagent", "swarm"];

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
    pub lang_hint: &'static str,
    pub non_english: bool,
    pub probabilities: [f64; 3],
}

#[derive(Clone, Debug)]
pub struct RawMlOutputs {
    pub tier_logits: [f64; 3],
    pub delta_probs: [f64; 2],
    pub effort_logits: [f64; 3],
    pub exec_logits: [f64; 3],
}

pub trait MlRouterBackend: Send + Sync {
    fn infer(&self, prompt: &str, config: &ModelConfig) -> RawMlOutputs;
    fn name(&self) -> &'static str;
}

pub struct CalibratedFallbackBackend;

impl MlRouterBackend for CalibratedFallbackBackend {
    fn name(&self) -> &'static str {
        "calibrated_fallback"
    }

    fn infer(&self, prompt: &str, _config: &ModelConfig) -> RawMlOutputs {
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
}

#[cfg(feature = "ml-onnx")]
pub mod onnx {
    use super::*;

    pub struct OnnxRouterBackend;

    impl MlRouterBackend for OnnxRouterBackend {
        fn name(&self) -> &'static str {
            "onnx_native"
        }

        fn infer(&self, _prompt: &str, _config: &ModelConfig) -> RawMlOutputs {
            CalibratedFallbackBackend.infer(_prompt, _config)
        }
    }
}

#[derive(Clone)]
pub struct HttpSidecarBackend {
    pub base_url: String,
    client: reqwest::blocking::Client,
}

impl HttpSidecarBackend {
    pub fn new(base_url: String) -> Self {
        Self {
            base_url,
            client: reqwest::blocking::Client::new(),
        }
    }
}

#[derive(Deserialize)]
struct SidecarResponse {
    tier_logits: Vec<f64>,
    delta_probs: Vec<f64>,
    effort_logits: Vec<f64>,
    exec_logits: Vec<f64>,
}

impl MlRouterBackend for HttpSidecarBackend {
    fn name(&self) -> &'static str {
        "http_sidecar"
    }

    fn infer(&self, prompt: &str, _config: &ModelConfig) -> RawMlOutputs {
        let url = format!("{}/infer", self.base_url.trim_end_matches('/'));
        let body = serde_json::json!({ "prompt": prompt });
        let Ok(resp) = self
            .client
            .post(url)
            .json(&body)
            .timeout(std::time::Duration::from_millis(500))
            .send()
        else {
            return CalibratedFallbackBackend.infer(prompt, _config);
        };
        let Ok(parsed) = resp.json::<SidecarResponse>() else {
            return CalibratedFallbackBackend.infer(prompt, _config);
        };
        RawMlOutputs {
            tier_logits: three(&parsed.tier_logits, [0.0, 0.0, 0.0]),
            delta_probs: two(&parsed.delta_probs, [0.1, 0.05]),
            effort_logits: three(&parsed.effort_logits, [0.0, 0.0, 0.0]),
            exec_logits: three(&parsed.exec_logits, [0.0, 0.0, 0.0]),
        }
    }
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

#[derive(Clone)]
pub struct Layer1Router {
    pub v7: ModelConfig,
    pub v8: Option<ModelConfig>,
    pub v9: Option<ModelConfig>,
    active_en: String,
    cascade: CascadeMode,
    ood: OodGateConfig,
    backend: Arc<dyn MlRouterBackend>,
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
            Arc::new(HttpSidecarBackend::new(settings.sidecar_url.clone()))
        } else {
            #[cfg(feature = "ml-onnx")]
            {
                Arc::new(onnx::OnnxRouterBackend)
            }
            #[cfg(not(feature = "ml-onnx"))]
            {
                Arc::new(CalibratedFallbackBackend)
            }
        };
        Ok(Self {
            v7,
            v8,
            v9,
            active_en: settings.active_en_router.clone(),
            cascade: settings.cascade_mode,
            ood: settings.ood_gate.clone(),
            backend,
        })
    }

    pub fn route(&self, prompt: &str) -> Layer1Output {
        let (non_en, lang_hint) = detect_non_english(prompt);
        let (config, model_used) = if non_en {
            if let Some(v8) = &self.v8 {
                (v8, "v8_multilingual".to_string())
            } else {
                (&self.v7, "v7_en".to_string())
            }
        } else if self.active_en == "v9a" || self.active_en == "v9b" {
            if let Some(v9) = &self.v9 {
                (v9, format!("{}_en", self.active_en))
            } else {
                (&self.v7, "v7_en".to_string())
            }
        } else {
            (&self.v7, "v7_en".to_string())
        };
        let raw = self.backend.infer(prompt, config);
        let probs = blend_probs(&raw.tier_logits, &raw.delta_probs, &config.temperatures);
        let effort_idx = argmax3(&raw.effort_logits);
        let exec_idx = argmax3(&raw.exec_logits);
        let mut tier_idx = cascade_route(
            probs,
            effort_idx,
            config.preset.tau_low,
            config.preset.tau_mid,
            self.cascade,
        );
        if self.cascade == CascadeMode::EvalLift && effort_idx == 2 && tier_idx == 0 {
            tier_idx = 1;
        }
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
        Layer1Output {
            signal,
            model_used,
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
) -> u8 {
    if effort_idx == 2 {
        return match mode {
            CascadeMode::UnifiedStrict => 2,
            CascadeMode::EvalLift => 2,
        };
    }
    if probs[0] >= tau_low && effort_idx == 0 {
        return 0;
    }
    if probs[1] >= tau_mid {
        return 1;
    }
    2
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
