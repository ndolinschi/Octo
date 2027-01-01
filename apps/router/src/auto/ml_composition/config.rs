use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value as JsonValue;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CascadeMode {
    #[default]
    UnifiedStrict,
    EvalLift,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum StepClassifier {
    #[default]
    Jev,
    LocalModel,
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
    /// Overrides cascade for `step_classifier = local_model` only; compose/session keeps `cascade_mode`.
    pub classifier_cascade_mode: Option<CascadeMode>,
    pub preset: String,
    pub sidecar_url: String,
    pub classifier_weights_path: String,
    pub enable_layer2: bool,
    pub enable_layer3: bool,
    pub cliff_tokens: u32,
    pub compact_summary_tokens: u32,
    pub ood_gate: OodGateConfig,
    pub load_v8: bool,
    pub step_classifier: StepClassifier,
}

impl Default for MlCompositionSettings {
    fn default() -> Self {
        Self {
            v7_model_dir: String::new(),
            v8_model_dir: String::new(),
            active_en_router: "v7".to_string(),
            cascade_mode: CascadeMode::UnifiedStrict,
            classifier_cascade_mode: None,
            preset: "quality_q97".to_string(),
            sidecar_url: String::new(),
            classifier_weights_path: String::new(),
            enable_layer2: true,
            enable_layer3: true,
            cliff_tokens: 200_000,
            compact_summary_tokens: 6_000,
            ood_gate: OodGateConfig::default(),
            load_v8: true,
            step_classifier: StepClassifier::Jev,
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
    pub onnx_sha256: Option<String>,
    pub tokenizer_sha256: Option<String>,
    pub onnx_bytes: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
struct RawProductionConfig {
    #[serde(default)]
    version: String,
    #[serde(default)]
    onnx_file: Option<String>,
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
    onnx_sha256: Option<String>,
    #[serde(default)]
    tokenizer_sha256: Option<String>,
    #[serde(default)]
    onnx_bytes: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
struct RawPreset {
    tau_low: f64,
    tau_mid: f64,
}

fn deep_merge_json(base: JsonValue, patch: JsonValue) -> JsonValue {
    match (base, patch) {
        (JsonValue::Object(mut base_map), JsonValue::Object(patch_map)) => {
            for (key, patch_val) in patch_map {
                let merged = if let Some(base_val) = base_map.get(&key) {
                    if base_val.is_object() && patch_val.is_object() {
                        deep_merge_json(base_val.clone(), patch_val)
                    } else {
                        patch_val
                    }
                } else {
                    patch_val
                };
                base_map.insert(key, merged);
            }
            JsonValue::Object(base_map)
        }
        (_, patch) => patch,
    }
}

fn read_json_file(path: &Path) -> Result<JsonValue, String> {
    let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn bundled_v7_raw_json() -> JsonValue {
    serde_json::from_str(include_str!("v7_bundled_production_config.json"))
        .expect("bundled v7 production config")
}

#[cfg(feature = "ml-onnx")]
pub fn model_dir_has_config(dir: &Path) -> bool {
    [
        "production_config.json",
        "router_config.json",
        "config_patch.json",
    ]
    .iter()
    .any(|name| dir.join(name).is_file())
}

#[cfg(feature = "ml-onnx")]
pub fn resolve_version_model_dir(models_dir: &Path, version: &str) -> PathBuf {
    if model_dir_has_config(models_dir) {
        return models_dir.to_path_buf();
    }
    let versioned = models_dir.join(version);
    if model_dir_has_config(&versioned) {
        return versioned;
    }
    versioned
}

impl ModelConfig {
    pub fn load_dir(dir: &Path, preset_name: &str) -> Result<Self, String> {
        let resolved = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
        for name in ["production_config.json", "router_config.json"] {
            let path = resolved.join(name);
            if path.is_file() {
                let mut raw = read_json_file(&path)?;
                let patch_path = resolved.join("config_patch.json");
                if patch_path.is_file() {
                    let patch = read_json_file(&patch_path)?;
                    raw = deep_merge_json(raw, patch);
                }
                return Self::parse_json_value(raw, Some(&resolved), preset_name);
            }
        }
        let patch_path = resolved.join("config_patch.json");
        if patch_path.is_file() {
            let patch = read_json_file(&patch_path)?;
            let base = bundled_v7_raw_json();
            let merged = deep_merge_json(base, patch);
            return Self::parse_json_value(merged, Some(&resolved), preset_name);
        }
        Err(format!(
            "missing production_config.json or config_patch.json in {}",
            dir.display()
        ))
    }

    pub fn load_file(path: &Path, preset_name: &str) -> Result<Self, String> {
        let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
        Self::parse_json(&text, path.parent(), preset_name)
    }

    pub fn parse_json(text: &str, dir: Option<&Path>, preset_name: &str) -> Result<Self, String> {
        let value: JsonValue = serde_json::from_str(text).map_err(|e| e.to_string())?;
        Self::parse_json_value(value, dir, preset_name)
    }

    fn parse_json_value(
        value: JsonValue,
        _dir: Option<&Path>,
        preset_name: &str,
    ) -> Result<Self, String> {
        let raw: RawProductionConfig = serde_json::from_value(value).map_err(|e| e.to_string())?;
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
            onnx_sha256: raw
                .onnx_sha256
                .map(|s| s.to_ascii_lowercase())
                .filter(|s| !s.is_empty()),
            tokenizer_sha256: raw
                .tokenizer_sha256
                .map(|s| s.to_ascii_lowercase())
                .filter(|s| !s.is_empty()),
            onnx_bytes: raw.onnx_bytes,
        })
    }

    pub fn derived_onnx_path(&self, dir: &Path) -> PathBuf {
        dir.join(&self.onnx_file)
    }
}

pub fn default_v7_config() -> ModelConfig {
    let text = include_str!("v7_bundled_production_config.json");
    ModelConfig::parse_json(text, None, "quality_q97").expect("embedded v7 config")
}

#[cfg(feature = "ml-onnx")]
pub fn resolve_default_tokenizer_path(model_dir: &Path) -> Option<PathBuf> {
    for rel in ["tokenizer/tokenizer.json", "tokenizer.json"] {
        let candidate = model_dir.join(rel);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn default_v8_config() -> ModelConfig {
    let text = include_str!("v8_production_config.json");
    ModelConfig::parse_json(text, None, "quality_q97").expect("embedded v8 config")
}
