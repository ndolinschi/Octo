#![cfg(feature = "ml-onnx")]

//! Spawns `octo` with a bogus `ORT_DYLIB_PATH`; the process must stay up and serve fallback L1.

use std::fs;
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[test]
fn bad_ort_dylib_path_router_starts_and_compose_falls_back() {
    let Some(models_dir) = std::env::var("OCTO_ML_MODELS_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .filter(|p| {
            std::path::Path::new(p)
                .join("octo_router_v7_int8.onnx")
                .is_file()
        })
    else {
        eprintln!("skip bad_ort_dylib: OCTO_ML_MODELS_DIR unset or missing weights");
        return;
    };

    let root = scratch_root();
    let config = root.join("config");
    fs::create_dir_all(&config).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let bind_addr = format!("127.0.0.1:{port}");
    copy_router_config(&config, &models_dir, &bind_addr);

    let bogus_dylib = root.join("libonnxruntime.so.bogus");
    fs::write(&bogus_dylib, b"not-a-dylib").unwrap();

    let mut child = Command::new(env!("CARGO_BIN_EXE_octo"))
        .current_dir(&root)
        .env("OCTO_CONFIG", &config)
        .env("ORT_DYLIB_PATH", &bogus_dylib)
        .env("OCTO_HISTORY_TOKEN_KEY", "test-key")
        .env(octo::prices::REFRESH_ENV, "off")
        .env("RUST_LOG", "warn")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn octo");

    let health_url = format!("http://{bind_addr}/health");
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        if curl_ok(&health_url) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        curl_ok(&health_url),
        "router did not become healthy (stderr: {})",
        child_stderr_snippet(&mut child)
    );

    let compose_url = format!("http://{bind_addr}/autoroute/v1/compose/step");
    let body = r#"{"prompt":"Fix unit tests in src/main.rs","telemetry":{"step_idx":1,"tokens_in":800,"tokens_out":120}}"#;
    let out = curl_post_json(&compose_url, body).expect("compose/step");
    let json: serde_json::Value = serde_json::from_str(&out).expect("json");
    let dec = &json["decision"];
    assert_eq!(
        dec["l1_model_used"].as_str(),
        Some("fallback"),
        "expected fallback L1, got {}",
        dec["l1_model_used"]
    );
    let reason = dec["l1_fallback_reason"].as_str().unwrap_or("");
    assert!(
        reason == "ort_dylib_load_failed" || reason == "ort_dylib_missing",
        "unexpected fallback reason: {reason}"
    );

    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn unset_ort_dylib_without_discoverable_library_falls_back() {
    let Some(models_dir) = std::env::var("OCTO_ML_MODELS_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .filter(|p| {
            std::path::Path::new(p)
                .join("octo_router_v7_int8.onnx")
                .is_file()
        })
    else {
        eprintln!("skip unset_ort_dylib: OCTO_ML_MODELS_DIR unset or missing weights");
        return;
    };

    let root = scratch_root();
    let config = root.join("config");
    fs::create_dir_all(&config).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let bind_addr = format!("127.0.0.1:{port}");
    copy_router_config(&config, &models_dir, &bind_addr);

    let mut child = Command::new(env!("CARGO_BIN_EXE_octo"))
        .current_dir(&root)
        .env("OCTO_CONFIG", &config)
        .env("OCTO_ML_SKIP_ORT_DISCOVER", "1")
        .env_remove("ORT_DYLIB_PATH")
        .env("OCTO_HISTORY_TOKEN_KEY", "test-key")
        .env(octo::prices::REFRESH_ENV, "off")
        .env("RUST_LOG", "warn")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn octo");

    let health_url = format!("http://{bind_addr}/health");
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        if curl_ok(&health_url) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        curl_ok(&health_url),
        "router did not become healthy (stderr: {})",
        child_stderr_snippet(&mut child)
    );

    let compose_url = format!("http://{bind_addr}/autoroute/v1/compose/step");
    let body = r#"{"prompt":"Fix unit tests","telemetry":{"step_idx":1,"tokens_in":800,"tokens_out":120}}"#;
    let out = curl_post_json(&compose_url, body).expect("compose/step");
    let json: serde_json::Value = serde_json::from_str(&out).expect("json");
    let dec = &json["decision"];
    assert_eq!(dec["l1_model_used"].as_str(), Some("fallback"));
    assert_eq!(
        dec["l1_fallback_reason"].as_str(),
        Some("ort_dylib_missing")
    );

    let _ = child.kill();
    let _ = child.wait();
}

fn curl_ok(url: &str) -> bool {
    Command::new("curl")
        .args(["-sfS", "-o", "/dev/null", url])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn curl_post_json(url: &str, json_body: &str) -> std::io::Result<String> {
    let out = Command::new("curl")
        .args([
            "-sfS",
            "-X",
            "POST",
            "-H",
            "content-type: application/json",
            "-d",
            json_body,
            url,
        ])
        .output()?;
    if !out.status.success() {
        return Err(std::io::Error::other(format!(
            "curl status {:?}: {}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn child_stderr_snippet(child: &mut std::process::Child) -> String {
    if let Some(stderr) = child.stderr.take() {
        use std::io::Read;
        let mut buf = Vec::new();
        let _ = std::io::BufReader::new(stderr)
            .take(4096)
            .read_to_end(&mut buf);
        return String::from_utf8_lossy(&buf).into_owned();
    }
    String::new()
}

fn scratch_root() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "octo-bad-ort-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("scratch");
    dir
}

fn copy_router_config(config_dst: &std::path::Path, models_dir: &str, bind_addr: &str) {
    let src = std::path::Path::new("config");
    for name in [
        "upstream.toml",
        "limits.toml",
        "openai.toml",
        "openrouter.toml",
        "anthropic.toml",
        "llm.toml",
        "decision.toml",
        "prices.toml",
        "history.toml",
    ] {
        fs::copy(src.join(name), config_dst.join(name)).expect("copy config");
    }
    let autoroute = fs::read_to_string(src.join("autoroute.toml")).expect("autoroute");
    let autoroute = autoroute
        .lines()
        .map(|line| {
            if line.starts_with("v7_model_dir") {
                format!("v7_model_dir = \"{models_dir}\"")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(config_dst.join("autoroute.toml"), autoroute).expect("write autoroute");
    fs::write(
        config_dst.join("server.toml"),
        format!("[server]\nbind_addr = \"{bind_addr}\"\n"),
    )
    .expect("server.toml");
    let hist = config_dst.join("history.sqlite");
    fs::write(
        config_dst.join("history.toml"),
        format!("[history]\ndatabase_path = \"{}\"\n", hist.display()),
    )
    .expect("history.toml");
}
