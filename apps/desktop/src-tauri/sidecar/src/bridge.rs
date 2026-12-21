//! Ties the pieces together: override, settings, the optional router, free ports, PATH, spawn, health, stop.
//!
//! Start order (design P8): read `harness.env`; when the router is switched on and has an upstream key, start the
//! router on a free loopback port with a generated client key and wait for its `/health`; then start the harness,
//! pointed at `http://127.0.0.1:<port>/autoroute`. A router that fails does not block the app: the harness starts
//! alone and the failure is kept as a notice ([`Bridge::notices`]). Stop order: harness first, then router.

use crate::health::{self, WaitError};
use crate::logfile::{tail_lines, CappedLog, SharedLog, DEFAULT_MAX_BYTES};
use crate::process::{self, Sidecar, SpawnSpec, STOP_GRACE};
use crate::settings::RouterSettings;
use crate::{port, router, shellenv};
use serde::Serialize;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const LOG_NAME: &str = "harness.log";
pub use crate::router::LOG_NAME as ROUTER_LOG_NAME;

/// The harness reads its bridge API token from this variable.
pub const TOKEN_ENV: &str = "HARNESS_API_TOKEN";

/// How many log lines a notice carries.
const NOTICE_LOG_LINES: usize = 30;
/// The router opens SQLite and applies migrations before it listens.
const ROUTER_HEALTH_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug)]
pub struct BridgeConfig {
    /// The sidecar executable.
    pub harness_bin: PathBuf,
    /// `harness serve --data-dir`; `harness.env` lives here.
    pub data_dir: PathBuf,
    /// Where `harness.log` and `router.log` (and their `.1` rotations) go.
    pub log_dir: PathBuf,
    /// `OCTO_BRIDGE_URL`: when set and non-empty, nothing is started.
    pub override_url: Option<String>,
    /// `OCTO_BRIDGE_TOKEN`: the API token of the harness at `override_url` (none: the webview sends no token).
    pub override_token: Option<String>,
    /// The bundled router executable; None when the app was built without one.
    pub router_bin: Option<PathBuf>,
    /// The router's data: `config/` fragments, `history.sqlite`, `router.pid` (default: `{data_dir}/../router`).
    pub router_dir: PathBuf,
    /// The settings file the shell reads (default: `{data_dir}/harness.env`).
    pub settings_path: PathBuf,
    pub health_timeout: Duration,
    pub router_health_timeout: Duration,
    pub log_max_bytes: u64,
    /// Where the built phone web client may be, best first (see [`crate::web`]). The first with an `index.html`
    /// becomes the harness's `HARNESS_REMOTE_WEB_DIR` unless the person set one.
    pub web_dir_candidates: Vec<PathBuf>,
    /// When true, skip the login-shell PATH query (tests: predictable `PATH` and no profile timeout on CI macOS).
    pub skip_login_shell: bool,
}

impl BridgeConfig {
    pub fn new(
        harness_bin: PathBuf,
        data_dir: PathBuf,
        log_dir: PathBuf,
        override_url: Option<String>,
    ) -> Self {
        let router_dir = data_dir
            .parent()
            .map(|p| p.join("router"))
            .unwrap_or_else(|| data_dir.join("router"));
        let settings_path = data_dir.join("harness.env");
        Self {
            harness_bin,
            data_dir,
            log_dir,
            override_url,
            override_token: None,
            router_bin: None,
            router_dir,
            settings_path,
            health_timeout: health::DEFAULT_TIMEOUT,
            router_health_timeout: ROUTER_HEALTH_TIMEOUT,
            log_max_bytes: DEFAULT_MAX_BYTES,
            web_dir_candidates: Vec::new(),
            skip_login_shell: false,
        }
    }

    /// Sets where the built phone web client may be, best first.
    pub fn with_web_dirs(mut self, dirs: Vec<PathBuf>) -> Self {
        self.web_dir_candidates = dirs;
        self
    }

    /// Sets the API token of an overridden (externally started) harness.
    pub fn with_override_token(mut self, token: Option<String>) -> Self {
        self.override_token = token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        self
    }

    /// Sets the bundled router executable.
    pub fn with_router(mut self, router_bin: PathBuf) -> Self {
        self.router_bin = Some(router_bin);
        self
    }
}

/// Something the UI should tell the person without blocking them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Notice {
    /// `router_failed`.
    pub kind: String,
    pub message: String,
    pub log_tail: String,
}

/// What the webview needs to reach the harness: its URL and the API token it requires on `/v1` (empty when the
/// harness is an external one started without a token).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Connection {
    pub url: String,
    pub token: String,
}

/// A started (or overridden) bridge. Fields drop in order: harness first, then router.
pub struct Running {
    pub url: String,
    /// The API token this run's harness was started with (a new one for every start). Never logged.
    token: String,
    harness: Option<Sidecar>,
    router: Option<Sidecar>,
}

/// Normalises `OCTO_BRIDGE_URL`: trimmed, no trailing slash, must be http(s); None when unset or blank.
pub fn parse_override(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(v) = value.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    if !(v.starts_with("http://") || v.starts_with("https://")) {
        return Err(format!(
            "OCTO_BRIDGE_URL must start with http:// or https:// (got \"{v}\")"
        ));
    }
    Ok(Some(v.trim_end_matches('/').to_string()))
}

/// The arguments of `harness serve` for this port and data dir.
pub fn serve_args(port: u16, data_dir: &std::path::Path) -> Vec<String> {
    vec![
        "serve".into(),
        "--addr".into(),
        format!("127.0.0.1:{port}"),
        "--data-dir".into(),
        data_dir.to_string_lossy().into_owned(),
    ]
}

/// [`serve_args`] plus `--base-url` when the harness should talk to a router. (The router client key is not an
/// argument: it goes in the environment as `HARNESS_OCTO_KEY` so it never shows in a process listing.)
pub fn harness_args(port: u16, data_dir: &std::path::Path, base_url: Option<&str>) -> Vec<String> {
    let mut args = serve_args(port, data_dir);
    if let Some(u) = base_url {
        args.push("--base-url".into());
        args.push(u.into());
    }
    args
}

/// Owns at most one running harness (and router). All methods block; call them from a blocking thread.
pub struct Bridge {
    cfg: BridgeConfig,
    running: Mutex<Option<Running>>,
    /// Cached failure from an eager background start, consumed once by the first `connection()` call so the UI
    /// does not pay a second start-up timeout; cleared on `restart_connection()` and `stop()`.
    initial_error: Mutex<Option<String>>,
    /// Why the router did not start in the current run.
    router_failure: Mutex<Option<String>>,
}

impl Bridge {
    pub fn new(cfg: BridgeConfig) -> Self {
        Self {
            cfg,
            running: Mutex::new(None),
            initial_error: Mutex::new(None),
            router_failure: Mutex::new(None),
        }
    }

    pub fn log_path(&self) -> PathBuf {
        self.cfg.log_dir.join(LOG_NAME)
    }

    pub fn router_log_path(&self) -> PathBuf {
        self.cfg.log_dir.join(ROUTER_LOG_NAME)
    }

    pub fn log_tail(&self, lines: usize) -> String {
        tail_lines(&self.log_path(), lines)
    }

    /// Notices for the current run: empty when all is well, one `router_failed` when the router was wanted but did
    /// not come up or stopped unexpectedly after start-up (the harness runs without it).
    pub fn notices(&self) -> Vec<Notice> {
        let mut failure = self.router_failure.lock().ok().and_then(|g| g.clone());
        if failure.is_none() {
            let exited = self.running.lock().ok().and_then(|mut g| {
                let r = g.as_mut()?;
                let sc = r.router.as_mut()?;
                let why = sc.exited()?;
                r.router = None;
                let _ = std::fs::remove_file(self.cfg.router_dir.join(router::PID_NAME));
                Some(format!("The router stopped unexpectedly: {why}."))
            });
            if let Some(msg) = exited {
                self.set_router_failure(Some(msg.clone()));
                failure = Some(msg);
            }
        }
        match failure {
            Some(message) => vec![Notice {
                kind: "router_failed".into(),
                message,
                log_tail: tail_lines(&self.router_log_path(), NOTICE_LOG_LINES),
            }],
            None => Vec::new(),
        }
    }

    /// Starts the sidecar eagerly (e.g. from app `.setup()` on a background thread) while the WebView boots.
    /// If startup fails, the error is cached for the first [`Bridge::connection`] call so it is reported once
    /// without retrying and doubling the startup timeout.
    pub fn warm(&self) {
        let Ok(mut guard) = self.running.lock() else {
            return;
        };
        if guard.is_some() {
            return;
        }
        match self.start() {
            Ok(running) => {
                self.set_initial_error(None);
                *guard = Some(running);
            }
            Err(err) => {
                self.set_initial_error(Some(err));
            }
        }
    }

    /// The bridge URL, starting the harness on first use. Concurrent callers serialise; later ones get the same URL.
    /// A harness that has died since is restarted.
    pub fn url(&self) -> Result<String, String> {
        self.connection().map(|c| c.url)
    }

    /// [`Bridge::url`] with the API token of the run, for the webview. The token is generated here for every start
    /// and handed to the harness in its environment (`HARNESS_API_TOKEN`), never on the command line or in the log.
    pub fn connection(&self) -> Result<Connection, String> {
        let mut guard = self
            .running
            .lock()
            .map_err(|_| "internal error: bridge state is poisoned".to_string())?;
        if let Some(r) = guard.as_mut() {
            let alive = r
                .harness
                .as_mut()
                .map(|s| s.exited().is_none())
                .unwrap_or(true);
            if alive {
                return Ok(Connection {
                    url: r.url.clone(),
                    token: r.token.clone(),
                });
            }
            *guard = None; // dropped: reaps and sweeps the groups
            self.remove_pid_files();
        }
        if let Some(err) = self.take_initial_error() {
            return Err(err);
        }
        let running = self.start()?;
        let conn = Connection {
            url: running.url.clone(),
            token: running.token.clone(),
        };
        *guard = Some(running);
        Ok(conn)
    }

    /// Stops the harness and the router (if any) and starts them again with the current settings file.
    pub fn restart(&self) -> Result<String, String> {
        self.restart_connection().map(|c| c.url)
    }

    /// [`Bridge::restart`] returning the new run's [`Connection`] (a new token). Holds `self.running` across the
    /// stop and start so concurrent callers cannot interleave between them.
    pub fn restart_connection(&self) -> Result<Connection, String> {
        let mut guard = self
            .running
            .lock()
            .map_err(|_| "internal error: bridge state is poisoned".to_string())?;
        self.set_initial_error(None);
        self.stop_locked(&mut guard);
        let running = self.start()?;
        let conn = Connection {
            url: running.url.clone(),
            token: running.token.clone(),
        };
        *guard = Some(running);
        Ok(conn)
    }

    fn stop_locked(&self, guard: &mut Option<Running>) {
        if let Some(mut r) = guard.take() {
            if let Some(sc) = r.harness.as_mut() {
                sc.stop(STOP_GRACE);
            }
            if let Some(sc) = r.router.as_mut() {
                sc.stop(STOP_GRACE);
            }
            self.remove_pid_files();
        }
    }

    /// Harness first (SIGTERM, 3 s, SIGKILL on its group), then the router. No-op when nothing runs.
    pub fn stop(&self) {
        if let Ok(mut guard) = self.running.lock() {
            self.set_initial_error(None);
            self.stop_locked(&mut guard);
        }
    }

    fn remove_pid_files(&self) {
        let _ = std::fs::remove_file(self.cfg.data_dir.join("harness.pid"));
        let _ = std::fs::remove_file(self.cfg.router_dir.join(router::PID_NAME));
    }

    fn set_initial_error(&self, message: Option<String>) {
        if let Ok(mut g) = self.initial_error.lock() {
            *g = message;
        }
    }

    fn take_initial_error(&self) -> Option<String> {
        self.initial_error.lock().ok().and_then(|mut g| g.take())
    }

    fn set_router_failure(&self, message: Option<String>) {
        if let Ok(mut g) = self.router_failure.lock() {
            *g = message;
        }
    }

    /// Starts the router for `settings`: Ok((process, port, client key)) once its `/health` answers.
    fn start_router(&self) -> Result<(Sidecar, u16, String), String> {
        let cfg = &self.cfg;
        let bin = cfg
            .router_bin
            .as_ref()
            .filter(|p| p.is_file())
            .ok_or_else(|| match &cfg.router_bin {
                Some(p) => format!(
                    "The bundled router is missing at {}. Rebuild the app (scripts/install.sh builds it) or switch the router off.",
                    p.display()
                ),
                None => "This build of Octo has no bundled router. Rebuild the app (scripts/install.sh builds it) or switch the router off.".to_string(),
            })?;
        std::fs::create_dir_all(&cfg.router_dir).map_err(|e| {
            format!(
                "cannot create the router data directory {}: {e}",
                cfg.router_dir.display()
            )
        })?;
        let pidfile = cfg.router_dir.join(router::PID_NAME);
        let reaped_stale = process::kill_stale_named(&pidfile, router::PROCESS_NAMES);
        let log = CappedLog::open(&cfg.log_dir, ROUTER_LOG_NAME, cfg.log_max_bytes)
            .map_err(|e| format!("cannot open the log in {}: {e}", cfg.log_dir.display()))?;
        let log: SharedLog = Arc::new(Mutex::new(log));
        let port = port::pick_free_port().map_err(|e| format!("cannot pick a free port: {e}"))?;
        let key = router::generate_key();
        let config_dir = router::write_config(&cfg.router_dir, port, &key)
            .map_err(|e| format!("cannot write the router configuration: {e}"))?;
        if let Ok(mut l) = log.lock() {
            let _ = l.line(&format!(
                "--- octo: starting {} on 127.0.0.1:{port} (config {})",
                bin.display(),
                config_dir.display()
            ));
            if reaped_stale {
                let _ = l.line("--- octo: terminated a router left over from an earlier run");
            }
        }
        let mut sidecar = Sidecar::spawn(SpawnSpec {
            program: bin,
            args: Vec::new(),
            env: vec![(
                "OCTO_CONFIG".into(),
                config_dir.to_string_lossy().into_owned(),
            )],
            log,
        })
        .map_err(|e| format!("cannot start {}: {e}", bin.display()))?;
        let _ = process::write_pidfile(&pidfile, sidecar.pid());
        let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
        match health::wait_healthy(addr, cfg.router_health_timeout, || sidecar.exited()) {
            Ok(()) => Ok((sidecar, port, key)),
            Err(e) => {
                sidecar.stop(STOP_GRACE);
                let _ = std::fs::remove_file(&pidfile);
                Err(match e {
                    WaitError::Timeout => format!(
                        "The router did not answer /health within {} s.",
                        cfg.router_health_timeout.as_secs()
                    ),
                    WaitError::Gone(why) => format!("The router stopped during start-up: {why}."),
                })
            }
        }
    }

    fn start(&self) -> Result<Running, String> {
        if let Some(url) = parse_override(self.cfg.override_url.as_deref())? {
            self.set_router_failure(None);
            return Ok(Running {
                url,
                token: self.cfg.override_token.clone().unwrap_or_default(),
                harness: None,
                router: None,
            });
        }
        let cfg = &self.cfg;
        if !cfg.harness_bin.is_file() {
            return Err(format!(
                "The bundled harness is missing at {}. Rebuild the app (scripts/install.sh builds it) or set OCTO_HARNESS_BIN.",
                cfg.harness_bin.display()
            ));
        }
        std::fs::create_dir_all(&cfg.data_dir).map_err(|e| {
            format!(
                "cannot create the data directory {}: {e}",
                cfg.data_dir.display()
            )
        })?;

        // 1. Read harness.env once; overlap login-shell resolution with bundled router startup.
        let (settings, user_set) = RouterSettings::load_with_keys(&cfg.settings_path);
        self.set_router_failure(None);
        let inherited = std::env::var("PATH").unwrap_or_default();
        let home = std::env::var("HOME").ok();
        let shell = if cfg.skip_login_shell {
            None
        } else {
            std::env::var("SHELL").ok()
        };
        let resolve_login = || {
            shellenv::resolve(
                shell.as_deref(),
                &inherited,
                home.as_deref(),
                shellenv::DEFAULT_TIMEOUT,
                &user_set,
            )
        };

        let mut router_sc: Option<Sidecar> = None;
        let mut base_url: Option<String> = None;
        let mut env: Vec<(String, String)> = Vec::new();
        let login = if let Some(external) = settings.base_url.clone() {
            base_url = Some(external); // an external router: nothing of ours is started
            resolve_login()
        } else if let (true, Some(upstream)) = (settings.enabled, settings.upstream_key.clone()) {
            let (router_res, login) = std::thread::scope(|s| {
                let login_handle = s.spawn(resolve_login);
                let router_res = self.start_router();
                let login = login_handle.join().unwrap_or_else(|_| {
                    shellenv::resolve(
                        None,
                        &inherited,
                        home.as_deref(),
                        shellenv::DEFAULT_TIMEOUT,
                        &user_set,
                    )
                });
                (router_res, login)
            });
            match router_res {
                Ok((sc, port, client_key)) => {
                    router_sc = Some(sc);
                    base_url = Some(format!("http://127.0.0.1:{port}/autoroute"));
                    // The router forwards the caller's credential upstream; the client key is its own gate.
                    env.push(("HARNESS_OCTO_KEY".into(), client_key));
                    env.push(("ANTHROPIC_API_KEY".into(), upstream));
                }
                Err(message) => self.set_router_failure(Some(message)),
            }
            login
        } else {
            resolve_login()
        };

        // 2. The harness.
        let pidfile = cfg.data_dir.join("harness.pid");
        let reaped_stale = process::kill_stale(&pidfile);
        let log = CappedLog::open(&cfg.log_dir, LOG_NAME, cfg.log_max_bytes)
            .map_err(|e| format!("cannot open the log in {}: {e}", cfg.log_dir.display()))?;
        let log: SharedLog = Arc::new(Mutex::new(log));

        let port = port::pick_free_port().map_err(|e| format!("cannot pick a free port: {e}"))?;
        let path = login.path.clone();
        let args = harness_args(port, &cfg.data_dir, base_url.as_deref());
        if let Ok(mut l) = log.lock() {
            let _ = l.line(&format!(
                "--- octo: starting {} {}",
                cfg.harness_bin.display(),
                args.join(" ")
            ));
            let _ = l.line(&format!("--- octo: PATH={path}"));
            // Names only, never values.
            let _ = l.line(&format!(
                "--- octo: login shell environment forwarded: {}",
                if login.vars.is_empty() {
                    "(none)".to_string()
                } else {
                    login.names().join(", ")
                }
            ));
            if reaped_stale {
                let _ = l.line("--- octo: terminated a harness left over from an earlier run");
            }
        }
        env.extend(login.vars);
        env.push(("PATH".into(), path));
        // The phone web client the app ships, unless the person pointed the harness at another one.
        let process_web = std::env::var(crate::web::WEB_DIR_ENV).ok();
        if let Some(dir) =
            crate::web::resolve_web_dir(&cfg.web_dir_candidates, &user_set, process_web.as_deref())
        {
            if let Ok(mut l) = log.lock() {
                let _ = l.line(&format!(
                    "--- octo: phone web client served from {}",
                    dir.display()
                ));
            }
            env.push((
                crate::web::WEB_DIR_ENV.into(),
                dir.to_string_lossy().into_owned(),
            ));
        }
        // A new bridge token for every run, in the environment only (not an argument, not the log).
        let token = router::generate_key();
        env.push((TOKEN_ENV.into(), token.clone()));

        // On any failure below, `router_sc` is dropped, which stops the router.
        let mut sidecar = Sidecar::spawn(SpawnSpec {
            program: &cfg.harness_bin,
            args,
            env,
            log,
        })
        .map_err(|e| format!("cannot start {}: {e}", cfg.harness_bin.display()))?;
        let _ = process::write_pidfile(&pidfile, sidecar.pid());

        let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
        match health::wait_healthy(addr, cfg.health_timeout, || sidecar.exited()) {
            Ok(()) => Ok(Running {
                url: format!("http://127.0.0.1:{port}"),
                token,
                harness: Some(sidecar),
                router: router_sc,
            }),
            Err(e) => {
                sidecar.stop(STOP_GRACE);
                drop(router_sc);
                self.remove_pid_files();
                Err(match e {
                    WaitError::Timeout => format!(
                        "The harness did not answer /health within {} s.",
                        cfg.health_timeout.as_secs()
                    ),
                    WaitError::Gone(why) => format!("The harness stopped during start-up: {why}."),
                })
            }
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn override_parsing() {
        assert_eq!(parse_override(None), Ok(None));
        assert_eq!(parse_override(Some("  ")), Ok(None));
        assert_eq!(
            parse_override(Some(" http://127.0.0.1:8790/ ")),
            Ok(Some("http://127.0.0.1:8790".into()))
        );
        assert_eq!(
            parse_override(Some("https://h.example")),
            Ok(Some("https://h.example".into()))
        );
        assert!(parse_override(Some("127.0.0.1:8790")).is_err());
    }

    #[test]
    fn serve_arguments() {
        assert_eq!(
            serve_args(4242, std::path::Path::new("/d/harness")),
            [
                "serve",
                "--addr",
                "127.0.0.1:4242",
                "--data-dir",
                "/d/harness"
            ]
        );
    }

    #[test]
    fn override_starts_nothing() {
        let cfg = BridgeConfig::new(
            "/nonexistent".into(),
            "/nonexistent/d".into(),
            "/nonexistent/l".into(),
            Some("http://127.0.0.1:9/".into()),
        );
        let b = Bridge::new(cfg);
        assert_eq!(b.url().unwrap(), "http://127.0.0.1:9");
        assert_eq!(b.url().unwrap(), "http://127.0.0.1:9");
        b.stop();
    }

    #[test]
    fn an_overridden_harness_keeps_the_token_it_was_given() {
        let mk = |token: Option<&str>| {
            Bridge::new(
                BridgeConfig::new(
                    "/nonexistent".into(),
                    "/nonexistent/d".into(),
                    "/nonexistent/l".into(),
                    Some("http://127.0.0.1:9/".into()),
                )
                .with_override_token(token.map(str::to_string)),
            )
        };
        let c = mk(Some("  external-token  ")).connection().unwrap();
        assert_eq!(c.url, "http://127.0.0.1:9");
        assert_eq!(c.token, "external-token");
        assert_eq!(mk(None).connection().unwrap().token, "");
        assert_eq!(mk(Some("  ")).connection().unwrap().token, "");
    }

    #[test]
    fn a_connection_serialises_as_url_and_token() {
        let c = Connection {
            url: "http://127.0.0.1:1".into(),
            token: "t".into(),
        };
        assert_eq!(
            serde_json::to_string(&c).unwrap(),
            r#"{"url":"http://127.0.0.1:1","token":"t"}"#
        );
    }

    #[test]
    fn a_bad_override_is_an_error_not_a_fallback() {
        let cfg = BridgeConfig::new(
            "/nonexistent".into(),
            "/x".into(),
            "/y".into(),
            Some("nope".into()),
        );
        assert!(Bridge::new(cfg)
            .url()
            .unwrap_err()
            .contains("OCTO_BRIDGE_URL"));
    }

    #[test]
    fn a_missing_binary_names_the_path() {
        let cfg = BridgeConfig::new(
            "/nonexistent/harness".into(),
            "/x".into(),
            "/y".into(),
            None,
        );
        let e = Bridge::new(cfg).url().unwrap_err();
        assert!(e.contains("/nonexistent/harness"), "{e}");
    }

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        fn tmp(name: &str) -> PathBuf {
            let d = std::env::temp_dir().join(format!("octo-bridge-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(&d).unwrap();
            d
        }

        fn fake_harness(dir: &std::path::Path, body: &str) -> PathBuf {
            let p = dir.join("harness");
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        }

        fn wait_file_line_count(path: &std::path::Path, want: usize, timeout: Duration) -> usize {
            let t0 = std::time::Instant::now();
            loop {
                if path.is_file() {
                    if let Ok(s) = std::fs::read_to_string(path) {
                        let n = s.lines().count();
                        if n >= want {
                            return n;
                        }
                    }
                }
                assert!(
                    t0.elapsed() < timeout,
                    "timed out waiting for {want} lines in {}",
                    path.display()
                );
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        #[test]
        fn a_harness_that_exits_early_fails_fast_with_its_output_in_the_log() {
            let d = tmp("early");
            let bin = fake_harness(&d, "echo 'boom: cannot open db' >&2; exit 2");
            let mut cfg = BridgeConfig::new(bin, d.join("data"), d.join("logs"), None);
            cfg.health_timeout = Duration::from_secs(10);
            let b = Bridge::new(cfg);
            let t0 = std::time::Instant::now();
            let e = b.url().unwrap_err();
            assert!(
                t0.elapsed() < Duration::from_secs(8),
                "should not wait out the timeout"
            );
            assert!(e.contains("stopped during start-up"), "{e}");
            assert!(
                b.log_tail(20).contains("boom: cannot open db"),
                "{}",
                b.log_tail(20)
            );
            assert!(!d.join("data/harness.pid").exists());
            let _ = std::fs::remove_dir_all(d);
        }

        #[test]
        fn a_harness_that_never_answers_times_out_and_is_stopped() {
            let d = tmp("hang");
            let bin = fake_harness(&d, "sleep 60");
            let mut cfg = BridgeConfig::new(bin, d.join("data"), d.join("logs"), None);
            cfg.health_timeout = Duration::from_millis(500);
            let b = Bridge::new(cfg);
            let e = b.url().unwrap_err();
            assert!(e.contains("did not answer /health"), "{e}");
            let _ = std::fs::remove_dir_all(d);
        }

        /// A tiny stand-in that answers /health on the port it is given, with python3 or nc missing we skip.
        #[test]
        fn a_healthy_harness_is_started_reused_and_stopped() {
            if std::process::Command::new("python3")
                .arg("--version")
                .output()
                .is_err()
            {
                eprintln!("python3 missing: skipping");
                return;
            }
            let d = tmp("ok");
            // Parses `--addr HOST:PORT` from its arguments like the real one.
            let bin = fake_harness(
                &d,
                r#"while [ $# -gt 0 ]; do [ "$1" = "--addr" ] && addr="$2"; shift; done
exec python3 -c '
import http.server, socketserver, sys
host, port = sys.argv[1].split(":")
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header("Content-Length","2"); self.end_headers(); self.wfile.write(b"ok")
    def log_message(self, *a): pass
class S(http.server.HTTPServer):
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]
S((host, int(port)), H).serve_forever()
' "$addr""#,
            );
            let mut cfg = BridgeConfig::new(bin, d.join("data"), d.join("logs"), None);
            cfg.skip_login_shell = true;
            let b = Bridge::new(cfg);
            let url = b.url().unwrap();
            assert!(url.starts_with("http://127.0.0.1:"));
            assert_eq!(b.url().unwrap(), url, "second call reuses the process");
            let pid: u32 = std::fs::read_to_string(d.join("data/harness.pid"))
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            assert!(process::group_alive(pid as i32));
            b.stop();
            std::thread::sleep(Duration::from_millis(50));
            let ps = std::process::Command::new("ps")
                .args(["-A", "-o", "pgid=,stat="])
                .output()
                .unwrap();
            let live = String::from_utf8_lossy(&ps.stdout).lines().any(|l| {
                let mut it = l.split_whitespace();
                it.next().and_then(|p| p.parse::<u32>().ok()) == Some(pid)
                    && !it.next().unwrap_or("Z").starts_with('Z')
            });
            assert!(!live, "no running process left after stop");
            let url2 = b.url().unwrap(); // starts again after a stop
            assert!(url2.starts_with("http://127.0.0.1:"));
            drop(b); // Drop stops it too
            let _ = std::fs::remove_dir_all(d);
        }

        #[test]
        fn warm_caches_initial_error_once_and_clears_on_restart() {
            let d = tmp("warm_err");
            let count_file = d.join("starts.txt");
            let bin = fake_harness(&d, &format!("echo x >> '{}'\nexit 1", count_file.display()));
            let mut cfg = BridgeConfig::new(bin, d.join("data"), d.join("logs"), None);
            cfg.skip_login_shell = true;
            let b = Bridge::new(cfg);

            // Eager warm fails once and caches the error.
            b.warm();
            let count_after_warm =
                wait_file_line_count(&count_file, 1, Duration::from_secs(2));
            assert_eq!(count_after_warm, 1);

            // First connection() consumes cached error without re-spawning.
            let err = b.connection().unwrap_err();
            assert!(err.contains("stopped during start-up"), "{err}");
            let count_after_first = std::fs::read_to_string(&count_file)
                .unwrap()
                .lines()
                .count();
            assert_eq!(
                count_after_first, 1,
                "first connection() must not double-run start()"
            );

            // Subsequent restart_connection() retries cleanly.
            let err2 = b.restart_connection().unwrap_err();
            assert!(err2.contains("stopped during start-up"), "{err2}");
            let count_after_restart = std::fs::read_to_string(&count_file)
                .unwrap()
                .lines()
                .count();
            assert_eq!(count_after_restart, 2);

            let _ = std::fs::remove_dir_all(d);
        }
    }
}
