#[cfg(target_os = "ios")]
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(not(target_os = "ios"))]
use std::marker::PhantomData;

#[cfg(any(target_os = "ios", test))]
use serde::{Deserialize, Serialize};
#[cfg(target_os = "ios")]
use tauri::{
    ipc::{Channel as IpcChannel, InvokeResponseBody},
    plugin::PluginHandle,
    AppHandle, Emitter,
};
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_octo_ios);

#[cfg(any(target_os = "ios", test))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareArgs<'a> {
    name: &'a str,
    content_base64: &'a str,
    mime_type: &'a str,
}

#[cfg(any(target_os = "ios", test))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BadgeArgs {
    count: i64,
}

#[cfg(any(target_os = "ios", test))]
#[derive(Debug, Deserialize)]
struct BgGraceResult {
    started: bool,
}

pub struct OctoIosNative<R: Runtime> {
    #[cfg(target_os = "ios")]
    app: AppHandle<R>,
    #[cfg(target_os = "ios")]
    handle: PluginHandle<R>,
    #[cfg(target_os = "ios")]
    discovery_listener_registered: AtomicBool,
    #[cfg(not(target_os = "ios"))]
    _marker: PhantomData<fn() -> R>,
}

pub trait OctoIosNativeExt<R: Runtime> {
    fn octo_ios_native(&self) -> &OctoIosNative<R>;
}

impl<R: Runtime, T: Manager<R>> OctoIosNativeExt<R> for T {
    fn octo_ios_native(&self) -> &OctoIosNative<R> {
        self.state::<OctoIosNative<R>>().inner()
    }
}

impl<R: Runtime> OctoIosNative<R> {
    pub async fn start_discovery(&self) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            if !self
                .discovery_listener_registered
                .swap(true, Ordering::SeqCst)
            {
                #[derive(Serialize)]
                struct RegisterListener {
                    event: &'static str,
                    handler: IpcChannel,
                }
                let app_for_channel = self.app.clone();
                let channel = IpcChannel::new(move |body| {
                    if let InvokeResponseBody::Json(raw) = body {
                        if let Ok(payload) = serde_json::from_str::<serde_json::Value>(&raw) {
                            let _ = app_for_channel.emit("octo-lan-hosts", payload);
                        }
                    }
                    Ok(())
                });
                if let Err(err) = self
                    .handle
                    .run_mobile_plugin_async::<()>(
                        "registerListener",
                        RegisterListener {
                            event: "octo-lan-hosts",
                            handler: channel,
                        },
                    )
                    .await
                {
                    self.discovery_listener_registered
                        .store(false, Ordering::SeqCst);
                    return Err(err.to_string());
                }
            }
            self.handle
                .run_mobile_plugin_async::<()>("startDiscovery", ())
                .await
                .map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "ios"))]
        {
            Ok(())
        }
    }

    pub async fn stop_discovery(&self) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("stopDiscovery", ())
                .await
                .map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "ios"))]
        {
            Ok(())
        }
    }

    pub async fn share_file(
        &self,
        name: &str,
        content_base64: &str,
        mime_type: &str,
    ) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>(
                    "shareFile",
                    ShareArgs {
                        name,
                        content_base64,
                        mime_type,
                    },
                )
                .await
                .map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = (name, content_base64, mime_type);
            Ok(())
        }
    }

    pub async fn set_badge_count(&self, count: i64) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("setBadgeCount", BadgeArgs { count })
                .await
                .map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = count;
            Ok(())
        }
    }

    pub async fn begin_background_grace(&self) -> Result<bool, String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<BgGraceResult>("beginBackgroundGrace", ())
                .await
                .map(|r| r.started)
                .map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "ios"))]
        {
            Ok(false)
        }
    }

    pub async fn end_background_grace(&self) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("endBackgroundGrace", ())
                .await
                .map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "ios"))]
        {
            Ok(())
        }
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R, ()>::new("octo-ios-native")
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            let native = OctoIosNative {
                app: app.clone(),
                handle: api.register_ios_plugin(init_plugin_octo_ios)?,
                discovery_listener_registered: AtomicBool::new(false),
            };
            #[cfg(not(target_os = "ios"))]
            let native: OctoIosNative<R> = {
                let _ = api;
                OctoIosNative {
                    _marker: PhantomData,
                }
            };
            app.manage(native);
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_args_serialize_camel_case_and_grace_deserializes() {
        let share = serde_json::to_value(ShareArgs {
            name: "note.txt",
            content_base64: "aGVsbG8=",
            mime_type: "text/plain",
        })
        .expect("serialize share args");
        assert_eq!(share["name"], "note.txt");
        assert_eq!(share["contentBase64"], "aGVsbG8=");
        assert_eq!(share["mimeType"], "text/plain");

        let badge = serde_json::to_value(BadgeArgs { count: 3 }).expect("serialize badge args");
        assert_eq!(badge["count"], 3);

        let grace: BgGraceResult =
            serde_json::from_str(r#"{"started":true}"#).expect("deserialize bg grace");
        assert!(grace.started);
    }
}
