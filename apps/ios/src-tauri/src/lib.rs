use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use octo_ios_core::http_proxy::{
    HttpProxy, OriginAllowList, ProxyRequest, ProxyResponse, SseSinkEvent,
};
use octo_ios_core::keychain::TokenStore;
use octo_ios_core::storage::{AppStorage, CacheDb, CacheStats, DEFAULT_CACHE_MAX_BYTES};
use octo_ios_native::OctoIosNativeExt;
use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager, RunEvent};

struct AppState {
    proxy: Arc<HttpProxy>,
    storage: Arc<AppStorage>,
    cache: Arc<CacheDb>,
    tokens: Arc<TokenStore>,
    pending_deep_link: Mutex<Option<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SseOpenPayload {
    id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheEntryDto {
    payload_base64: String,
    cached_at: String,
}

#[tauri::command]
async fn octo_take_pending_deep_link(
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    Ok(state
        .pending_deep_link
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take())
}

#[tauri::command]
async fn octo_allow_origin(
    state: tauri::State<'_, AppState>,
    origin: String,
) -> Result<String, String> {
    state
        .proxy
        .origins()
        .allow_origin(&origin)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_remove_origin(
    state: tauri::State<'_, AppState>,
    origin: String,
) -> Result<(), String> {
    state
        .proxy
        .origins()
        .remove_origin(&origin)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_http_request(
    state: tauri::State<'_, AppState>,
    request: ProxyRequest,
) -> Result<ProxyResponse, String> {
    state
        .proxy
        .request(request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_sse_open(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    id: String,
    url: String,
    headers: HashMap<String, String>,
) -> Result<(), String> {
    state
        .proxy
        .open_sse(id, url, headers, move |ev| match ev {
            SseSinkEvent::Open(stream_id) => {
                let _ = app.emit("octo-sse-open", SseOpenPayload { id: stream_id });
            }
            SseSinkEvent::Event(frame) => {
                let _ = app.emit("octo-sse-event", frame);
            }
            SseSinkEvent::Error(err) => {
                let _ = app.emit("octo-sse-error", err);
            }
            SseSinkEvent::Close(closed) => {
                let _ = app.emit("octo-sse-close", closed);
            }
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_sse_close(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    state.proxy.close_sse(&id).await;
    Ok(())
}

#[tauri::command]
async fn octo_storage_read_json(
    state: tauri::State<'_, AppState>,
    name: String,
) -> Result<Option<String>, String> {
    state.storage.read_json(&name).map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_storage_write_json(
    state: tauri::State<'_, AppState>,
    name: String,
    content: String,
) -> Result<(), String> {
    state
        .storage
        .write_json(&name, &content)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_prefs_patch(
    state: tauri::State<'_, AppState>,
    patch: Map<String, Value>,
) -> Result<(), String> {
    state.storage.patch_prefs(patch).map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_cache_put(
    state: tauri::State<'_, AppState>,
    host_id: String,
    cache_key: String,
    payload_base64: String,
    cached_at: String,
) -> Result<(), String> {
    let payload = BASE64.decode(&payload_base64).map_err(|e| e.to_string())?;
    state
        .cache
        .put(&host_id, &cache_key, &payload, &cached_at)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_cache_get(
    state: tauri::State<'_, AppState>,
    host_id: String,
    cache_key: String,
) -> Result<Option<CacheEntryDto>, String> {
    state
        .cache
        .get(&host_id, &cache_key)
        .map(|opt| {
            opt.map(|entry| CacheEntryDto {
                payload_base64: BASE64.encode(&entry.payload),
                cached_at: entry.cached_at,
            })
        })
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_cache_purge_host(
    state: tauri::State<'_, AppState>,
    host_id: String,
) -> Result<usize, String> {
    state.cache.purge_host(&host_id).map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_cache_stats(state: tauri::State<'_, AppState>) -> Result<CacheStats, String> {
    state.cache.stats().map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_token_set(
    state: tauri::State<'_, AppState>,
    host_id: String,
    token: String,
) -> Result<(), String> {
    state
        .tokens
        .set_token(&host_id, &token)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_token_get(
    state: tauri::State<'_, AppState>,
    host_id: String,
) -> Result<Option<String>, String> {
    state.tokens.get_token(&host_id).map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_token_delete(
    state: tauri::State<'_, AppState>,
    host_id: String,
) -> Result<(), String> {
    state
        .tokens
        .delete_token(&host_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn octo_start_discovery(app: AppHandle) -> Result<(), String> {
    app.octo_ios_native().start_discovery().await
}

#[tauri::command]
async fn octo_stop_discovery(app: AppHandle) -> Result<(), String> {
    app.octo_ios_native().stop_discovery().await
}

#[tauri::command]
async fn octo_share_file(
    app: AppHandle,
    name: String,
    content_base64: String,
    mime_type: String,
) -> Result<(), String> {
    app.octo_ios_native()
        .share_file(&name, &content_base64, &mime_type)
        .await
}

#[tauri::command]
async fn octo_set_badge_count(app: AppHandle, count: i64) -> Result<(), String> {
    app.octo_ios_native().set_badge_count(count).await
}

#[tauri::command]
async fn octo_begin_background_grace(app: AppHandle) -> Result<bool, String> {
    app.octo_ios_native().begin_background_grace().await
}

#[tauri::command]
async fn octo_end_background_grace(app: AppHandle) -> Result<(), String> {
    app.octo_ios_native().end_background_grace().await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(octo_ios_native::init());

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        builder = builder
            .plugin(tauri_plugin_barcode_scanner::init())
            .plugin(tauri_plugin_haptics::init());
    }

    let app = builder
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let storage = Arc::new(AppStorage::open(&data_dir)?);
            let cache = Arc::new(CacheDb::open(
                data_dir.join("cache.sqlite"),
                DEFAULT_CACHE_MAX_BYTES,
            )?);
            let tokens = Arc::new(TokenStore::new(&data_dir)?);
            let proxy = Arc::new(HttpProxy::new(OriginAllowList::default())?);
            app.manage(AppState {
                proxy,
                storage,
                cache,
                tokens,
                pending_deep_link: Mutex::new(None),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            octo_take_pending_deep_link,
            octo_allow_origin,
            octo_remove_origin,
            octo_http_request,
            octo_sse_open,
            octo_sse_close,
            octo_storage_read_json,
            octo_storage_write_json,
            octo_prefs_patch,
            octo_cache_put,
            octo_cache_get,
            octo_cache_purge_host,
            octo_cache_stats,
            octo_token_set,
            octo_token_get,
            octo_token_delete,
            octo_start_discovery,
            octo_stop_discovery,
            octo_share_file,
            octo_set_badge_count,
            octo_begin_background_grace,
            octo_end_background_grace,
        ])
        .build(tauri::generate_context!())
        .expect("error while building octo-ios tauri application");

    app.run(|app_handle, event| match event {
        RunEvent::Resumed => {
            let _ = app_handle.emit("octo-app-lifecycle", "resumed");
        }
        #[cfg(target_os = "ios")]
        RunEvent::WindowEvent {
            event: tauri::WindowEvent::Focused(false),
            ..
        } => {
            let _ = app_handle.emit("octo-app-lifecycle", "suspended");
        }
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
        RunEvent::Opened { urls } => {
            if let Some(url) = urls
                .iter()
                .find(|u| u.scheme() == "octo")
                .or_else(|| urls.first())
            {
                let raw = url.to_string();
                if let Some(state) = app_handle.try_state::<AppState>() {
                    if let Ok(mut guard) = state.pending_deep_link.lock() {
                        *guard = Some(raw.clone());
                    }
                }
                let _ = app_handle.emit("octo-deep-link", raw);
            }
        }
        _ => {}
    });
}
