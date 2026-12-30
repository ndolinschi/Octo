#![cfg(feature = "ml-onnx")]

use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use once_cell::sync::OnceCell;
use ort::environment::{Environment, GlobalThreadPoolOptions};
use ort::inputs;
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::Tensor;
use parking_lot::Mutex;
use sha2::Sha256;
use tokenizers::Tokenizer;

use super::config::{resolve_default_tokenizer_path, resolve_version_model_dir, ModelConfig};
use super::layer1::RawMlOutputs;

const SHA256_HEX_LEN: usize = 64;

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    use sha2::Digest;
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().into()
}

static ORT_ENV: OnceCell<Result<Arc<Environment>, OnnxLoadError>> = OnceCell::new();

fn ort_environment() -> Result<Arc<Environment>, OnnxLoadError> {
    let cached = ORT_ENV.get_or_init(try_create_ort_environment);
    match cached {
        Ok(env) => Ok(Arc::clone(env)),
        Err(err) => Err(clone_load_error(err)),
    }
}

fn clone_load_error(err: &OnnxLoadError) -> OnnxLoadError {
    match err {
        OnnxLoadError::Missing(msg) => OnnxLoadError::Missing(msg.clone()),
        OnnxLoadError::ShaMismatch => OnnxLoadError::ShaMismatch,
        OnnxLoadError::TokenizerMissing => OnnxLoadError::TokenizerMissing,
        OnnxLoadError::OrtDylibMissing => OnnxLoadError::OrtDylibMissing,
        OnnxLoadError::OrtDylibLoadFailed(e) => {
            OnnxLoadError::Runtime(format!("ort_dylib_load_failed: {e}"))
        }
        OnnxLoadError::Runtime(msg) => OnnxLoadError::Runtime(msg.clone()),
    }
}

fn ort_dylib_search_paths() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let file_name = format!(
        "{}onnxruntime{}",
        std::env::consts::DLL_PREFIX,
        std::env::consts::DLL_SUFFIX
    );
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            out.push(parent.join(&file_name));
        }
    }
    for candidate in [
        "/usr/lib/x86_64-linux-gnu/libonnxruntime.so",
        "/usr/lib/libonnxruntime.so",
    ] {
        out.push(PathBuf::from(candidate));
    }
    out
}

fn discover_ort_dylib() -> Option<PathBuf> {
    if env::var("OCTO_ML_SKIP_ORT_DISCOVER")
        .ok()
        .is_some_and(|v| v.trim() == "1")
    {
        return None;
    }
    ort_dylib_search_paths()
        .into_iter()
        .find(|path| path.is_file())
}

fn try_create_ort_environment() -> Result<Arc<Environment>, OnnxLoadError> {
    // Load the dylib before any other `ort` API call: `GlobalThreadPoolOptions` triggers `ort::api()`,
    // which would panic on a bad/missing dylib instead of returning an error.
    let builder = match env::var("ORT_DYLIB_PATH") {
        Ok(raw) if !raw.trim().is_empty() => {
            let path = Path::new(raw.trim());
            if !path.is_file() {
                return Err(OnnxLoadError::OrtDylibMissing);
            }
            ort::init_from(path).map_err(OnnxLoadError::OrtDylibLoadFailed)?
        }
        _ => {
            let path = discover_ort_dylib().ok_or(OnnxLoadError::OrtDylibMissing)?;
            ort::init_from(&path).map_err(OnnxLoadError::OrtDylibLoadFailed)?
        }
    };
    let pool = GlobalThreadPoolOptions::default()
        .with_intra_threads(1)
        .map_err(|e| OnnxLoadError::Runtime(format!("ort_intra_threads: {e}")))?;
    builder
        .with_name("octo_router")
        .with_global_thread_pool(pool)
        .build()
        .map_err(|e| OnnxLoadError::Runtime(e.to_string()))
        .map(Arc::new)
}

pub(crate) struct OnnxRouterBackend {
    session: Arc<OnnxSession>,
}

pub(crate) struct OnnxSession {
    session: Mutex<Session>,
    input_names: HashSet<String>,
    tokenizer: Tokenizer,
    tokenizer_lock: Mutex<()>,
    model_tag: String,
}

pub(crate) enum OnnxLoadError {
    Missing(String),
    ShaMismatch,
    TokenizerMissing,
    OrtDylibMissing,
    OrtDylibLoadFailed(ort::LoadDynamicError),
    Runtime(String),
}

impl std::fmt::Display for OnnxLoadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing(msg) => write!(f, "{msg}"),
            Self::ShaMismatch => write!(f, "ONNX SHA-256 mismatch"),
            Self::TokenizerMissing => write!(f, "tokenizer missing"),
            Self::OrtDylibMissing => write!(f, "ort dylib path missing or not a file"),
            Self::OrtDylibLoadFailed(e) => write!(f, "ort dylib load failed: {e}"),
            Self::Runtime(msg) => write!(f, "{msg}"),
        }
    }
}

fn skip_onnx_sha256() -> bool {
    env::var("OCTO_ML_SKIP_ONNX_SHA256")
        .ok()
        .is_some_and(|v| v.trim() == "1")
}

fn ort_x64_quant_enabled() -> bool {
    env::var("OCTO_ML_ORT_X64QUANTPRECISION")
        .ok()
        .is_none_or(|v| v.trim() != "0")
}

fn verify_sha256_file(path: &Path, expected: &str) -> Result<(), OnnxLoadError> {
    if skip_onnx_sha256() {
        return Ok(());
    }
    if expected.len() != SHA256_HEX_LEN || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(OnnxLoadError::Missing(
            "onnx_sha256 must be a 64-character hex SHA-256 digest".into(),
        ));
    }
    let bytes = fs::read(path).map_err(|e| OnnxLoadError::Runtime(e.to_string()))?;
    let digest = hex::encode(sha256_bytes(&bytes));
    if digest != expected.to_ascii_lowercase() {
        return Err(OnnxLoadError::ShaMismatch);
    }
    Ok(())
}

fn verify_tokenizer(path: &Path, expected: Option<&str>) -> Result<(), OnnxLoadError> {
    if !path.is_file() {
        return Err(OnnxLoadError::TokenizerMissing);
    }
    if let Some(expected) = expected {
        if skip_onnx_sha256() {
            return Ok(());
        }
        let bytes = fs::read(path).map_err(|e| OnnxLoadError::Runtime(e.to_string()))?;
        let digest = hex::encode(sha256_bytes(&bytes));
        if digest != expected.to_ascii_lowercase() {
            return Err(OnnxLoadError::ShaMismatch);
        }
    }
    Ok(())
}

fn truncate_token_ids(ids: &[u32], cfg: &ModelConfig) -> Vec<i64> {
    if ids.len() <= cfg.max_len {
        return ids.iter().map(|&id| i64::from(id)).collect();
    }
    let mut out: Vec<i64> = ids[..cfg.head_len]
        .iter()
        .map(|&id| i64::from(id))
        .collect();
    out.extend(
        ids[ids.len().saturating_sub(cfg.tail_len)..]
            .iter()
            .map(|&id| i64::from(id)),
    );
    out
}

fn build_session(model_path: &Path) -> Result<Session, OnnxLoadError> {
    let env = ort_environment()?;
    let mut builder = Session::builder(&env)
        .map_err(|e| OnnxLoadError::Runtime(e.to_string()))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| OnnxLoadError::Runtime(e.to_string()))?
        .with_intra_threads(1)
        .map_err(|e| OnnxLoadError::Runtime(e.to_string()))?
        .with_inter_threads(1)
        .map_err(|e| OnnxLoadError::Runtime(e.to_string()))?
        .with_memory_pattern(false)
        .map_err(|e| OnnxLoadError::Runtime(e.to_string()))?
        .with_parallel_execution(false)
        .map_err(|e| OnnxLoadError::Runtime(e.to_string()))?;
    if ort_x64_quant_enabled() {
        builder = builder
            .with_precise_qmm()
            .map_err(|e| OnnxLoadError::Runtime(e.to_string()))?;
    }
    builder
        .commit_from_file(model_path)
        .map_err(|e| OnnxLoadError::Runtime(e.to_string()))
}

pub(crate) fn try_load_session(
    models_dir: &Path,
    cfg: &ModelConfig,
    tokenizer_path: Option<PathBuf>,
) -> Result<Arc<OnnxSession>, OnnxLoadError> {
    let model_dir = resolve_version_model_dir(models_dir, &cfg.version);
    let onnx_path = cfg.derived_onnx_path(&model_dir);
    if !onnx_path.is_file() {
        return Err(OnnxLoadError::Missing(format!(
            "ONNX file not found: {}",
            onnx_path.display()
        )));
    }
    if let Some(expected) = cfg.onnx_sha256.as_deref() {
        verify_sha256_file(&onnx_path, expected)?;
    }
    if let Some(expected_bytes) = cfg.onnx_bytes {
        let len = fs::metadata(&onnx_path)
            .map_err(|e| OnnxLoadError::Runtime(e.to_string()))?
            .len();
        if len != expected_bytes {
            return Err(OnnxLoadError::Runtime(format!(
                "ONNX byte size mismatch: expected {expected_bytes}, got {len}"
            )));
        }
    }
    let tok_path = tokenizer_path.or_else(|| resolve_default_tokenizer_path(&model_dir));
    let tok_path = tok_path.ok_or(OnnxLoadError::TokenizerMissing)?;
    verify_tokenizer(&tok_path, cfg.tokenizer_sha256.as_deref())?;
    let tokenizer =
        Tokenizer::from_file(&tok_path).map_err(|e| OnnxLoadError::Runtime(e.to_string()))?;
    let session = build_session(&onnx_path)?;
    let input_names: HashSet<String> = session
        .inputs()
        .iter()
        .map(|input| input.name().to_string())
        .collect();
    Ok(Arc::new(OnnxSession {
        session: Mutex::new(session),
        input_names,
        tokenizer,
        tokenizer_lock: Mutex::new(()),
        model_tag: format!("onnx:{}", cfg.version),
    }))
}

impl OnnxRouterBackend {
    pub fn new(models_dir: &Path, cfg: &ModelConfig) -> Result<Self, OnnxLoadError> {
        let explicit = env::var("OCTO_ML_TOKENIZER_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        let session = try_load_session(models_dir, cfg, explicit)?;
        Ok(Self { session })
    }

    pub fn infer_sync(&self, prompt: &str, cfg: &ModelConfig) -> Result<RawMlOutputs, String> {
        let _tok_guard = self.session.tokenizer_lock.lock();
        let encoding = self
            .session
            .tokenizer
            .encode(
                if cfg.prefix.is_empty() {
                    prompt.to_string()
                } else {
                    format!("{}{}", cfg.prefix, prompt)
                },
                true,
            )
            .map_err(|e| e.to_string())?;
        let ids: Vec<u32> = encoding.get_ids().to_vec();
        let seq = truncate_token_ids(&ids, cfg);
        let len = seq.len();
        if !self.session.input_names.contains("input_ids") {
            return Err("ONNX session missing input_ids".into());
        }
        let mask: Vec<i64> = vec![1; len];
        let zeros: Vec<i64> = vec![0; len];
        let mut session = self.session.session.lock();
        let input_ids = Tensor::from_array(([1, len], seq)).map_err(|e| e.to_string())?;
        let attention_mask = Tensor::from_array(([1, len], mask)).map_err(|e| e.to_string())?;
        let token_type_ids = Tensor::from_array(([1, len], zeros)).map_err(|e| e.to_string())?;
        let outputs = if self.session.input_names.contains("token_type_ids") {
            session
                .run(inputs![
                    "input_ids" => &input_ids,
                    "attention_mask" => &attention_mask,
                    "token_type_ids" => &token_type_ids,
                ])
                .map_err(|e| e.to_string())?
        } else {
            session
                .run(inputs![
                    "input_ids" => &input_ids,
                    "attention_mask" => &attention_mask,
                ])
                .map_err(|e| e.to_string())?
        };
        let pick = |name: &str, idx: usize, size: usize| -> Result<Vec<f32>, String> {
            if let Some(val) = outputs.get(name) {
                return tensor_to_vec(val, size);
            }
            tensor_to_vec(&outputs[idx], size)
        };
        let tl = pick("tier_logits", 0, 3)?;
        let dp = pick("delta_pred", 1, 2)?;
        let el = pick("effort_logits", 2, 3)?;
        let eml = pick("exec_mode_logits", 3, 3).unwrap_or_else(|_| vec![0.0, 0.0, 0.0]);
        Ok(RawMlOutputs {
            tier_logits: f32_to_f643(&tl),
            delta_probs: f32_to_f642(&dp),
            effort_logits: f32_to_f643(&el),
            exec_logits: f32_to_f643(&eml),
        })
    }

    pub fn model_tag(&self) -> &str {
        &self.session.model_tag
    }
}

fn tensor_to_vec(output: &ort::value::DynValue, size: usize) -> Result<Vec<f32>, String> {
    let (_shape, data) = output
        .try_extract_tensor::<f32>()
        .map_err(|e| e.to_string())?;
    let flat: Vec<f32> = data.to_vec();
    if flat.len() < size {
        return Err(format!("tensor has {} elements, need {size}", flat.len()));
    }
    Ok(flat.into_iter().take(size).collect())
}

fn f32_to_f643(v: &[f32]) -> [f64; 3] {
    [f64::from(v[0]), f64::from(v[1]), f64::from(v[2])]
}

fn f32_to_f642(v: &[f32]) -> [f64; 2] {
    [f64::from(v[0]), f64::from(v[1])]
}
