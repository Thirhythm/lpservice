use std::time::{Duration, Instant};

use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex;
use url::form_urlencoded;

use crate::config::OpenListConfig;

const TASK_POLL_INTERVAL_MS: u64 = 500;
const TASK_STATE_SUCCEEDED: i64 = 2;
const TASK_STATE_CANCELED: i64 = 4;
const TASK_STATE_FAILED: i64 = 7;
const LIST_PAGE_SIZE: usize = 100;
const LIST_MAX_PAGES: usize = 1000;

const SITE_URL_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OpenListFile {
    pub name: String,
    #[serde(default)]
    pub size: i64,
    #[serde(default)]
    pub is_dir: bool,
    #[serde(default)]
    pub modified: Option<String>,
    #[serde(default)]
    pub created: Option<String>,
    #[serde(default)]
    pub sign: Option<String>,
    #[serde(default, rename = "type")]
    pub entry_type: Option<i64>,
    #[serde(default)]
    pub hash_info: Option<Value>,
    #[serde(default)]
    pub hashinfo: Option<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OpenListSearchEntry {
    #[serde(default)]
    pub parent: Option<String>,
    pub name: String,
    #[serde(default)]
    pub is_dir: bool,
    #[serde(default)]
    pub size: Option<i64>,
    #[serde(default, rename = "type")]
    pub entry_type: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OpenListDirectoryEntry {
    pub name: String,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub modified: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct OpenListSearchResult {
    pub content: Vec<OpenListSearchEntry>,
    pub total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenListError {
    pub message: String,
    pub status: u16,
    pub upstream_code: Option<i64>,
}

impl OpenListError {
    fn new(message: impl Into<String>, status: u16) -> Self {
        Self {
            message: message.into(),
            status,
            upstream_code: None,
        }
    }

    fn rejected(path: &str, message: &str, status: u16, upstream_code: Option<i64>) -> Self {
        Self {
            message: format!("OpenList rejected {path}: {message}"),
            status,
            upstream_code,
        }
    }
}

impl std::fmt::Display for OpenListError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for OpenListError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenListTaskType {
    Copy,
    Move,
    Upload,
}

impl OpenListTaskType {
    fn as_str(self) -> &'static str {
        match self {
            OpenListTaskType::Copy => "copy",
            OpenListTaskType::Move => "move",
            OpenListTaskType::Upload => "upload",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenListTaskInfo {
    pub id: String,
    #[serde(default)]
    pub state: i64,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct OpenListDirectoryListing {
    pub content: Vec<OpenListFile>,
    pub total: usize,
    pub write: bool,
    pub provider: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct OpenListTransferOptions {
    pub overwrite: bool,
    pub skip_existing: bool,
    pub merge: bool,
    pub task_timeout_ms: u64,
}

#[derive(Debug, Clone, Copy)]
pub struct OpenListUploadOptions<'a> {
    pub length: u64,
    pub overwrite: bool,
    pub sha256: Option<&'a str>,
    pub task_timeout_ms: u64,
}

const DEFAULT_TASK_TIMEOUT_MS: u64 = 600_000;

pub struct OpenListClient {
    http: reqwest::Client,
    options: OpenListConfig,
    token: Mutex<Option<String>>,
    login_lock: Mutex<()>,
    site_url: Mutex<Option<(String, Instant)>>,
}

impl OpenListClient {
    pub fn new(options: OpenListConfig) -> Self {
        let http = reqwest::Client::builder()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let token = options.token.clone();
        Self {
            http,
            options,
            token: Mutex::new(token),
            login_lock: Mutex::new(()),
            site_url: Mutex::new(None),
        }
    }

    pub async fn list_files(
        &self,
        openlist_path: &str,
    ) -> Result<Vec<OpenListFile>, OpenListError> {
        let mut files = Vec::new();
        for page in 1..=LIST_MAX_PAGES {
            let listing = self
                .list_directory(openlist_path, page as u64, LIST_PAGE_SIZE)
                .await?;
            let received = listing.content.len();
            files.extend(listing.content);
            if received < LIST_PAGE_SIZE || files.len() >= listing.total {
                break;
            }
        }
        Ok(files)
    }

    pub async fn list_directory(
        &self,
        openlist_path: &str,
        page: u64,
        per_page: usize,
    ) -> Result<OpenListDirectoryListing, OpenListError> {
        self.list_directory_with(openlist_path, page, per_page, false)
            .await
    }

    pub async fn list_directory_with(
        &self,
        openlist_path: &str,
        page: u64,
        per_page: usize,
        refresh: bool,
    ) -> Result<OpenListDirectoryListing, OpenListError> {
        let data = self
            .request(
                "/api/fs/list",
                Some(json!({
                    "path": openlist_path,
                    "password": "",
                    "page": page,
                    "per_page": per_page,
                    "refresh": refresh,
                })),
            )
            .await?;

        let content = data
            .get("content")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| serde_json::from_value(item.clone()).ok())
                    .collect::<Vec<OpenListFile>>()
            })
            .unwrap_or_default();
        let total = data
            .get("total")
            .and_then(Value::as_u64)
            .map(|total| total as usize)
            .unwrap_or(content.len());
        let write = data.get("write").and_then(Value::as_bool).unwrap_or(false);
        let provider = data
            .get("provider")
            .and_then(Value::as_str)
            .map(str::to_string);

        Ok(OpenListDirectoryListing {
            content,
            total,
            write,
            provider,
        })
    }

    pub async fn get_info(&self, openlist_path: &str) -> Result<OpenListFile, OpenListError> {
        let data = self
            .request(
                "/api/fs/get",
                Some(json!({ "path": openlist_path, "password": "" })),
            )
            .await?;
        serde_json::from_value::<OpenListFile>(data).map_err(|error| {
            OpenListError::new(format!("OpenList returned invalid file info: {error}"), 502)
        })
    }

    pub async fn get_directories(
        &self,
        openlist_path: &str,
    ) -> Result<Vec<OpenListDirectoryEntry>, OpenListError> {
        let data = self
            .request(
                "/api/fs/dirs",
                Some(json!({
                    "path": openlist_path,
                    "password": "",
                    "force_root": false,
                })),
            )
            .await?;
        Ok(serde_json::from_value::<Vec<OpenListDirectoryEntry>>(data).unwrap_or_default())
    }

    pub async fn search(
        &self,
        parent: &str,
        keywords: &str,
        scope: u8,
        page: u64,
        per_page: usize,
    ) -> Result<OpenListSearchResult, OpenListError> {
        let data = self
            .request(
                "/api/fs/search",
                Some(json!({
                    "parent": parent,
                    "keywords": keywords,
                    "scope": scope,
                    "page": page,
                    "per_page": per_page,
                })),
            )
            .await?;
        let content = data
            .get("content")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| serde_json::from_value(item.clone()).ok())
                    .collect::<Vec<OpenListSearchEntry>>()
            })
            .unwrap_or_default();
        let total = data
            .get("total")
            .and_then(Value::as_u64)
            .map(|total| total as usize)
            .unwrap_or(content.len());
        Ok(OpenListSearchResult { content, total })
    }

    pub async fn make_directory(&self, openlist_path: &str) -> Result<(), OpenListError> {
        self.request("/api/fs/mkdir", Some(json!({ "path": openlist_path })))
            .await
            .map(|_| ())
    }

    pub async fn rename(
        &self,
        openlist_path: &str,
        name: &str,
        overwrite: bool,
    ) -> Result<(), OpenListError> {
        self.request(
            "/api/fs/rename",
            Some(json!({
                "path": openlist_path,
                "name": name,
                "overwrite": overwrite,
            })),
        )
        .await
        .map(|_| ())
    }

    pub async fn move_files(
        &self,
        src_dir: &str,
        dst_dir: &str,
        names: &[String],
        options: OpenListTransferOptions,
    ) -> Result<(), OpenListError> {
        let data = self
            .request(
                "/api/fs/move",
                Some(json!({
                    "src_dir": src_dir,
                    "dst_dir": dst_dir,
                    "names": names,
                    "overwrite": options.overwrite,
                    "skip_existing": options.skip_existing,
                    "merge": options.merge,
                })),
            )
            .await?;
        self.await_task(&data, OpenListTaskType::Move, options.task_timeout_ms)
            .await
    }

    pub async fn copy_files(
        &self,
        src_dir: &str,
        dst_dir: &str,
        names: &[String],
        options: OpenListTransferOptions,
    ) -> Result<(), OpenListError> {
        let data = self
            .request(
                "/api/fs/copy",
                Some(json!({
                    "src_dir": src_dir,
                    "dst_dir": dst_dir,
                    "names": names,
                    "overwrite": options.overwrite,
                    "skip_existing": options.skip_existing,
                    "merge": options.merge,
                })),
            )
            .await?;
        self.await_task(&data, OpenListTaskType::Copy, options.task_timeout_ms)
            .await
    }

    pub async fn remove(&self, dir: &str, names: &[String]) -> Result<(), OpenListError> {
        self.request(
            "/api/fs/remove",
            Some(json!({ "dir": dir, "names": names })),
        )
        .await
        .map(|_| ())
    }

    /// Streams an upload to OpenList. The body is not buffered and cannot be
    /// replayed, so token refresh retries are skipped.
    pub async fn upload_stream(
        &self,
        openlist_path: &str,
        body: reqwest::Body,
        options: OpenListUploadOptions<'_>,
    ) -> Result<(), OpenListError> {
        let token = self.ensure_token().await?;
        let encoded = crate::paths::encode_openlist_path(openlist_path)
            .map_err(|error| OpenListError::new(error.to_string(), 502))?;

        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(ACCEPT, "application/json".parse().unwrap());
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            "application/octet-stream".parse().unwrap(),
        );
        headers.insert(
            reqwest::header::CONTENT_LENGTH,
            options
                .length
                .to_string()
                .parse()
                .map_err(|_| OpenListError::new("Content-Length header is invalid", 400))?,
        );
        headers.insert(
            "File-Path",
            format!("/{encoded}").parse().map_err(|_| {
                OpenListError::new("OpenList path contains invalid characters", 400)
            })?,
        );
        headers.insert(
            "Overwrite",
            if options.overwrite { "true" } else { "false" }
                .parse()
                .unwrap(),
        );
        if let Some(sha256) = options.sha256.filter(|value| !value.is_empty()) {
            headers.insert(
                "X-File-Sha256",
                sha256
                    .parse()
                    .map_err(|_| OpenListError::new("X-File-Sha256 header is invalid", 400))?,
            );
        }
        headers.insert(
            AUTHORIZATION,
            token.parse().map_err(|_| {
                OpenListError::new("OpenList token contains invalid characters", 502)
            })?,
        );

        let url = format!("{}/api/fs/put", self.options.base_url);
        let response = self
            .http
            .put(&url)
            .headers(headers)
            .body(body)
            .send()
            .await
            .map_err(|error| OpenListError::new(format!("cannot reach OpenList: {error}"), 502))?;
        let status = response.status();
        let raw = response.text().await.map_err(|error| {
            OpenListError::new(format!("cannot read OpenList response: {error}"), 502)
        })?;
        let data = classify_response("/api/fs/put", status, &raw)?;
        self.await_task(&data, OpenListTaskType::Upload, options.task_timeout_ms)
            .await
    }

    async fn await_task(
        &self,
        data: &Value,
        task_type: OpenListTaskType,
        timeout_ms: u64,
    ) -> Result<(), OpenListError> {
        let Some(id) = extract_task_id(data) else {
            return Ok(());
        };
        let timeout = if timeout_ms == 0 {
            DEFAULT_TASK_TIMEOUT_MS
        } else {
            timeout_ms
        };
        self.wait_for_task(task_type, &id, timeout)
            .await
            .map(|_| ())
    }

    pub async fn get_site_url(&self) -> String {
        if let Some(public_url) = &self.options.public_url {
            return public_url.clone();
        }

        let now = Instant::now();
        {
            let cache = self.site_url.lock().await;
            if let Some((value, expires_at)) = cache.as_ref() {
                if *expires_at > now {
                    return value.clone();
                }
            }
        }

        let mut value = self.options.base_url.clone();
        if let Ok(settings) = self
            .send(SendOptions {
                method: Method::GET,
                path: "/api/public/settings".to_string(),
                json: None,
                query: Vec::new(),
                auth: false,
                retry: false,
                timeout_ms: None,
            })
            .await
        {
            if let Some(configured) = settings.get("site_url").and_then(Value::as_str) {
                let configured = configured.trim().trim_end_matches('/');
                if !configured.is_empty() {
                    value = configured.to_string();
                }
            }
        }

        let mut cache = self.site_url.lock().await;
        *cache = Some((value.clone(), now + SITE_URL_TTL));
        value
    }

    pub async fn get_task(
        &self,
        task_type: OpenListTaskType,
        id: &str,
    ) -> Result<OpenListTaskInfo, OpenListError> {
        let data = self
            .send(SendOptions {
                method: Method::POST,
                path: format!("/api/task/{}/info", task_type.as_str()),
                json: None,
                query: vec![("tid".to_string(), id.to_string())],
                auth: true,
                retry: true,
                timeout_ms: None,
            })
            .await?;
        serde_json::from_value(data).map_err(|error| {
            OpenListError::new(
                format!("OpenList returned invalid task payload: {error}"),
                502,
            )
        })
    }

    pub async fn wait_for_task(
        &self,
        task_type: OpenListTaskType,
        id: &str,
        timeout_ms: u64,
    ) -> Result<OpenListTaskInfo, OpenListError> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let task = self.get_task(task_type, id).await?;
            if task.state == TASK_STATE_SUCCEEDED {
                return Ok(task);
            }
            if task.state == TASK_STATE_CANCELED {
                return Err(OpenListError::new(
                    format!("OpenList {} task {id} was canceled", task_type.as_str()),
                    502,
                ));
            }
            if task.state == TASK_STATE_FAILED {
                let reason = task
                    .error
                    .filter(|value| !value.is_empty())
                    .or_else(|| task.status.filter(|value| !value.is_empty()))
                    .unwrap_or_else(|| "unknown error".to_string());
                return Err(OpenListError::new(
                    format!("OpenList {} task {id} failed: {reason}", task_type.as_str()),
                    502,
                ));
            }
            if Instant::now() >= deadline {
                return Err(OpenListError::new(
                    format!(
                        "OpenList {} task {id} did not finish in time",
                        task_type.as_str()
                    ),
                    504,
                ));
            }
            tokio::time::sleep(Duration::from_millis(TASK_POLL_INTERVAL_MS)).await;
        }
    }

    async fn request(&self, path: &str, body: Option<Value>) -> Result<Value, OpenListError> {
        self.send(SendOptions {
            method: if body.is_some() {
                Method::POST
            } else {
                Method::GET
            },
            path: path.to_string(),
            json: body,
            query: Vec::new(),
            auth: true,
            retry: true,
            timeout_ms: None,
        })
        .await
    }

    fn can_login(&self) -> bool {
        self.options.username.is_some() && self.options.password.is_some()
    }

    async fn ensure_token(&self) -> Result<String, OpenListError> {
        {
            let token = self.token.lock().await;
            if let Some(token) = token.as_ref() {
                return Ok(token.clone());
            }
        }
        self.login().await
    }

    async fn login(&self) -> Result<String, OpenListError> {
        let _guard = self.login_lock.lock().await;
        {
            let token = self.token.lock().await;
            if let Some(token) = token.as_ref() {
                return Ok(token.clone());
            }
        }

        if !self.can_login() {
            return Err(OpenListError::new(
                "OpenList token is missing or invalid and no username/password is configured",
                502,
            ));
        }

        let data = Box::pin(self.send(SendOptions {
            method: Method::POST,
            path: "/api/auth/login".to_string(),
            json: Some(json!({
                "username": self.options.username,
                "password": self.options.password,
            })),
            query: Vec::new(),
            auth: false,
            retry: false,
            timeout_ms: None,
        }))
        .await?;

        let token = data
            .get("token")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| OpenListError::new("OpenList login did not return a token", 502))?
            .to_string();

        let mut stored = self.token.lock().await;
        *stored = Some(token.clone());
        Ok(token)
    }

    async fn send(&self, options: SendOptions) -> Result<Value, OpenListError> {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(ACCEPT, "application/json".parse().unwrap());
        if options.json.is_some() {
            headers.insert(CONTENT_TYPE, "application/json".parse().unwrap());
        }
        if options.auth {
            let token = self.ensure_token().await?;
            headers.insert(
                AUTHORIZATION,
                token.parse().map_err(|_| {
                    OpenListError::new("OpenList token contains invalid characters", 502)
                })?,
            );
        }

        let mut url = format!("{}{}", self.options.base_url, options.path);
        if !options.query.is_empty() {
            let query = form_urlencoded::Serializer::new(String::new())
                .extend_pairs(options.query.iter())
                .finish();
            if !query.is_empty() {
                url.push('?');
                url.push_str(&query);
            }
        }

        let timeout_ms = options.timeout_ms.unwrap_or(self.options.timeout_ms);
        let mut builder = self
            .http
            .request(options.method.clone(), &url)
            .headers(headers);
        if timeout_ms > 0 {
            builder = builder.timeout(Duration::from_millis(timeout_ms));
        }
        if let Some(json) = options.json.as_ref() {
            builder = builder.json(json);
        }

        let response = builder
            .send()
            .await
            .map_err(|error| OpenListError::new(format!("cannot reach OpenList: {error}"), 502))?;

        let status = response.status();
        let raw = response.text().await.map_err(|error| {
            OpenListError::new(format!("cannot read OpenList response: {error}"), 502)
        })?;

        let payload_code = serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|value| value.get("code").and_then(Value::as_i64));
        let unauthorized = status == StatusCode::UNAUTHORIZED || payload_code == Some(401);

        // JSON bodies are buffered, so they can be replayed after re-login;
        // streaming uploads disable retries explicitly.
        if options.auth && options.retry && unauthorized && self.can_login() {
            {
                let mut token = self.token.lock().await;
                *token = None;
            }
            self.login().await?;
            return Box::pin(self.send(SendOptions {
                retry: false,
                ..options
            }))
            .await;
        }

        classify_response(&options.path, status, &raw)
    }
}

/// Maps an OpenList response envelope onto data or a mapped error.
fn classify_response(path: &str, status: StatusCode, raw: &str) -> Result<Value, OpenListError> {
    let payload: Option<Value> = if raw.trim().is_empty() {
        None
    } else {
        match serde_json::from_str::<Value>(raw) {
            Ok(value) => Some(value),
            Err(_) => {
                return Err(OpenListError::new(
                    format!("OpenList returned invalid JSON (HTTP {})", status.as_u16()),
                    502,
                ))
            }
        }
    };

    let payload_code = payload
        .as_ref()
        .and_then(|value| value.get("code"))
        .and_then(Value::as_i64);
    let code = payload_code.unwrap_or(status.as_u16() as i64);
    if !status.is_success() || code != 200 {
        let message = payload
            .as_ref()
            .and_then(|value| value.get("message"))
            .and_then(Value::as_str)
            .filter(|message| !message.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        let upstream = if status.as_u16() >= 400 {
            status.as_u16() as i64
        } else {
            code
        };
        let mapped = match upstream {
            404 | 504 => upstream as u16,
            400..=499 if upstream != 401 => upstream as u16,
            _ => 502,
        };
        return Err(OpenListError::rejected(
            path,
            &message,
            mapped,
            payload_code,
        ));
    }

    Ok(payload
        .and_then(|value| value.get("data").cloned())
        .unwrap_or(Value::Null))
}

fn extract_task_id(data: &Value) -> Option<String> {
    if let Some(task) = data.get("task") {
        if let Some(task) = task.as_str() {
            if !task.is_empty() {
                return Some(task.to_string());
            }
        }
        if let Some(id) = task.get("id").and_then(Value::as_str) {
            if !id.is_empty() {
                return Some(id.to_string());
            }
        }
    }
    if let (Some(id), Some(_)) = (
        data.get("id").and_then(Value::as_str),
        data.get("state").and_then(Value::as_i64),
    ) {
        if !id.is_empty() {
            return Some(id.to_string());
        }
    }
    None
}

struct SendOptions {
    method: Method,
    path: String,
    json: Option<Value>,
    query: Vec<(String, String)>,
    auth: bool,
    retry: bool,
    timeout_ms: Option<u64>,
}
