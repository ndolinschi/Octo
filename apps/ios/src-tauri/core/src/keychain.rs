#[cfg(not(any(target_os = "ios", target_os = "macos")))]
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use thiserror::Error;

#[cfg(any(target_os = "ios", target_os = "macos"))]
const KEYCHAIN_SERVICE: &str = "com.ndolinschi.octo.ios";

#[derive(Debug, Error)]
pub enum KeychainError {
    #[error("keychain error: {0}")]
    Backend(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

pub struct TokenStore {
    #[allow(dead_code)]
    fallback_file: PathBuf,
    #[allow(dead_code)]
    lock: Mutex<()>,
}

impl TokenStore {
    pub fn new(app_data_dir: impl AsRef<Path>) -> Result<Self, KeychainError> {
        let dir = app_data_dir.as_ref();
        fs::create_dir_all(dir)?;
        Ok(Self {
            fallback_file: dir.join("tokens.json"),
            lock: Mutex::new(()),
        })
    }

    pub fn set_token(&self, host_id: &str, token: &str) -> Result<(), KeychainError> {
        #[cfg(any(target_os = "ios", target_os = "macos"))]
        {
            security_framework::passwords::set_generic_password(
                KEYCHAIN_SERVICE,
                host_id,
                token.as_bytes(),
            )
            .map_err(|e| KeychainError::Backend(e.to_string()))
        }
        #[cfg(not(any(target_os = "ios", target_os = "macos")))]
        {
            let _guard = self.lock.lock().expect("token mutex");
            let mut map = self.read_fallback_map()?;
            map.insert(host_id.to_string(), token.to_string());
            self.write_fallback_map(&map)
        }
    }

    pub fn get_token(&self, host_id: &str) -> Result<Option<String>, KeychainError> {
        #[cfg(any(target_os = "ios", target_os = "macos"))]
        {
            const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
            match security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, host_id) {
                Ok(bytes) => String::from_utf8(bytes)
                    .map(Some)
                    .map_err(|e| KeychainError::Backend(e.to_string())),
                Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
                Err(e) => Err(KeychainError::Backend(e.to_string())),
            }
        }
        #[cfg(not(any(target_os = "ios", target_os = "macos")))]
        {
            let _guard = self.lock.lock().expect("token mutex");
            let map = self.read_fallback_map()?;
            Ok(map.get(host_id).cloned())
        }
    }

    pub fn delete_token(&self, host_id: &str) -> Result<(), KeychainError> {
        #[cfg(any(target_os = "ios", target_os = "macos"))]
        {
            const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
            match security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, host_id)
            {
                Ok(()) => Ok(()),
                Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
                Err(e) => Err(KeychainError::Backend(e.to_string())),
            }
        }
        #[cfg(not(any(target_os = "ios", target_os = "macos")))]
        {
            let _guard = self.lock.lock().expect("token mutex");
            let mut map = self.read_fallback_map()?;
            map.remove(host_id);
            self.write_fallback_map(&map)
        }
    }

    #[cfg(not(any(target_os = "ios", target_os = "macos")))]
    fn read_fallback_map(&self) -> Result<HashMap<String, String>, KeychainError> {
        match fs::read_to_string(&self.fallback_file) {
            Ok(raw) => Ok(serde_json::from_str(&raw).unwrap_or_default()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(e) => Err(KeychainError::Io(e)),
        }
    }

    #[cfg(not(any(target_os = "ios", target_os = "macos")))]
    fn write_fallback_map(&self, map: &HashMap<String, String>) -> Result<(), KeychainError> {
        use std::io::Write;
        let tmp = self.fallback_file.with_extension("json.tmp");
        let encoded = serde_json::to_string(map)?;
        {
            let mut f = fs::File::create(&tmp)?;
            f.write_all(encoded.as_bytes())?;
            f.sync_all()?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &self.fallback_file)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn token_store_crud() {
        let tmp = tempdir().expect("tempdir");
        let store = TokenStore::new(tmp.path()).expect("open");
        assert_eq!(store.get_token("host_1").expect("get missing"), None);

        store.set_token("host_1", "octo_dev_secret").expect("set");
        assert_eq!(
            store.get_token("host_1").expect("get").as_deref(),
            Some("octo_dev_secret")
        );

        store.delete_token("host_1").expect("del");
        assert_eq!(store.get_token("host_1").expect("get after del"), None);
    }
}
