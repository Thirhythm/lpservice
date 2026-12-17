use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::{OnceCell, Semaphore};

use crate::blocking;
use crate::hash_cache::HashCache;
use crate::openlist::OpenListFile;
use crate::paths::resolve_local_path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HashComputationError {
    pub message: String,
}

impl HashComputationError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for HashComputationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for HashComputationError {}

#[derive(Debug, Clone)]
pub struct HashInput {
    pub path: String,
    pub file: OpenListFile,
}

pub struct Sha256Service {
    local_root: PathBuf,
    base_path: String,
    concurrency: usize,
    cache: Mutex<HashCache>,
    inflight: Mutex<HashMap<String, Arc<OnceCell<String>>>>,
}

impl Sha256Service {
    pub fn new(
        cache: HashCache,
        local_root: PathBuf,
        base_path: impl Into<String>,
        concurrency: u64,
    ) -> Self {
        Self {
            local_root,
            base_path: base_path.into(),
            concurrency: usize::try_from(concurrency).unwrap_or(usize::MAX).max(1),
            cache: Mutex::new(cache),
            inflight: Mutex::new(HashMap::new()),
        }
    }

    pub fn load_cache(&self) -> std::io::Result<()> {
        self.cache.lock().expect("hash cache poisoned").load()
    }

    pub fn save_cache(&self) -> std::io::Result<()> {
        self.cache.lock().expect("hash cache poisoned").save()
    }

    pub async fn get_hashes(
        self: &Arc<Self>,
        inputs: Vec<HashInput>,
    ) -> Result<HashMap<String, String>, HashComputationError> {
        if inputs.is_empty() {
            return Ok(HashMap::new());
        }

        let semaphore = Arc::new(Semaphore::new(self.concurrency));
        let mut handles = Vec::with_capacity(inputs.len());
        for input in inputs {
            let permit = Arc::clone(&semaphore)
                .acquire_owned()
                .await
                .expect("hash semaphore closed");
            let service = Arc::clone(self);
            handles.push(tokio::spawn(async move {
                let _permit = permit;
                let path = input.path.clone();
                service.get_hash(&input).await.map(|hash| (path, hash))
            }));
        }

        let mut results = HashMap::with_capacity(handles.len());
        for handle in handles {
            let (path, hash) = handle.await.expect("hash task panicked")?;
            results.insert(path, hash);
        }
        Ok(results)
    }

    pub async fn finalize(
        self: &Arc<Self>,
        module_path: &str,
        keys: Vec<String>,
    ) -> std::io::Result<()> {
        let service = Arc::clone(self);
        let module_path = module_path.to_string();
        blocking::run(move || {
            let keep = keys.into_iter().collect();
            let mut cache = service.cache.lock().expect("hash cache poisoned");
            cache.prune(&module_path, &keep);
            cache.save()
        })
        .await
    }

    async fn get_hash(self: &Arc<Self>, input: &HashInput) -> Result<String, HashComputationError> {
        let modified = input.file.modified.clone().unwrap_or_default();
        {
            let cache = self.cache.lock().expect("hash cache poisoned");
            if let Some(cached) = cache.get(&input.path, input.file.size, &modified) {
                return Ok(cached.to_string());
            }
        }

        let dedupe_key = format!("{}|{}|{}", input.path, input.file.size, modified);
        let cell = {
            let mut inflight = self.inflight.lock().expect("hash cache poisoned");
            Arc::clone(
                inflight
                    .entry(dedupe_key.clone())
                    .or_insert_with(|| Arc::new(OnceCell::new())),
            )
        };

        let result = cell
            .get_or_try_init(|| async {
                if let Some(from_openlist) = extract_sha256(&input.file) {
                    self.store(&input.path, input.file.size, &modified, &from_openlist);
                    return Ok(from_openlist);
                }

                let local_path = resolve_local_path(&self.local_root, &self.base_path, &input.path)
                    .map_err(|_| {
                        HashComputationError::new(format!(
                            "failed to compute SHA256 for {}",
                            input.file.name
                        ))
                    })?;
                let name = input.file.name.clone();
                let computed = blocking::run(move || sha256_local_file(&local_path))
                    .await
                    .map_err(|_| {
                        HashComputationError::new(format!("failed to compute SHA256 for {name}"))
                    })?;

                let expected = input.file.size.max(0) as u64;
                if computed.size != expected {
                    return Err(HashComputationError::new(format!(
                        "file changed while hashing {} (expected {} bytes, read {})",
                        input.file.name, input.file.size, computed.size
                    )));
                }

                self.store(&input.path, input.file.size, &modified, &computed.sha256);
                Ok(computed.sha256)
            })
            .await
            .cloned();

        self.inflight
            .lock()
            .expect("hash cache poisoned")
            .remove(&dedupe_key);
        result
    }

    fn store(&self, key: &str, size: i64, modified: &str, sha256: &str) {
        let mut cache = self.cache.lock().expect("hash cache poisoned");
        cache.set(key, size, modified, sha256);
    }
}

/// Reads a SHA256 digest supplied by OpenList itself before falling back to a
/// local computation.
pub fn extract_sha256(file: &OpenListFile) -> Option<String> {
    if let Some(direct) = file.hash_info.as_ref().and_then(find_sha256) {
        return Some(direct);
    }

    let raw = match file.hashinfo.as_ref()? {
        Value::String(raw) => raw,
        _ => return None,
    };
    if raw.trim().is_empty() || raw == "null" {
        return None;
    }
    let parsed: Value = serde_json::from_str(raw).ok()?;
    find_sha256(&parsed)
}

fn find_sha256(value: &Value) -> Option<String> {
    let object = value.as_object()?;
    for (key, candidate) in object {
        if key.to_lowercase() != "sha256" {
            continue;
        }
        if let Some(candidate) = candidate.as_str() {
            if is_sha256_hex(candidate) {
                return Some(candidate.to_lowercase());
            }
        }
    }
    None
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalFileHash {
    pub sha256: String,
    pub size: u64,
}

pub fn sha256_local_file(path: &std::path::Path) -> std::io::Result<LocalFileHash> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut size = 0u64;
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        size += read as u64;
    }
    Ok(LocalFileHash {
        sha256: hex::encode(hasher.finalize()),
        size,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HELLO_SHA256: &str = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";

    fn file(name: &str, size: i64) -> OpenListFile {
        OpenListFile {
            name: name.to_string(),
            size,
            is_dir: false,
            modified: Some("2026-01-01T00:00:00Z".to_string()),
            ..OpenListFile::default()
        }
    }

    #[test]
    fn hashes_local_file_content() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("hello.txt");
        std::fs::write(&path, "hello world").unwrap();

        let computed = sha256_local_file(&path).unwrap();
        assert_eq!(computed.sha256, HELLO_SHA256);
        assert_eq!(computed.size, 11);
    }

    #[test]
    fn extracts_sha256_from_hash_info_and_hashinfo() {
        let mut with_info = file("a.zip", 1);
        with_info.hash_info = Some(json!({ "sha256": HELLO_SHA256.to_uppercase() }));
        assert_eq!(extract_sha256(&with_info).as_deref(), Some(HELLO_SHA256));

        let mut with_raw = file("a.zip", 1);
        with_raw.hashinfo = Some(json!(json!({ "sha256": HELLO_SHA256 }).to_string()));
        assert_eq!(extract_sha256(&with_raw).as_deref(), Some(HELLO_SHA256));

        let mut null_raw = file("a.zip", 1);
        null_raw.hash_info = Some(Value::Null);
        null_raw.hashinfo = Some(json!("null"));
        assert_eq!(extract_sha256(&null_raw), None);

        let mut invalid = file("a.zip", 1);
        invalid.hash_info = Some(json!({ "sha256": "not-a-hash" }));
        assert_eq!(extract_sha256(&invalid), None);
    }

    #[tokio::test]
    async fn prefers_openlist_hashes_and_reuses_the_cache() {
        let directory = tempfile::tempdir().unwrap();
        let cache_path = directory.path().join("hash-cache.json");
        let mut cache = HashCache::new(&cache_path);
        cache.load().unwrap();
        let service = Arc::new(Sha256Service::new(
            cache,
            directory.path().to_path_buf(),
            "/",
            2,
        ));

        let mut detected = file("a.zip", 11);
        detected.hash_info = Some(json!({ "sha256": HELLO_SHA256 }));
        let hashes = service
            .get_hashes(vec![HashInput {
                path: "/SongPackages/Sympathy/a.zip".to_string(),
                file: detected,
            }])
            .await
            .unwrap();
        assert_eq!(
            hashes
                .get("/SongPackages/Sympathy/a.zip")
                .map(String::as_str),
            Some(HELLO_SHA256)
        );

        service
            .finalize(
                "/SongPackages/Sympathy",
                vec!["/SongPackages/Sympathy/a.zip".to_string()],
            )
            .await
            .unwrap();
        let mut reloaded = HashCache::new(&cache_path);
        reloaded.load().unwrap();
        assert_eq!(
            reloaded.get("/SongPackages/Sympathy/a.zip", 11, "2026-01-01T00:00:00Z"),
            Some(HELLO_SHA256)
        );
    }

    #[tokio::test]
    async fn computes_local_files_and_reports_size_changes() {
        let directory = tempfile::tempdir().unwrap();
        let module_directory = directory.path().join("SongPackages").join("Sympathy");
        std::fs::create_dir_all(&module_directory).unwrap();
        std::fs::write(module_directory.join("a.zip"), "hello world").unwrap();

        let mut cache = HashCache::new(directory.path().join("hash-cache.json"));
        cache.load().unwrap();
        let service = Arc::new(Sha256Service::new(
            cache,
            directory.path().to_path_buf(),
            "/",
            2,
        ));

        let hashes = service
            .get_hashes(vec![HashInput {
                path: "/SongPackages/Sympathy/a.zip".to_string(),
                file: file("a.zip", 11),
            }])
            .await
            .unwrap();
        assert_eq!(
            hashes
                .get("/SongPackages/Sympathy/a.zip")
                .map(String::as_str),
            Some(HELLO_SHA256)
        );

        let error = service
            .get_hashes(vec![HashInput {
                path: "/SongPackages/Sympathy/a.zip".to_string(),
                file: {
                    let mut mismatched = file("a.zip", 12);
                    mismatched.modified = Some("2026-02-01T00:00:00Z".to_string());
                    mismatched
                },
            }])
            .await
            .unwrap_err();
        assert_eq!(
            error.message,
            "file changed while hashing a.zip (expected 12 bytes, read 11)"
        );

        let missing = service
            .get_hashes(vec![HashInput {
                path: "/SongPackages/Sympathy/missing.zip".to_string(),
                file: file("missing.zip", 11),
            }])
            .await
            .unwrap_err();
        assert_eq!(missing.message, "failed to compute SHA256 for missing.zip");
    }
}
