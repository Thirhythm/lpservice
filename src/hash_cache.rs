use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::time::now_iso;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HashCacheEntry {
    pub size: i64,
    pub modified: String,
    pub sha256: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Serialize)]
struct CacheFile<'a> {
    version: u32,
    entries: &'a BTreeMap<String, HashCacheEntry>,
}

/// SHA256 cache persisted as JSON v1 so the NodeJS implementation can keep
/// reading and writing the same file.
#[derive(Debug, Clone)]
pub struct HashCache {
    file_path: PathBuf,
    entries: BTreeMap<String, HashCacheEntry>,
}

impl HashCache {
    pub fn new(file_path: impl Into<PathBuf>) -> Self {
        Self {
            file_path: file_path.into(),
            entries: BTreeMap::new(),
        }
    }

    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    /// Missing files are ignored; malformed files are reported and discarded,
    /// mirroring the NodeJS implementation.
    pub fn load(&mut self) -> io::Result<()> {
        let raw = match fs::read_to_string(&self.file_path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };

        match parse_cache(&raw) {
            Ok(entries) => self.entries = entries,
            Err(reason) => {
                tracing::warn!(
                    path = %self.file_path.display(),
                    reason = %reason,
                    "ignoring invalid hash cache"
                );
                self.entries.clear();
            }
        }
        Ok(())
    }

    pub fn get(&self, key: &str, size: i64, modified: &str) -> Option<&str> {
        let entry = self.entries.get(key)?;
        if entry.size != size || entry.modified != modified {
            return None;
        }
        Some(entry.sha256.as_str())
    }

    pub fn set(&mut self, key: &str, size: i64, modified: &str, sha256: &str) {
        self.entries.insert(
            key.to_string(),
            HashCacheEntry {
                size,
                modified: modified.to_string(),
                sha256: sha256.to_string(),
                updated_at: now_iso(),
            },
        );
    }

    pub fn prune(&mut self, prefix: &str, keep: &std::collections::HashSet<String>) {
        let directory = if prefix.ends_with('/') {
            prefix.to_string()
        } else {
            format!("{prefix}/")
        };
        self.entries
            .retain(|key, _| !key.starts_with(&directory) || keep.contains(key));
    }

    pub fn save(&self) -> io::Result<()> {
        if let Some(parent) = self.file_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let snapshot = serde_json::to_string(&CacheFile {
            version: 1,
            entries: &self.entries,
        })
        .map_err(io::Error::other)?;

        let temporary = format!("{}.{}.tmp", self.file_path.display(), std::process::id());
        fs::write(&temporary, snapshot)?;
        fs::rename(&temporary, &self.file_path)
    }
}

fn parse_cache(raw: &str) -> Result<BTreeMap<String, HashCacheEntry>, String> {
    let value: Value = serde_json::from_str(raw).map_err(|error| error.to_string())?;
    let version = value.get("version").and_then(Value::as_f64);
    let entries = value.get("entries").and_then(Value::as_object);
    if version != Some(1.0) {
        return Err("unsupported cache format".to_string());
    }
    let Some(entries) = entries else {
        return Err("unsupported cache format".to_string());
    };

    let mut parsed = BTreeMap::new();
    for (key, candidate) in entries {
        if let Some(entry) = parse_entry(candidate) {
            parsed.insert(key.clone(), entry);
        }
    }
    Ok(parsed)
}

fn parse_entry(value: &Value) -> Option<HashCacheEntry> {
    let size = value.get("size").and_then(Value::as_f64)? as i64;
    let modified = value.get("modified").and_then(Value::as_str)?.to_string();
    let sha256 = value.get("sha256").and_then(Value::as_str)?;
    if !is_sha256_hex(sha256) {
        return None;
    }
    let updated_at = value
        .get("updatedAt")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Some(HashCacheEntry {
        size,
        modified,
        sha256: sha256.to_string(),
        updated_at,
    })
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    const HELLO_SHA256: &str = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";

    #[test]
    fn invalidates_entries_when_size_or_modified_changes() {
        let directory = tempfile::tempdir().unwrap();
        let cache_path = directory.path().join("nested").join("hash-cache.json");
        let mut cache = HashCache::new(&cache_path);

        cache.set(
            "/SongPackages/Sympathy/a.zip",
            10,
            "2026-01-01T00:00:00Z",
            HELLO_SHA256,
        );
        assert_eq!(
            cache.get("/SongPackages/Sympathy/a.zip", 10, "2026-01-01T00:00:00Z"),
            Some(HELLO_SHA256)
        );
        assert_eq!(
            cache.get("/SongPackages/Sympathy/a.zip", 11, "2026-01-01T00:00:00Z"),
            None
        );
        assert_eq!(
            cache.get("/SongPackages/Sympathy/a.zip", 10, "2026-01-02T00:00:00Z"),
            None
        );

        cache.save().unwrap();
        let persisted: Value =
            serde_json::from_str(&fs::read_to_string(&cache_path).unwrap()).unwrap();
        assert_eq!(persisted["version"], 1);
        assert_eq!(
            persisted["entries"]["/SongPackages/Sympathy/a.zip"]["sha256"],
            HELLO_SHA256
        );
        assert!(persisted["entries"]["/SongPackages/Sympathy/a.zip"]["updatedAt"].is_string());

        let mut reloaded = HashCache::new(&cache_path);
        reloaded.load().unwrap();
        assert_eq!(
            reloaded.get("/SongPackages/Sympathy/a.zip", 10, "2026-01-01T00:00:00Z"),
            Some(HELLO_SHA256)
        );
    }

    #[test]
    fn prunes_files_that_disappeared_from_a_module() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = HashCache::new(directory.path().join("hash-cache.json"));
        cache.set("/SongPackages/Sympathy/a.zip", 1, "m1", HELLO_SHA256);
        cache.set("/SongPackages/Sympathy/b.zip", 2, "m2", HELLO_SHA256);
        cache.set("/SongPackages/Other/c.zip", 3, "m3", HELLO_SHA256);

        let keep = HashSet::from(["/SongPackages/Sympathy/a.zip".to_string()]);
        cache.prune("/SongPackages/Sympathy", &keep);

        assert_eq!(
            cache.get("/SongPackages/Sympathy/a.zip", 1, "m1"),
            Some(HELLO_SHA256)
        );
        assert_eq!(cache.get("/SongPackages/Sympathy/b.zip", 2, "m2"), None);
        assert_eq!(
            cache.get("/SongPackages/Other/c.zip", 3, "m3"),
            Some(HELLO_SHA256)
        );
    }

    #[test]
    fn ignores_corrupted_cache_files() {
        let directory = tempfile::tempdir().unwrap();
        let cache_path = directory.path().join("hash-cache.json");
        fs::write(&cache_path, "{not json").unwrap();

        let mut cache = HashCache::new(&cache_path);
        cache.load().unwrap();
        assert_eq!(cache.get("/a.zip", 1, "m"), None);

        fs::write(
            &cache_path,
            r#"{"version":2,"entries":{"/a.zip":{"size":1,"modified":"m","sha256":"b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"}}}"#,
        )
        .unwrap();
        cache.load().unwrap();
        assert_eq!(cache.get("/a.zip", 1, "m"), None);
    }

    #[test]
    fn skips_entries_with_invalid_hashes() {
        let directory = tempfile::tempdir().unwrap();
        let cache_path = directory.path().join("hash-cache.json");
        fs::write(
            &cache_path,
            r#"{"version":1,"entries":{
                "/good.zip":{"size":1,"modified":"m1","sha256":"B94D27B9934D3E08A52E52D7DA7DABFAC484EFE37A5380EE9088F7ACE2EFCDE9"},
                "/bad.zip":{"size":2,"modified":"m2","sha256":"not-a-hash"}
            }}"#,
        )
        .unwrap();

        let mut cache = HashCache::new(&cache_path);
        cache.load().unwrap();
        assert_eq!(
            cache.get("/good.zip", 1, "m1"),
            Some(HELLO_SHA256.to_uppercase().as_str())
        );
        assert_eq!(cache.get("/bad.zip", 2, "m2"), None);
    }

    #[test]
    fn missing_file_is_not_an_error() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = HashCache::new(directory.path().join("missing.json"));
        cache.load().unwrap();
    }
}
