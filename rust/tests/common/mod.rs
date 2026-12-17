#![allow(dead_code)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use axum::body::{to_bytes, Body};
use axum::extract::State;
use axum::http::{header, HeaderMap, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get as route_get, post as route_post};
use axum::{Json, Router};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;

use lpservice::accounts::{AccountService, AccountServiceOptions};
use lpservice::config::{AccountsConfig, CloudConfig, Config, OpenListConfig};
use lpservice::db::open_database;
use lpservice::email::{MailSendError, MailSender, VerificationMail};
use lpservice::hash_cache::HashCache;
use lpservice::http::build_router;
use lpservice::mails::{MailService, MailServiceOptions};
use lpservice::openlist::OpenListClient;
use lpservice::service_state::ServiceStateStore;
use lpservice::sha256::Sha256Service;
use lpservice::state::AppState;
use lpservice::system_metrics::SystemMetricsService;
use lpservice::time::Clock;
use lpservice::verification::{VerificationService, VerificationServiceOptions};

pub const API_KEY: &str = "test-key-0123456789abcdef0123456789abcdef";
pub const PASSWORD: &str = "password123";

#[derive(Default)]
pub struct FakeMail {
    sent: Mutex<Vec<VerificationMail>>,
}

impl FakeMail {
    pub fn sent(&self) -> Vec<VerificationMail> {
        self.sent.lock().unwrap().clone()
    }

    pub fn last_code(&self, to: &str) -> String {
        let normalized = to.trim().to_lowercase();
        let sent = self.sent.lock().unwrap();
        for message in sent.iter().rev() {
            if message.to == normalized {
                return message.code.clone();
            }
        }
        panic!("no verification code was sent to {to}");
    }
}

#[async_trait]
impl MailSender for FakeMail {
    fn configured(&self) -> bool {
        true
    }

    async fn send_verification_code(
        &self,
        message: &VerificationMail,
    ) -> Result<(), MailSendError> {
        self.sent.lock().unwrap().push(message.clone());
        Ok(())
    }
}

pub struct HarnessOptions {
    pub admin_emails: Vec<String>,
    pub super_admin_emails: Vec<String>,
    pub openlist_base_url: String,
    pub public_url: Option<String>,
    pub clock: Option<Clock>,
    pub base_path: String,
    pub upload_max_bytes: u64,
}

impl Default for HarnessOptions {
    fn default() -> Self {
        Self {
            admin_emails: Vec::new(),
            super_admin_emails: Vec::new(),
            openlist_base_url: "http://127.0.0.1:1".to_string(),
            public_url: None,
            clock: None,
            base_path: "/".to_string(),
            upload_max_bytes: 1024 * 1024,
        }
    }
}

pub struct Harness {
    pub router: Router,
    pub state: AppState,
    pub mail: Arc<FakeMail>,
    pub directory: TempDir,
    pub cache_path: PathBuf,
    pub local_root: PathBuf,
}

pub fn allowed_domains() -> Vec<String> {
    let mut domains: Vec<String> = lpservice::validation::ALLOWED_EMAIL_DOMAINS
        .iter()
        .map(|domain| (*domain).to_string())
        .collect();
    domains.push("example.com".to_string());
    domains
}

pub fn test_config(
    db_path: &str,
    hash_cache_path: PathBuf,
    local_root: PathBuf,
    options: &HarnessOptions,
) -> Config {
    Config {
        port: 3000,
        host: "127.0.0.1".to_string(),
        api_key: API_KEY.to_string(),
        openlist: OpenListConfig {
            base_url: options.openlist_base_url.clone(),
            username: None,
            password: None,
            token: Some("static-token".to_string()),
            base_path: options.base_path.clone(),
            local_root,
            timeout_ms: 5_000,
            public_url: options.public_url.clone(),
        },
        accounts: AccountsConfig {
            db_path: PathBuf::from(db_path),
            admin_emails: options
                .admin_emails
                .iter()
                .map(|email| email.to_lowercase())
                .collect(),
            super_admin_emails: options
                .super_admin_emails
                .iter()
                .map(|email| email.to_lowercase())
                .collect(),
            token_ttl_days: 30,
        },
        cloud: CloudConfig {
            upload_max_bytes: options.upload_max_bytes,
            task_timeout_ms: 1_000,
        },
        mail: Some(lpservice::config::MailConfig {
            host: "smtp.example.com".to_string(),
            port: 465,
            secure: true,
            user: None,
            password: None,
            from: "noreply@example.com".to_string(),
        }),
        hash_cache_path,
        sha256_concurrency: 2,
    }
}

impl Harness {
    pub fn new(options: HarnessOptions) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let cache_path = directory.path().join("data").join("hash-cache.json");
        let local_root = directory.path().join("openlist");
        std::fs::create_dir_all(&local_root).unwrap();

        let config = test_config(":memory:", cache_path.clone(), local_root.clone(), &options);
        let db = open_database(&config.accounts.db_path).expect("database");
        let service_state = ServiceStateStore::new(db.clone());

        let mut cache = HashCache::new(config.hash_cache_path.clone());
        cache.load().expect("hash cache");
        let sha256 = Arc::new(Sha256Service::new(
            cache,
            config.openlist.local_root.clone(),
            config.openlist.base_path.clone(),
            config.sha256_concurrency,
        ));
        let openlist = Arc::new(OpenListClient::new(config.openlist.clone()));
        let cloud = Arc::new(lpservice::cloud::CloudService::new(
            Arc::clone(&openlist),
            &config.openlist.base_path,
            config.cloud.upload_max_bytes,
            config.cloud.task_timeout_ms,
        ));
        let charts = Arc::new(lpservice::charts::ChartService::new(
            Arc::clone(&openlist),
            config.openlist.local_root.clone(),
            &config.openlist.base_path,
            config.cloud.upload_max_bytes,
            config.cloud.task_timeout_ms,
        ));

        let accounts = Arc::new(AccountService::new(AccountServiceOptions {
            pool: db.clone(),
            admin_emails: config.accounts.admin_emails.clone(),
            super_admin_emails: config.accounts.super_admin_emails.clone(),
            token_ttl_days: config.accounts.token_ttl_days,
            allowed_email_domains: Some(allowed_domains()),
            clock: options.clock.clone(),
        }));

        let mail = Arc::new(FakeMail::default());
        let mail_sender: Arc<dyn MailSender> = mail.clone();
        let accounts_for_lookup = Arc::clone(&accounts);
        let verification = Arc::new(VerificationService::new(VerificationServiceOptions {
            pool: db.clone(),
            mail: Some(mail_sender),
            email_exists: Arc::new(move |email: &str| accounts_for_lookup.email_exists(email)),
            allowed_domains: Some(allowed_domains()),
            clock: options.clock.clone(),
        }));

        let mails = Arc::new(MailService::new(MailServiceOptions {
            pool: db.clone(),
            clock: options.clock.clone(),
        }));
        let system_metrics = SystemMetricsService::new(
            config.openlist.local_root.clone(),
            Some(std::time::Duration::from_millis(2)),
        );

        let state = AppState {
            config: Arc::new(config),
            db,
            service_state,
            accounts,
            verification,
            mails,
            openlist,
            cloud,
            charts,
            sha256,
            system_metrics,
        };

        Self {
            router: build_router(state.clone()),
            state,
            mail,
            directory,
            cache_path,
            local_root,
        }
    }

    pub fn promote(&self, email: &str, role: &str) {
        let connection = self.state.db.get().unwrap();
        connection
            .execute(
                "UPDATE users SET role = ?1 WHERE email_lower = ?2",
                rusqlite::params![role, email.to_lowercase()],
            )
            .unwrap();
    }

    pub fn insert_mail(&self, title: &str, content: &str, created_at: &str, expires_at: &str) {
        let connection = self.state.db.get().unwrap();
        connection
            .execute(
                "INSERT INTO mails
                   (id, title, content, sender, pinned, audience, created_at, updated_at, expires_at)
                 VALUES (?1, ?2, ?3, 'system', 0, 'all', ?4, ?4, ?5)",
                rusqlite::params![
                    uuid::Uuid::new_v4().to_string(),
                    title,
                    content,
                    created_at,
                    expires_at
                ],
            )
            .unwrap();
    }
}

pub struct Snapshot {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Value,
    pub raw_body: String,
}

pub async fn request(
    router: &Router,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> Snapshot {
    let mut builder = Request::builder().uri(path).method(method);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let has_body = body.is_some();
    let payload = match body {
        Some(body) => Body::from(serde_json::to_vec(&body).unwrap()),
        None => Body::empty(),
    };
    let mut request = builder.body(payload).unwrap();
    if has_body {
        request.headers_mut().insert(
            "content-type",
            axum::http::HeaderValue::from_static("application/json"),
        );
    }

    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let raw_body = String::from_utf8_lossy(&bytes).to_string();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Snapshot {
        status,
        headers,
        body,
        raw_body,
    }
}

pub async fn get(router: &Router, path: &str, headers: &[(&str, &str)]) -> Snapshot {
    request(router, Method::GET, path, headers, None).await
}

pub async fn post(router: &Router, path: &str, headers: &[(&str, &str)], body: Value) -> Snapshot {
    request(router, Method::POST, path, headers, Some(body)).await
}

pub async fn patch(router: &Router, path: &str, headers: &[(&str, &str)], body: Value) -> Snapshot {
    request(router, Method::PATCH, path, headers, Some(body)).await
}

pub async fn delete(router: &Router, path: &str, headers: &[(&str, &str)]) -> Snapshot {
    request(router, Method::DELETE, path, headers, None).await
}

/// Sends a binary PUT body; the content type defaults to `application/octet-stream`.
pub async fn put_binary(
    router: &Router,
    path: &str,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> Snapshot {
    let mut builder = Request::builder().uri(path).method(Method::PUT);
    if !headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("content-type"))
    {
        builder = builder.header(header::CONTENT_TYPE, "application/octet-stream");
    }
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let response = router
        .clone()
        .oneshot(builder.body(Body::from(body)).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    Snapshot {
        status,
        headers,
        raw_body: String::from_utf8_lossy(&bytes).to_string(),
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    }
}

pub async fn register(harness: &Harness, username: &str, email: &str) -> Snapshot {
    let code = request_code(harness, email).await;
    post(
        &harness.router,
        "/api/account/register",
        &[],
        serde_json::json!({
            "username": username,
            "email": email,
            "password": PASSWORD,
            "code": code,
        }),
    )
    .await
}

pub async fn request_code(harness: &Harness, email: &str) -> String {
    let response = post(
        &harness.router,
        "/api/account/register/code",
        &[],
        serde_json::json!({ "email": email }),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.raw_body);
    harness.mail.last_code(email)
}

pub fn auth(token: &str) -> String {
    format!("Bearer {token}")
}

#[derive(Clone)]
struct FilesState {
    files: Arc<Vec<Value>>,
    require_token: Option<String>,
}

/// Serves the small subset of the OpenList HTTP API used by the read paths.
pub async fn spawn_openlist_server(files: Vec<Value>, require_token: Option<String>) -> String {
    let state = FilesState {
        files: Arc::new(files),
        require_token,
    };

    let app = Router::new()
        .route(
            "/api/auth/login",
            route_post(|Json(_): Json<Value>| async {
                Json(json!({
                    "code": 200,
                    "message": "success",
                    "data": { "token": "static-token" },
                }))
            }),
        )
        .route(
            "/api/public/settings",
            route_get(|| async {
                Json(json!({
                    "code": 200,
                    "message": "success",
                    "data": { "site_url": "https://pan.example.com/" },
                }))
            }),
        )
        .route("/api/fs/list", route_post(list_files))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fake OpenList");
    let address = listener.local_addr().expect("fake OpenList address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{address}")
}

async fn list_files(
    State(state): State<FilesState>,
    headers: HeaderMap,
    Json(_body): Json<Value>,
) -> Response {
    if let Some(expected) = state.require_token.as_ref() {
        let authorized = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .map(|value| value == expected)
            .unwrap_or(false);
        if !authorized {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "code": 401, "message": "token expired" })),
            )
                .into_response();
        }
    }

    (
        StatusCode::OK,
        Json(json!({
            "code": 200,
            "message": "success",
            "data": {
                "content": state.files.as_ref(),
                "total": state.files.len(),
            },
        })),
    )
        .into_response()
}

#[derive(Debug, Clone, Default)]
pub struct RecordedRequest {
    pub method: String,
    pub path: String,
    pub body: Value,
}

#[derive(Debug, Clone, Default)]
pub struct RecordedUpload {
    pub path: String,
    pub body: Vec<u8>,
    pub overwrite: String,
    pub sha256: Option<String>,
    pub content_length: Option<String>,
    pub content_type: Option<String>,
    pub authorization: Option<String>,
}

/// A configurable in-process OpenList stub recording every request it receives.
#[derive(Clone, Default)]
pub struct FakeOpenList {
    files: Arc<Mutex<HashMap<String, Vec<Value>>>>,
    info: Arc<Mutex<HashMap<String, Value>>>,
    dirs: Arc<Mutex<Vec<Value>>>,
    search_results: Arc<Mutex<Vec<Value>>>,
    failures: Arc<Mutex<HashMap<String, (u16, String)>>>,
    task_states: Arc<Mutex<Vec<i64>>>,
    calls: Arc<Mutex<Vec<String>>>,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    uploads: Arc<Mutex<Vec<RecordedUpload>>>,
}

impl FakeOpenList {
    pub fn set_files(&self, path: &str, files: Vec<Value>) {
        self.files.lock().unwrap().insert(path.to_string(), files);
    }

    pub fn set_info(&self, path: &str, info: Value) {
        self.info.lock().unwrap().insert(path.to_string(), info);
    }

    pub fn set_dirs(&self, dirs: Vec<Value>) {
        *self.dirs.lock().unwrap() = dirs;
    }

    pub fn set_search_results(&self, results: Vec<Value>) {
        *self.search_results.lock().unwrap() = results;
    }

    /// Makes an endpoint fail with the given HTTP status and message.
    pub fn fail(&self, path: &str, status: u16, message: &str) {
        self.failures
            .lock()
            .unwrap()
            .insert(path.to_string(), (status, message.to_string()));
    }

    pub fn clear_failure(&self, path: &str) {
        self.failures.lock().unwrap().remove(path);
    }

    /// Sets the states returned by successive task polling requests.
    pub fn set_task_states(&self, states: &[i64]) {
        *self.task_states.lock().unwrap() = states.to_vec();
    }

    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    pub fn requests(&self) -> Vec<RecordedRequest> {
        self.requests.lock().unwrap().clone()
    }

    pub fn uploads(&self) -> Vec<RecordedUpload> {
        self.uploads.lock().unwrap().clone()
    }

    pub fn last_request(&self, path: &str) -> RecordedRequest {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|request| request.path == path)
            .cloned()
            .unwrap_or_else(|| panic!("no request was made to {path}"))
    }

    pub async fn spawn(&self) -> String {
        let app = Router::new()
            .route("/api/auth/login", route_post(fake_login))
            .route("/api/public/settings", route_get(fake_settings))
            .route("/api/fs/list", route_post(fake_list))
            .route("/api/fs/get", route_post(fake_get))
            .route("/api/fs/dirs", route_post(fake_dirs))
            .route("/api/fs/search", route_post(fake_search))
            .route("/api/fs/mkdir", route_post(fake_mkdir))
            .route("/api/fs/rename", route_post(fake_rename))
            .route("/api/fs/move", route_post(fake_transfer))
            .route("/api/fs/copy", route_post(fake_transfer))
            .route("/api/fs/remove", route_post(fake_remove))
            .route("/api/fs/put", axum::routing::put(fake_put))
            .route("/api/task/{kind}/info", route_post(fake_task))
            .with_state(self.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fake OpenList");
        let address = listener.local_addr().expect("fake OpenList address");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{address}")
    }
}

fn injected_failure(state: &FakeOpenList, path: &str) -> Option<Response> {
    let failure = state.failures.lock().unwrap().get(path).cloned();
    failure.map(|(status, message)| {
        (
            StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST),
            Json(json!({ "code": status, "message": message })),
        )
            .into_response()
    })
}

async fn fake_login(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    state.requests.lock().unwrap().push(RecordedRequest {
        method: "POST".to_string(),
        path: "/api/auth/login".to_string(),
        body,
    });
    Json(json!({
        "code": 200,
        "message": "success",
        "data": { "token": "static-token" },
    }))
    .into_response()
}

async fn fake_settings() -> Response {
    Json(json!({
        "code": 200,
        "message": "success",
        "data": { "site_url": "https://pan.example.com/" },
    }))
    .into_response()
}

async fn fake_list(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    let path = body["path"].as_str().unwrap_or("").to_string();
    state.calls.lock().unwrap().push(format!("list {path}"));
    state.requests.lock().unwrap().push(RecordedRequest {
        method: "POST".to_string(),
        path: "/api/fs/list".to_string(),
        body,
    });
    if let Some(response) = injected_failure(&state, "/api/fs/list") {
        return response;
    }
    match state.files.lock().unwrap().get(&path).cloned() {
        Some(files) => {
            let total = files.len();
            Json(json!({
                "code": 200,
                "message": "success",
                "data": {
                    "content": files,
                    "total": total,
                    "write": true,
                    "provider": "Local",
                },
            }))
            .into_response()
        }
        None => not_found(),
    }
}

async fn fake_get(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    let path = body["path"].as_str().unwrap_or("").to_string();
    state.calls.lock().unwrap().push(format!("get {path}"));
    state.requests.lock().unwrap().push(RecordedRequest {
        method: "POST".to_string(),
        path: "/api/fs/get".to_string(),
        body,
    });
    if let Some(response) = injected_failure(&state, "/api/fs/get") {
        return response;
    }
    match state.info.lock().unwrap().get(&path).cloned() {
        Some(info) => {
            Json(json!({ "code": 200, "message": "success", "data": info })).into_response()
        }
        None => not_found(),
    }
}

async fn fake_dirs(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    state.calls.lock().unwrap().push("dirs".to_string());
    state.requests.lock().unwrap().push(RecordedRequest {
        method: "POST".to_string(),
        path: "/api/fs/dirs".to_string(),
        body,
    });
    if let Some(response) = injected_failure(&state, "/api/fs/dirs") {
        return response;
    }
    let dirs = state.dirs.lock().unwrap().clone();
    Json(json!({ "code": 200, "message": "success", "data": dirs })).into_response()
}

async fn fake_search(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    state.calls.lock().unwrap().push(format!(
        "search {}",
        body["keywords"].as_str().unwrap_or("")
    ));
    state.requests.lock().unwrap().push(RecordedRequest {
        method: "POST".to_string(),
        path: "/api/fs/search".to_string(),
        body,
    });
    if let Some(response) = injected_failure(&state, "/api/fs/search") {
        return response;
    }
    let results = state.search_results.lock().unwrap().clone();
    let total = results.len();
    Json(json!({
        "code": 200,
        "message": "success",
        "data": { "content": results, "total": total },
    }))
    .into_response()
}

async fn fake_mkdir(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    let path = body["path"].as_str().unwrap_or("").to_string();
    state.calls.lock().unwrap().push(format!("mkdir {path}"));
    state.requests.lock().unwrap().push(RecordedRequest {
        method: "POST".to_string(),
        path: "/api/fs/mkdir".to_string(),
        body,
    });
    if let Some(response) = injected_failure(&state, "/api/fs/mkdir") {
        return response;
    }
    state.set_files(&path, Vec::new());
    Json(json!({ "code": 200, "message": "success", "data": null })).into_response()
}

async fn fake_rename(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    let path = body["path"].as_str().unwrap_or("").to_string();
    let name = body["name"].as_str().unwrap_or("").to_string();
    state
        .calls
        .lock()
        .unwrap()
        .push(format!("rename {path} {name}"));
    state.requests.lock().unwrap().push(RecordedRequest {
        method: "POST".to_string(),
        path: "/api/fs/rename".to_string(),
        body,
    });
    if let Some(response) = injected_failure(&state, "/api/fs/rename") {
        return response;
    }
    Json(json!({ "code": 200, "message": "success", "data": null })).into_response()
}

async fn fake_transfer(
    State(state): State<FakeOpenList>,
    uri: axum::http::Uri,
    Json(body): Json<Value>,
) -> Response {
    let endpoint = uri.path().to_string();
    let src = body["src_dir"].as_str().unwrap_or("");
    let dst = body["dst_dir"].as_str().unwrap_or("");
    state
        .calls
        .lock()
        .unwrap()
        .push(format!("transfer {src} {dst}"));
    state.requests.lock().unwrap().push(RecordedRequest {
        method: "POST".to_string(),
        path: endpoint.clone(),
        body,
    });
    if let Some(response) = injected_failure(&state, &endpoint) {
        return response;
    }
    Json(json!({
        "code": 200,
        "message": "success",
        "data": { "task": { "id": "task-1" } },
    }))
    .into_response()
}

async fn fake_remove(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    let dir = body["dir"].as_str().unwrap_or("").to_string();
    state.calls.lock().unwrap().push(format!("remove {dir}"));
    state.requests.lock().unwrap().push(RecordedRequest {
        method: "POST".to_string(),
        path: "/api/fs/remove".to_string(),
        body,
    });
    if let Some(response) = injected_failure(&state, "/api/fs/remove") {
        return response;
    }
    Json(json!({ "code": 200, "message": "success", "data": null })).into_response()
}

async fn fake_put(
    State(state): State<FakeOpenList>,
    headers: HeaderMap,
    request: axum::extract::Request,
) -> Response {
    let path = headers
        .get("file-path")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = to_bytes(request.into_body(), usize::MAX)
        .await
        .unwrap_or_default();
    state
        .calls
        .lock()
        .unwrap()
        .push(format!("put {path} {}", bytes.len()));
    state.uploads.lock().unwrap().push(RecordedUpload {
        path: path.clone(),
        body: bytes.to_vec(),
        overwrite: headers
            .get("overwrite")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string(),
        sha256: headers
            .get("x-file-sha256")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string),
        content_length: headers
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string),
        content_type: headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string),
        authorization: headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string),
    });
    if let Some(response) = injected_failure(&state, "/api/fs/put") {
        return response;
    }
    Json(json!({ "code": 200, "message": "success", "data": null })).into_response()
}

async fn fake_task(State(state): State<FakeOpenList>) -> Response {
    let next = {
        let mut states = state.task_states.lock().unwrap();
        if states.is_empty() {
            2
        } else {
            states.remove(0)
        }
    };
    state.calls.lock().unwrap().push(format!("task {next}"));
    let error = if next == 7 { Some("disk full") } else { None };
    Json(json!({
        "code": 200,
        "message": "success",
        "data": { "id": "task-1", "state": next, "error": error },
    }))
    .into_response()
}

fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "code": 404, "message": "object not found" })),
    )
        .into_response()
}
