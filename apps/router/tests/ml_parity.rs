#![cfg(feature = "ml-onnx")]

use std::env;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;

use octo::auto::ml_composition::{
    backend_for_model_dir, blend_probs, cascade_eval_lift, ModelConfig, TIERS,
};

const TOL: f64 = 1e-3;

// Logit parity against val_parity_200.jsonl requires ONNX Runtime 1.32.x (same as the MCP
// reference dump). With `ort` `load-dynamic`, set ORT_DYLIB_PATH to libonnxruntime.so.1.32.0.

fn env_path(name: &str) -> Option<String> {
    env::var(name).ok().filter(|s| !s.trim().is_empty())
}

fn is_parity_meta_row(row: &serde_json::Value) -> bool {
    row.get("_parity_meta")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
        || row
            .get("__parity_meta__")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
}

fn max_abs(a: &[f64], b: &[f64]) -> f64 {
    a.iter()
        .zip(b.iter())
        .map(|(x, y)| (x - y).abs())
        .fold(0.0, f64::max)
}

#[derive(Default, serde::Serialize)]
struct ParitySummary {
    rows: usize,
    tier_mismatches: u64,
    max_abs_tl: f64,
    max_abs_dp: f64,
    max_abs_el: f64,
    max_abs_eml: f64,
    max_abs_prob: f64,
    logit_tolerance_failures: u64,
    failures: u64,
    repeats_per_row: u64,
}

#[tokio::test]
async fn val_parity_reference_onnx() {
    let parity_path = match env_path("OCTO_ML_PARITY_JSONL") {
        Some(p) => PathBuf::from(p),
        None => return,
    };
    let models_dir = match env_path("OCTO_ML_MODELS_DIR") {
        Some(p) => PathBuf::from(p),
        None => panic!("OCTO_ML_PARITY_JSONL is set but OCTO_ML_MODELS_DIR is missing"),
    };
    if !parity_path.is_file() {
        panic!(
            "OCTO_ML_PARITY_JSONL is set but file not found: {}",
            parity_path.display()
        );
    }
    if !models_dir.is_dir() {
        panic!(
            "OCTO_ML_MODELS_DIR is set but not a directory: {}",
            models_dir.display()
        );
    }

    let expected_rows: usize = env::var("OCTO_ML_PARITY_EXPECTED_ROWS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(200);
    let repeats: u64 = env::var("OCTO_ML_PARITY_REPEATS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(5);
    let cfg = ModelConfig::load_dir(&models_dir, "quality_q97").expect("model config");
    let tau_low = cfg.preset.tau_low;
    let tau_mid = cfg.preset.tau_mid;
    let backend = backend_for_model_dir(&models_dir.to_string_lossy(), &cfg);
    let mut summary = ParitySummary {
        repeats_per_row: repeats,
        ..Default::default()
    };

    let file = File::open(&parity_path).expect("open parity jsonl");
    for line in BufReader::new(file).lines() {
        let line = line.expect("read line");
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let row: serde_json::Value = serde_json::from_str(trimmed).expect("json line");
        if is_parity_meta_row(&row) {
            continue;
        }
        summary.rows += 1;
        let text = row["text"].as_str().expect("text field");
        let ref_tl: Vec<f64> = serde_json::from_value(row["tl"].clone()).expect("tl");
        let ref_dp: Vec<f64> = serde_json::from_value(row["dp"].clone()).expect("dp");
        let ref_el: Vec<f64> = serde_json::from_value(row["el"].clone()).expect("el");
        let ref_eml: Vec<f64> = serde_json::from_value(row["eml"].clone()).expect("eml");
        let ref_tier = parse_tier_index(
            row.get("tier_q97")
                .or_else(|| row.get("tier"))
                .or_else(|| row.get("tier_idx"))
                .expect("tier_q97"),
        );

        for _ in 0..repeats {
            let (out, meta) = backend.infer(text, &cfg).await;
            assert!(
                meta.model_used.starts_with("onnx:"),
                "expected onnx inference, got {:?} ({:?})",
                meta.model_used,
                meta.fallback_reason
            );
            summary.max_abs_tl = summary.max_abs_tl.max(max_abs(&out.tier_logits, &ref_tl));
            summary.max_abs_dp = summary
                .max_abs_dp
                .max(max_abs(&out.delta_probs, &f64_slice2(&ref_dp)));
            summary.max_abs_el = summary.max_abs_el.max(max_abs(&out.effort_logits, &ref_el));
            summary.max_abs_eml = summary.max_abs_eml.max(max_abs(&out.exec_logits, &ref_eml));
            let probs = blend_probs(&out.tier_logits, &out.delta_probs, &cfg.temperatures);
            let ref_probs = blend_probs(&f64_arr3(&ref_tl), &f64_arr2(&ref_dp), &cfg.temperatures);
            summary.max_abs_prob = summary.max_abs_prob.max(max_abs(&probs, &ref_probs));
            let abs_tl = max_abs(&out.tier_logits, &ref_tl);
            let abs_dp = max_abs(&out.delta_probs, &f64_slice2(&ref_dp));
            let abs_el = max_abs(&out.effort_logits, &ref_el);
            let abs_eml = max_abs(&out.exec_logits, &ref_eml);
            let abs_prob = max_abs(&probs, &ref_probs);
            if abs_tl > TOL || abs_dp > TOL || abs_el > TOL || abs_eml > TOL || abs_prob > TOL {
                summary.logit_tolerance_failures += 1;
            }
            let effort_idx = argmax3(&out.effort_logits);
            let tier_idx = cascade_eval_lift(probs, effort_idx, tau_low, tau_mid, "v7");
            if tier_idx != ref_tier {
                summary.tier_mismatches += 1;
                summary.failures += 1;
            }
        }
    }

    assert_eq!(
        summary.rows,
        expected_rows,
        "expected {expected_rows} data rows in {}",
        parity_path.display()
    );

    if let Some(out_path) = env_path("OCTO_ML_PARITY_SUMMARY_OUT") {
        let out_path = PathBuf::from(out_path);
        if let Some(parent) = out_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(
            &out_path,
            serde_json::to_string_pretty(&summary).expect("json"),
        )
        .expect("write parity summary");
    }

    assert_eq!(
        summary.logit_tolerance_failures, 0,
        "logit/prob tolerance failures: {}",
        summary.logit_tolerance_failures
    );
    assert_eq!(summary.failures, 0, "failures: {}", summary.failures);
    assert_eq!(
        summary.tier_mismatches, 0,
        "tier mismatches: {}",
        summary.tier_mismatches
    );
    assert!(
        summary.max_abs_prob <= TOL,
        "max_abs_prob {}",
        summary.max_abs_prob
    );
}

fn parse_tier_index(value: &serde_json::Value) -> u8 {
    if let Some(s) = value.as_str() {
        if let Some(idx) = TIERS.iter().position(|t| *t == s) {
            return idx as u8;
        }
        if let Ok(n) = s.parse::<u8>() {
            return n;
        }
        panic!("invalid tier label: {s}");
    }
    if let Some(n) = value.as_u64() {
        return n as u8;
    }
    panic!("tier field must be a number or low|mid|high");
}

fn f64_slice2(v: &[f64]) -> Vec<f64> {
    v.to_vec()
}

fn f64_arr3(v: &[f64]) -> [f64; 3] {
    [v[0], v[1], v[2]]
}

fn f64_arr2(v: &[f64]) -> [f64; 2] {
    [v[0], v[1]]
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
