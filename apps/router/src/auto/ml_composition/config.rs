use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CascadeMode {
    #[default]
    UnifiedStrict,
    EvalLift,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct OodGateConfig {
    pub enabled: bool,
    pub max_prob_spread: f64,
    pub min_confidence: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default)]
pub struct MlCompositionSettings {
    pub v7_model_dir: String,
    pub v8_model_dir: String,
    pub active_en_router: String,
    pub cascade_mode: CascadeMode,
    pub preset: String,
    pub sidecar_url: String,
    pub classifier_weights_path: String,
    pub enable_layer2: bool,
    pub enable_layer3: bool,
    pub cliff_tokens: u32,
    pub compact_summary_tokens: u32,
    pub ood_gate: OodGateConfig,
    pub load_v8: bool,
}

impl Default for MlCompositionSettings {
    fn default() -> Self {
        Self {
            v7_model_dir: String::new(),
            v8_model_dir: String::new(),
            active_en_router: "v7".to_string(),
            cascade_mode: CascadeMode::UnifiedStrict,
            preset: "quality_q97".to_string(),
            sidecar_url: String::new(),
            classifier_weights_path: String::new(),
            enable_layer2: true,
            enable_layer3: true,
            cliff_tokens: 200_000,
            compact_summary_tokens: 6_000,
            ood_gate: OodGateConfig::default(),
            load_v8: true,
        }
    }
}

#[derive(Clone, Debug)]
pub struct PresetThresholds {
    pub tau_low: f64,
    pub tau_mid: f64,
}

#[derive(Clone, Debug)]
pub struct ModelConfig {
    pub version: String,
    pub onnx_file: String,
    pub max_len: usize,
    pub head_len: usize,
    pub tail_len: usize,
    pub prefix: String,
    pub pad_token_id: u32,
    pub temperatures: [f64; 3],
    pub temp_effort: Option<f64>,
    pub preset: PresetThresholds,
    pub tier_names: Vec<String>,
    pub effort_names: Vec<String>,
    pub exec_mode_names: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[allow(dead_code)]
struct RawProductionConfig {
    #[serde(default)]
    version: String,
    #[serde(default)]
    onnx_file: Option<String>,
    #[serde(default)]
    onnx_sha256: Option<String>,
    #[serde(default)]
    max_length: Option<usize>,
    #[serde(default)]
    max_len: Option<usize>,
    #[serde(default)]
    head_tokens: Option<usize>,
    #[serde(default)]
    head_len: Option<usize>,
    #[serde(default)]
    tail_tokens: Option<usize>,
    #[serde(default)]
    tail_len: Option<usize>,
    #[serde(default)]
    text_prefix: Option<String>,
    #[serde(default)]
    prefix: Option<String>,
    #[serde(default)]
    pad_token_id: Option<u32>,
    #[serde(default)]
    temperatures: Vec<f64>,
    #[serde(default)]
    temp_tier: Option<f64>,
    #[serde(default)]
    temp_effort: Option<f64>,
    #[serde(default)]
    default_preset: Option<String>,
    #[serde(default)]
    presets: HashMap<String, RawPreset>,
    #[serde(default)]
    presets_val_tuned: HashMap<String, RawPreset>,
    #[serde(default)]
    tier_names: Vec<String>,
    #[serde(default)]
    effort_names: Vec<String>,
    #[serde(default)]
    exec_mode_names: Vec<String>,
    #[serde(default)]
    slug: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct RawPreset {
    tau_low: f64,
    tau_mid: f64,
}

impl ModelConfig {
    pub fn load_dir(dir: &Path, preset_name: &str) -> Result<Self, String> {
        let path = dir.join("production_config.json");
        if !path.is_file() {
            let alt = dir.join("router_config.json");
            if alt.is_file() {
                return Self::load_file(&alt, preset_name);
            }
            return Err(format!(
                "missing production_config.json in {}",
                dir.display()
            ));
        }
        Self::load_file(&path, preset_name)
    }

    pub fn load_file(path: &Path, preset_name: &str) -> Result<Self, String> {
        let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
        Self::parse_json(&text, path.parent(), preset_name)
    }

    pub fn parse_json(text: &str, dir: Option<&Path>, preset_name: &str) -> Result<Self, String> {
        let raw: RawProductionConfig = serde_json::from_str(text).map_err(|e| e.to_string())?;
        let max_len = raw.max_length.or(raw.max_len).unwrap_or(512);
        let head_len = raw.head_tokens.or(raw.head_len).unwrap_or(160);
        let tail_len = raw
            .tail_tokens
            .or(raw.tail_len)
            .unwrap_or(max_len.saturating_sub(head_len));
        let prefix = raw.text_prefix.or(raw.prefix).unwrap_or_default();
        let pad_token_id = raw.pad_token_id.unwrap_or(0);
        let mut temperatures = [1.0, 1.0, 1.0];
        for (i, t) in raw.temperatures.iter().take(3).enumerate() {
            temperatures[i] = *t;
        }
        if temperatures == [1.0, 1.0, 1.0] {
            if let Some(t) = raw.temp_tier {
                temperatures = [t, t, t];
            }
        }
        for (i, t) in temperatures.iter().enumerate() {
            if !t.is_finite() || *t <= 0.0 {
                return Err(format!("temperatures[{i}] must be finite and > 0"));
            }
        }
        let onnx_file = raw.onnx_file.clone().unwrap_or_else(|| {
            if raw.version.starts_with("v7") {
                "octo_router_v7_int8.onnx".to_string()
            } else if raw.version.starts_with("v8") {
                "octo_router_v8_int8.onnx".to_string()
            } else {
                format!("octo_router_{}.onnx", raw.version)
            }
        });
        if let (Some(base), Some(sha)) = (dir, raw.onnx_sha256.as_deref()) {
            let onnx_path = base.join(&onnx_file);
            if onnx_path.is_file() {
                let _ = sha;
            }
        }
        let preset_key = raw.default_preset.as_deref().unwrap_or(preset_name);
        let preset = raw
            .presets
            .get(preset_key)
            .or_else(|| raw.presets_val_tuned.get(preset_key))
            .or_else(|| raw.presets.get("quality_q97"))
            .or_else(|| raw.presets_val_tuned.get("quality_q97"))
            .or_else(|| raw.presets.get("balanced_q95"))
            .map(|p| PresetThresholds {
                tau_low: p.tau_low,
                tau_mid: p.tau_mid,
            })
            .ok_or_else(|| format!("preset {preset_key} not found in config"))?;
        if !preset.tau_low.is_finite() || preset.tau_low <= 0.0 {
            return Err("preset tau_low must be finite and > 0".into());
        }
        if !preset.tau_mid.is_finite() || preset.tau_mid <= 0.0 {
            return Err("preset tau_mid must be finite and > 0".into());
        }
        if let Some(t) = raw.temp_effort {
            if !t.is_finite() || t <= 0.0 {
                return Err("temp_effort must be finite and > 0".into());
            }
        }
        Ok(Self {
            version: if raw.version.is_empty() {
                "unknown".to_string()
            } else {
                raw.version
            },
            onnx_file,
            max_len,
            head_len,
            tail_len,
            prefix,
            pad_token_id,
            temperatures,
            temp_effort: raw.temp_effort,
            preset,
            tier_names: if raw.tier_names.is_empty() {
                vec!["low".into(), "mid".into(), "high".into()]
            } else {
                raw.tier_names
            },
            effort_names: if raw.effort_names.is_empty() {
                vec!["low".into(), "medium".into(), "high".into()]
            } else {
                raw.effort_names
            },
            exec_mode_names: if raw.exec_mode_names.is_empty() {
                vec!["direct".into(), "subagent".into(), "swarm".into()]
            } else {
                raw.exec_mode_names
            },
        })
    }

    pub fn derived_onnx_path(&self, dir: &Path) -> PathBuf {
        dir.join(&self.onnx_file)
    }
}

pub fn default_v7_config() -> ModelConfig {
    let text = include_str!("v7_production_config.json");
    ModelConfig::parse_json(text, None, "quality_q97").expect("embedded v7 config")
}

pub fn default_v8_config() -> ModelConfig {
    let text = include_str!("v8_production_config.json");
    ModelConfig::parse_json(text, None, "quality_q97").expect("embedded v8 config")
}
