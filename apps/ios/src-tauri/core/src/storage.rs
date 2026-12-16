use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{Map, Value};
use thiserror::Error;

pub const DEFAULT_CACHE_MAX_BYTES: usize = 50 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("invalid storage key: {0}")]
    InvalidName(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
}

pub struct AppStorage {
    dir: PathBuf,
    write_lock: Mutex<()>,
}

impl AppStorage {
    pub fn open(dir: impl AsRef<Path>) -> Result<Self, StorageError> {
        let dir = dir.as_ref().to_path_buf();
        fs::create_dir_all(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        }
        Ok(Self {
            dir,
            write_lock: Mutex::new(()),
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn path_for(&self, name: &str) -> Result<PathBuf, StorageError> {
        if name.is_empty()
            || name.contains('/')
            || name.contains('\\')
            || name.contains("..")
            || !name.ends_with(".json")
        {
            return Err(StorageError::InvalidName(name.to_string()));
        }
        Ok(self.dir.join(name))
    }

    pub fn read_json(&self, name: &str) -> Result<Option<String>, StorageError> {
        let path = self.path_for(name)?;
        match fs::read_to_string(&path) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(StorageError::Io(e)),
        }
    }

    pub fn write_json(&self, name: &str, content: &str) -> Result<(), StorageError> {
        let _guard = self.write_lock.lock().expect("storage mutex");
        let path = self.path_for(name)?;
        self.write_atomic_unlocked(&path, content.as_bytes())
    }

    /// Merges a preference patch object into `prefs.json` atomically (`null` deletes a key).
    pub fn patch_prefs(&self, patch: Map<String, Value>) -> Result<(), StorageError> {
        let _guard = self.write_lock.lock().expect("storage mutex");
        let path = self.path_for("prefs.json")?;
        let mut map = match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str::<Map<String, Value>>(&raw).unwrap_or_default(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Map::new(),
            Err(e) => return Err(StorageError::Io(e)),
        };
        for (k, v) in patch {
            if v.is_null() {
                map.remove(&k);
            } else {
                map.insert(k, v);
            }
        }
        let encoded = serde_json::to_string_pretty(&map)?;
        self.write_atomic_unlocked(&path, encoded.as_bytes())
    }

    fn write_atomic_unlocked(&self, target: &Path, bytes: &[u8]) -> Result<(), StorageError> {
        let tmp_name = format!(
            ".{}.tmp.{}",
            target
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("data"),
            std::process::id()
        );
        let tmp = self.dir.join(tmp_name);
        {
            let mut file = fs::File::create(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, target)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntry {
    pub payload: Vec<u8>,
    pub cached_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub entry_count: usize,
    pub total_bytes: u64,
    pub max_bytes: u64,
}

pub struct CacheDb {
    conn: Mutex<Connection>,
    max_bytes: usize,
}

impl CacheDb {
    pub fn open(path: impl AsRef<Path>, max_bytes: usize) -> Result<Self, StorageError> {
        if let Some(parent) = path.as_ref().parent() {
            fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             CREATE TABLE IF NOT EXISTS snapshots (
               host_id TEXT NOT NULL,
               cache_key TEXT NOT NULL,
               payload BLOB NOT NULL,
               size_bytes INTEGER NOT NULL,
               cached_at TEXT NOT NULL,
               last_accessed_ms INTEGER NOT NULL,
               PRIMARY KEY (host_id, cache_key)
             );
             CREATE INDEX IF NOT EXISTS idx_snapshots_lru ON snapshots(last_accessed_ms ASC);",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
            max_bytes,
        })
    }

    pub fn put(
        &self,
        host_id: &str,
        cache_key: &str,
        payload: &[u8],
        cached_at: &str,
    ) -> Result<(), StorageError> {
        let size = payload.len();
        if size > self.max_bytes {
            return Ok(());
        }
        let now_ms = unix_millis();
        let mut conn = self.conn.lock().expect("cache mutex");
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO snapshots (host_id, cache_key, payload, size_bytes, cached_at, last_accessed_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(host_id, cache_key) DO UPDATE SET
               payload = excluded.payload,
               size_bytes = excluded.size_bytes,
               cached_at = excluded.cached_at,
               last_accessed_ms = excluded.last_accessed_ms",
            params![host_id, cache_key, payload, size as i64, cached_at, now_ms],
        )?;

        let total: i64 = tx.query_row(
            "SELECT COALESCE(SUM(size_bytes), 0) FROM snapshots",
            [],
            |r| r.get(0),
        )?;
        if total > self.max_bytes as i64 {
            let mut excess = total - self.max_bytes as i64;
            let mut stmt = tx.prepare(
                "SELECT host_id, cache_key, size_bytes FROM snapshots
                 WHERE NOT (host_id = ?1 AND cache_key = ?2)
                 ORDER BY last_accessed_ms ASC, rowid ASC",
            )?;
            let victims: Vec<(String, String, i64)> = stmt
                .query_map(params![host_id, cache_key], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            drop(stmt);

            for (v_host, v_key, v_size) in victims {
                if excess <= 0 {
                    break;
                }
                tx.execute(
                    "DELETE FROM snapshots WHERE host_id = ?1 AND cache_key = ?2",
                    params![v_host, v_key],
                )?;
                excess -= v_size;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get(&self, host_id: &str, cache_key: &str) -> Result<Option<CacheEntry>, StorageError> {
        let now_ms = unix_millis();
        let conn = self.conn.lock().expect("cache mutex");
        let row: Option<(Vec<u8>, String)> = conn
            .query_row(
                "SELECT payload, cached_at FROM snapshots WHERE host_id = ?1 AND cache_key = ?2",
                params![host_id, cache_key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((payload, cached_at)) = row {
            let _ = conn.execute(
                "UPDATE snapshots SET last_accessed_ms = ?3 WHERE host_id = ?1 AND cache_key = ?2",
                params![host_id, cache_key, now_ms],
            );
            return Ok(Some(CacheEntry { payload, cached_at }));
        }
        Ok(None)
    }

    pub fn list_keys(&self, host_id: &str) -> Result<Vec<String>, StorageError> {
        let conn = self.conn.lock().expect("cache mutex");
        let mut stmt = conn
            .prepare("SELECT cache_key FROM snapshots WHERE host_id = ?1 ORDER BY cache_key ASC")?;
        let keys = stmt
            .query_map(params![host_id], |r| r.get(0))?
            .collect::<Result<Vec<String>, _>>()?;
        Ok(keys)
    }

    pub fn purge_host(&self, host_id: &str) -> Result<usize, StorageError> {
        let conn = self.conn.lock().expect("cache mutex");
        let removed = conn.execute("DELETE FROM snapshots WHERE host_id = ?1", params![host_id])?;
        Ok(removed)
    }

    pub fn stats(&self) -> Result<CacheStats, StorageError> {
        let conn = self.conn.lock().expect("cache mutex");
        let (count, total): (i64, i64) = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM snapshots",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok(CacheStats {
            entry_count: count.max(0) as usize,
            total_bytes: total.max(0) as u64,
            max_bytes: self.max_bytes as u64,
        })
    }
}

fn unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn app_storage_atomic_json_and_pref_patch() {
        let tmp = tempdir().expect("tempdir");
        let store = AppStorage::open(tmp.path()).expect("open");
        assert_eq!(store.read_json("hosts.json").expect("read missing"), None);

        store
            .write_json("hosts.json", r#"{"hosts":[]}"#)
            .expect("write");
        assert_eq!(
            store.read_json("hosts.json").expect("read").as_deref(),
            Some(r#"{"hosts":[]}"#)
        );
        assert!(store.read_json("../escape.json").is_err());

        let mut patch = Map::new();
        patch.insert("octo.theme".to_string(), Value::String("dark".to_string()));
        patch.insert(
            "octo.motion".to_string(),
            Value::String("reduced".to_string()),
        );
        store.patch_prefs(patch).expect("patch 1");

        let mut patch2 = Map::new();
        patch2.insert("octo.motion".to_string(), Value::Null);
        patch2.insert(
            "octo.startup".to_string(),
            Value::String("home".to_string()),
        );
        store.patch_prefs(patch2).expect("patch 2");

        let raw = store
            .read_json("prefs.json")
            .expect("read prefs")
            .expect("prefs exists");
        let parsed: Map<String, Value> = serde_json::from_str(&raw).expect("parse prefs");
        assert_eq!(
            parsed.get("octo.theme"),
            Some(&Value::String("dark".to_string()))
        );
        assert_eq!(
            parsed.get("octo.startup"),
            Some(&Value::String("home".to_string()))
        );
        assert!(!parsed.contains_key("octo.motion"));
    }

    #[test]
    fn cache_db_round_trip_purge_and_lru_eviction() {
        let tmp = tempdir().expect("tempdir");
        let db = CacheDb::open(tmp.path().join("cache.sqlite"), 10).expect("open");

        db.put("h1", "k1", b"aaaa", "2026-12-16T00:00:00Z")
            .expect("put 1");
        std::thread::sleep(std::time::Duration::from_millis(2));
        db.put("h1", "k2", b"bbbb", "2026-12-16T00:00:01Z")
            .expect("put 2");
        assert_eq!(db.list_keys("h1").expect("keys"), vec!["k1", "k2"]);

        // Access k1 so k2 becomes the oldest LRU entry.
        std::thread::sleep(std::time::Duration::from_millis(2));
        assert_eq!(
            db.get("h1", "k1").expect("get k1").expect("some").payload,
            b"aaaa"
        );

        std::thread::sleep(std::time::Duration::from_millis(2));
        db.put("h2", "k3", b"cccc", "2026-12-16T00:00:02Z")
            .expect("put 3");

        // Total would be 12 > 10: oldest entry k2 should be evicted while k1 and k3 remain (8 bytes).
        assert!(db.get("h1", "k2").expect("get k2").is_none());
        assert!(db.get("h1", "k1").expect("k1 present").is_some());
        assert!(db.get("h2", "k3").expect("k3 present").is_some());

        let stats = db.stats().expect("stats");
        assert_eq!(stats.entry_count, 2);
        assert_eq!(stats.total_bytes, 8);
        assert_eq!(stats.max_bytes, 10);

        assert_eq!(db.purge_host("h1").expect("purge"), 1);
        assert_eq!(db.stats().expect("stats after").entry_count, 1);
    }
}
