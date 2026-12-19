mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::extract::State;
use axum::http::{header, HeaderMap, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get as route_get, post as route_post, put as route_put};
use axum::{Json, Router};
use serde_json::{json, Value};
use tower::ServiceExt;

use common::{
    auth, get, post as post_json, register, request, Harness, HarnessOptions, Snapshot, API_KEY,
    PASSWORD,
};

type UploadRecord = (String, Vec<u8>, String);

#[derive(Clone, Default)]
struct FakeOpenList {
    files: Arc<Mutex<HashMap<String, Vec<Value>>>>,
    info: Arc<Mutex<HashMap<String, Value>>>,
    dirs: Arc<Mutex<Vec<Value>>>,
    search_results: Arc<Mutex<Vec<Value>>>,
    uploads: Arc<Mutex<Vec<UploadRecord>>>,
    calls: Arc<Mutex<Vec<String>>>,
}

impl FakeOpenList {
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn uploads(&self) -> Vec<(String, Vec<u8>, String)> {
        self.uploads.lock().unwrap().clone()
    }

    fn set_files(&self, path: &str, files: Vec<Value>) {
        self.files.lock().unwrap().insert(path.to_string(), files);
    }
}

async fn fake_login(Json(body): Json<Value>) -> Response {
    assert_eq!(body["username"], "admin");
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
    let files = state.files.lock().unwrap().get(&path).cloned();
    match files {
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
    match state.info.lock().unwrap().get(&path).cloned() {
        Some(info) => {
            Json(json!({ "code": 200, "message": "success", "data": info })).into_response()
        }
        None => not_found(),
    }
}

async fn fake_dirs(State(state): State<FakeOpenList>) -> Response {
    state.calls.lock().unwrap().push("dirs".to_string());
    let dirs = state.dirs.lock().unwrap().clone();
    Json(json!({ "code": 200, "message": "success", "data": dirs })).into_response()
}

async fn fake_search(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    state.calls.lock().unwrap().push(format!(
        "search {}",
        body["keywords"].as_str().unwrap_or("")
    ));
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
    Json(json!({ "code": 200, "message": "success", "data": null })).into_response()
}

async fn fake_transfer(State(state): State<FakeOpenList>, Json(body): Json<Value>) -> Response {
    let src = body["src_dir"].as_str().unwrap_or("");
    let dst = body["dst_dir"].as_str().unwrap_or("");
    state
        .calls
        .lock()
        .unwrap()
        .push(format!("transfer {src} {dst}"));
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
    let overwrite = headers
        .get("overwrite")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = to_bytes(request.into_body(), usize::MAX).await.unwrap();
    state
        .calls
        .lock()
        .unwrap()
        .push(format!("put {path} {}", bytes.len()));
    state
        .uploads
        .lock()
        .unwrap()
        .push((path, bytes.to_vec(), overwrite));
    Json(json!({ "code": 200, "message": "success", "data": null })).into_response()
}

async fn fake_task() -> Response {
    Json(json!({
        "code": 200,
        "message": "success",
        "data": { "id": "task-1", "state": 2 },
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

async fn spawn_fake_openlist() -> (String, FakeOpenList) {
    let state = FakeOpenList::default();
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
        .route("/api/fs/put", route_put(fake_put))
        .route("/api/task/{kind}/info", route_post(fake_task))
        .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{address}"), state)
}

fn harness_with(base_url: &str, admins: &[&str], super_admins: &[&str]) -> Harness {
    Harness::new(HarnessOptions {
        admin_emails: admins.iter().map(|email| email.to_string()).collect(),
        super_admin_emails: super_admins.iter().map(|email| email.to_string()).collect(),
        openlist_base_url: base_url.to_string(),
        ..HarnessOptions::default()
    })
}

async fn session(harness: &Harness, username: &str, email: &str) -> (String, String) {
    let response = register(harness, username, email).await;
    assert_eq!(
        response.status,
        StatusCode::CREATED,
        "{}",
        response.raw_body
    );
    (
        response.body["token"].as_str().unwrap().to_string(),
        response.body["user"]["id"].as_str().unwrap().to_string(),
    )
}

async fn put_binary(
    router: &Router,
    path: &str,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> Snapshot {
    let mut builder = Request::builder()
        .uri(path)
        .method(Method::PUT)
        .header(header::CONTENT_TYPE, "application/octet-stream");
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
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    Snapshot {
        status,
        headers,
        raw_body: String::from_utf8_lossy(&bytes).to_string(),
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    }
}

fn sample_file(name: &str, is_dir: bool, size: i64) -> Value {
    json!({
        "name": name,
        "size": size,
        "is_dir": is_dir,
        "modified": "2026-01-01T00:00:00.000Z",
        "created": "2025-12-31T00:00:00.000Z",
        "type": if is_dir { 1 } else { 0 },
    })
}

#[tokio::test]
async fn cloud_routes_forward_to_openlist() {
    let (base_url, openlist) = spawn_fake_openlist().await;
    openlist.set_files(
        "/",
        vec![
            sample_file("SongPackages", true, 0),
            json!({
                "name": "a.zip",
                "size": 5,
                "is_dir": false,
                "modified": "2026-01-02T00:00:00.000Z",
                "sign": "sig",
                "type": 0,
            }),
        ],
    );
    openlist.set_files("/SongPackages", vec![sample_file("b.zip", false, 2)]);
    openlist.info.lock().unwrap().insert(
        "/SongPackages/a.zip".to_string(),
        json!({
            "name": "a.zip",
            "size": 5,
            "is_dir": false,
            "modified": "2026-01-02T00:00:00.000Z",
            "created": "2025-12-31T00:00:00.000Z",
            "type": 0,
            "hash_info": { "sha1": "abc" },
            "sign": "sig",
        }),
    );
    openlist.dirs.lock().unwrap().push(json!({
        "name": "SongPackages",
        "path": "/SongPackages",
        "modified": "2026-01-01T00:00:00.000Z",
    }));
    openlist.search_results.lock().unwrap().push(json!({
        "parent": "",
        "name": "found.zip",
        "is_dir": false,
        "size": 3,
        "type": 0,
    }));

    let harness = harness_with(&base_url, &["admin@example.com"], &[]);
    let (token, _) = session(&harness, "adminuser", "admin@example.com").await;

    let list = get(
        &harness.router,
        "/api/admin/cloud/list?path=",
        &[
            ("authorization", auth(&token).as_str()),
            ("host", "pan.example.com"),
        ],
    )
    .await;
    assert_eq!(list.status, StatusCode::OK, "{}", list.raw_body);
    assert_eq!(list.body["path"], "/");
    assert_eq!(list.body["total"], 2);
    assert_eq!(list.body["write"], true);
    assert_eq!(list.body["provider"], "Local");
    assert_eq!(
        list.body["files"][1]["url"],
        "http://pan.example.com/d/a.zip?sign=sig"
    );
    assert!(list.body["files"][0]["url"].is_null());
    assert_eq!(list.body["files"][0]["isDir"], true);
    assert_eq!(list.body["files"][0]["type"], 1);

    let info = get(
        &harness.router,
        "/api/admin/cloud/info?path=SongPackages/a.zip",
        &[("authorization", auth(&token).as_str())],
    )
    .await;
    assert_eq!(info.status, StatusCode::OK, "{}", info.raw_body);
    assert_eq!(info.body["file"]["name"], "a.zip");
    assert_eq!(info.body["file"]["hashInfo"]["sha1"], "abc");
    assert_eq!(info.body["file"]["path"], "/SongPackages/a.zip");

    let dirs = get(
        &harness.router,
        "/api/admin/cloud/dirs?path=",
        &[("authorization", auth(&token).as_str())],
    )
    .await;
    assert_eq!(dirs.status, StatusCode::OK, "{}", dirs.raw_body);
    assert_eq!(dirs.body["dirs"][0]["path"], "/SongPackages");

    let search = get(
        &harness.router,
        "/api/admin/cloud/search?parent=&q=found&scope=recursive&page=1&perPage=30",
        &[("authorization", auth(&token).as_str())],
    )
    .await;
    assert_eq!(search.status, StatusCode::OK, "{}", search.raw_body);
    assert_eq!(search.body["files"][0]["name"], "found.zip");
    assert!(search.body["files"][0]["url"].is_null());

    let mkdir = post_json(
        &harness.router,
        "/api/admin/cloud/mkdir",
        &[("authorization", auth(&token).as_str())],
        json!({ "parent": "", "name": "newdir" }),
    )
    .await;
    assert_eq!(mkdir.status, StatusCode::OK, "{}", mkdir.raw_body);
    assert_eq!(mkdir.body["path"], "/newdir");

    let rename = post_json(
        &harness.router,
        "/api/admin/cloud/rename",
        &[("authorization", auth(&token).as_str())],
        json!({ "path": "a.zip", "name": "b.zip" }),
    )
    .await;
    assert_eq!(rename.status, StatusCode::OK, "{}", rename.raw_body);
    assert_eq!(rename.body["path"], "/b.zip");

    let moved = post_json(
        &harness.router,
        "/api/admin/cloud/move",
        &[("authorization", auth(&token).as_str())],
        json!({ "srcDir": "", "dstDir": "SongPackages", "names": ["a.zip"] }),
    )
    .await;
    assert_eq!(moved.status, StatusCode::OK, "{}", moved.raw_body);
    assert_eq!(moved.body["count"], 1);

    let copied = post_json(
        &harness.router,
        "/api/admin/cloud/copy",
        &[("authorization", auth(&token).as_str())],
        json!({ "srcDir": "", "dstDir": "SongPackages", "names": ["a.zip", "a.zip"] }),
    )
    .await;
    assert_eq!(copied.status, StatusCode::OK, "{}", copied.raw_body);
    assert_eq!(copied.body["count"], 1);

    let removed = post_json(
        &harness.router,
        "/api/admin/cloud/remove",
        &[("authorization", auth(&token).as_str())],
        json!({ "dir": "SongPackages", "names": ["b.zip"] }),
    )
    .await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.raw_body);
    assert_eq!(removed.body["count"], 1);

    let payload = b"hello".to_vec();
    let length = payload.len().to_string();
    let upload = put_binary(
        &harness.router,
        "/api/admin/cloud/upload?path=up.bin",
        &[
            ("authorization", auth(&token).as_str()),
            ("content-length", length.as_str()),
            ("x-file-sha256", "deadbeef"),
        ],
        payload.clone(),
    )
    .await;
    assert_eq!(upload.status, StatusCode::OK, "{}", upload.raw_body);
    assert_eq!(upload.body["path"], "/up.bin");
    assert_eq!(upload.body["size"], 5);

    let uploads = openlist.uploads();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].0, "/up.bin");
    assert_eq!(uploads[0].1, payload);
    assert_eq!(uploads[0].2, "false");

    let missing_length = put_binary(
        &harness.router,
        "/api/admin/cloud/upload?path=up.bin",
        &[("authorization", auth(&token).as_str())],
        b"abc".to_vec(),
    )
    .await;
    assert_eq!(missing_length.status, StatusCode::LENGTH_REQUIRED);
    assert_eq!(missing_length.body["error"], "length_required");

    let missing_key = get(&harness.router, "/api/admin/cloud/list", &[]).await;
    assert_eq!(missing_key.status, StatusCode::UNAUTHORIZED);

    let calls = openlist.calls();
    assert!(
        calls.iter().any(|call| call == "mkdir /newdir"),
        "{calls:?}"
    );
    assert!(
        calls.iter().any(|call| call == "rename /a.zip b.zip"),
        "{calls:?}"
    );
    assert!(
        calls.iter().any(|call| call == "transfer / /SongPackages"),
        "{calls:?}"
    );
    assert!(
        calls.iter().any(|call| call == "remove /SongPackages"),
        "{calls:?}"
    );
}

#[tokio::test]
async fn cloud_reviewers_are_limited_to_song_packages() {
    let (base_url, openlist) = spawn_fake_openlist().await;
    openlist.set_files("/Secret", vec![sample_file("x.zip", false, 1)]);
    openlist.set_files("/SongPackages", vec![sample_file("a.zip", false, 1)]);

    let harness = harness_with(&base_url, &[], &[]);
    let (token, _) = session(&harness, "reviewer", "reviewer@example.com").await;
    harness.promote("reviewer@example.com", "reviewer");
    let bearer = auth(&token);

    let forbidden = get(
        &harness.router,
        "/api/admin/cloud/list?path=Secret",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(
        forbidden.status,
        StatusCode::FORBIDDEN,
        "{}",
        forbidden.raw_body
    );
    assert_eq!(
        forbidden.body["message"],
        "reviewers may only access the /SongPackages directory"
    );

    let allowed = get(
        &harness.router,
        "/api/admin/cloud/list?path=SongPackages",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(allowed.status, StatusCode::OK, "{}", allowed.raw_body);
    assert_eq!(allowed.body["files"][0]["name"], "a.zip");

    let mkdir = post_json(
        &harness.router,
        "/api/admin/cloud/mkdir",
        &[("authorization", bearer.as_str())],
        json!({ "name": "x" }),
    )
    .await;
    assert_eq!(mkdir.status, StatusCode::FORBIDDEN);
    assert_eq!(mkdir.body["message"], "admin role or higher required");
}

fn build_lpz(creator: &str) -> Vec<u8> {
    const EOCD_SIGNATURE: u32 = 0x0605_4b50;
    const CENTRAL_DIRECTORY_SIGNATURE: u32 = 0x0201_4b50;
    const LOCAL_FILE_SIGNATURE: u32 = 0x0403_4b50;

    let document = format!(r#"{{"General":{{"Creator":"{creator}","Title":"Song"}}}}"#);
    let content = document.as_bytes();
    let name = b"chart.lp";

    let mut archive = Vec::new();
    archive.extend_from_slice(&LOCAL_FILE_SIGNATURE.to_le_bytes());
    archive.extend_from_slice(&20u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u32.to_le_bytes());
    archive.extend_from_slice(&(content.len() as u32).to_le_bytes());
    archive.extend_from_slice(&(content.len() as u32).to_le_bytes());
    archive.extend_from_slice(&(name.len() as u16).to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(name);
    archive.extend_from_slice(content);

    let directory_offset = 0u32;
    let mut directory = Vec::new();
    directory.extend_from_slice(&CENTRAL_DIRECTORY_SIGNATURE.to_le_bytes());
    directory.extend_from_slice(&20u16.to_le_bytes());
    directory.extend_from_slice(&20u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u32.to_le_bytes());
    directory.extend_from_slice(&(content.len() as u32).to_le_bytes());
    directory.extend_from_slice(&(content.len() as u32).to_le_bytes());
    directory.extend_from_slice(&(name.len() as u16).to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u32.to_le_bytes());
    directory.extend_from_slice(&directory_offset.to_le_bytes());
    directory.extend_from_slice(name);

    let directory_size = directory.len() as u32;
    let actual_directory_offset = archive.len() as u32;
    archive.extend_from_slice(&directory);

    archive.extend_from_slice(&EOCD_SIGNATURE.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&1u16.to_le_bytes());
    archive.extend_from_slice(&1u16.to_le_bytes());
    archive.extend_from_slice(&directory_size.to_le_bytes());
    archive.extend_from_slice(&actual_directory_offset.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive
}

fn write_local_chart(harness: &Harness, name: &str, creator: &str) {
    let directory = harness.local_root.join("SongPackages").join("Pending");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join(name), build_lpz(creator)).unwrap();
}

#[tokio::test]
async fn charts_list_upload_and_remove() {
    let (base_url, openlist) = spawn_fake_openlist().await;
    openlist.set_files(
        "/SongPackages/Pending",
        vec![json!({
            "name": "song.lpz",
            "size": 128,
            "is_dir": false,
            "modified": "2026-01-02T00:00:00.000Z",
            "type": 0,
        })],
    );

    let harness = harness_with(&base_url, &[], &[]);
    let (token, _) = session(&harness, "Alice", "alice@example.com").await;
    write_local_chart(&harness, "song.lpz", "alice");
    let bearer = auth(&token);

    let mine = get(
        &harness.router,
        "/api/charts/mine",
        &[
            ("authorization", bearer.as_str()),
            ("host", "pan.example.com"),
        ],
    )
    .await;
    assert_eq!(mine.status, StatusCode::OK, "{}", mine.raw_body);
    assert_eq!(mine.body["charts"].as_array().unwrap().len(), 1);
    assert_eq!(mine.body["charts"][0]["name"], "song.lpz");
    assert_eq!(mine.body["charts"][0]["title"], "Song");
    assert_eq!(mine.body["charts"][0]["creator"], "alice");
    assert_eq!(mine.body["charts"][0]["status"], "pending");
    assert_eq!(
        mine.body["charts"][0]["url"],
        "http://pan.example.com/d/SongPackages/Pending/song.lpz"
    );
    assert_eq!(mine.body["skipped"], 0);

    let package = build_lpz("Alice");
    let length = package.len().to_string();
    let upload = put_binary(
        &harness.router,
        "/api/charts/upload?name=fresh.lpz",
        &[
            ("authorization", bearer.as_str()),
            ("content-length", length.as_str()),
        ],
        package,
    )
    .await;
    assert_eq!(upload.status, StatusCode::OK, "{}", upload.raw_body);
    assert_eq!(upload.body["name"], "fresh.lpz");
    assert_eq!(upload.body["path"], "/SongPackages/Pending/fresh.lpz");
    assert_eq!(upload.body["title"], "Song");
    assert_eq!(upload.body["renamed"], false);

    let uploads = openlist.uploads();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].0, "/SongPackages/Pending/fresh.lpz");
    assert_eq!(uploads[0].2, "false");

    openlist.uploads.lock().unwrap().clear();
    openlist.set_files(
        "/SongPackages/Pending",
        vec![
            json!({ "name": "fresh.lpz", "size": 1, "is_dir": false, "type": 0 }),
            json!({ "name": "song.lpz", "size": 1, "is_dir": false, "type": 0 }),
        ],
    );
    let conflict = put_binary(
        &harness.router,
        "/api/charts/upload?name=fresh.lpz",
        &[
            ("authorization", bearer.as_str()),
            (
                "content-length",
                build_lpz("Alice").len().to_string().as_str(),
            ),
        ],
        build_lpz("Alice"),
    )
    .await;
    assert_eq!(conflict.status, StatusCode::OK, "{}", conflict.raw_body);
    assert_eq!(conflict.body["name"], "fresh (1).lpz");
    assert_eq!(conflict.body["renamed"], true);

    let removed = post_json(
        &harness.router,
        "/api/charts/remove",
        &[("authorization", bearer.as_str())],
        json!({ "path": "SongPackages/Pending/song.lpz" }),
    )
    .await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.raw_body);
    assert_eq!(removed.body["path"], "/SongPackages/Pending/song.lpz");

    let outside = post_json(
        &harness.router,
        "/api/charts/remove",
        &[("authorization", bearer.as_str())],
        json!({ "path": "SongPackages/Other/song.lpz" }),
    )
    .await;
    assert_eq!(outside.status, StatusCode::FORBIDDEN);
    assert_eq!(outside.body["message"], "只能删除谱面目录中的文件");

    let not_lpz = post_json(
        &harness.router,
        "/api/charts/remove",
        &[("authorization", bearer.as_str())],
        json!({ "path": "SongPackages/Pending/song.txt" }),
    )
    .await;
    assert_eq!(not_lpz.status, StatusCode::BAD_REQUEST);
    assert_eq!(not_lpz.body["message"], "只能删除 .lpz 文件");
}

#[tokio::test]
async fn charts_reject_foreign_creators() {
    let (base_url, openlist) = spawn_fake_openlist().await;
    openlist.set_files("/SongPackages/Pending", Vec::new());

    let harness = harness_with(&base_url, &[], &[]);
    let (token, _) = session(&harness, "Alice", "alice@example.com").await;
    let bearer = auth(&token);

    let package = build_lpz("Bob");
    let length = package.len().to_string();
    let upload = put_binary(
        &harness.router,
        "/api/charts/upload?name=bob.lpz",
        &[
            ("authorization", bearer.as_str()),
            ("content-length", length.as_str()),
        ],
        package,
    )
    .await;
    assert_eq!(upload.status, StatusCode::FORBIDDEN, "{}", upload.raw_body);
    assert_eq!(upload.body["error"], "creator_mismatch");

    let broken = put_binary(
        &harness.router,
        "/api/charts/upload?name=broken.lpz",
        &[("authorization", bearer.as_str()), ("content-length", "4")],
        b"junk".to_vec(),
    )
    .await;
    assert_eq!(
        broken.status,
        StatusCode::BAD_REQUEST,
        "{}",
        broken.raw_body
    );
    assert_eq!(broken.body["error"], "invalid_chart_package");
    assert!(broken.body["message"]
        .as_str()
        .unwrap()
        .starts_with("无法读取 chart.lp："));
}

#[tokio::test]
async fn admin_user_management_flow() {
    let harness = harness_with("http://127.0.0.1:1", &["admin@example.com"], &[]);
    let (admin_token, admin_id) = session(&harness, "adminuser", "admin@example.com").await;
    let (user_token, user_id) = session(&harness, "bob", "bob@example.com").await;
    let admin = auth(&admin_token);

    let list = get(
        &harness.router,
        "/api/admin/users?q=bob",
        &[("authorization", admin.as_str())],
    )
    .await;
    assert_eq!(list.status, StatusCode::OK, "{}", list.raw_body);
    assert_eq!(list.body["total"], 1);
    assert_eq!(list.body["users"][0]["username"], "bob");
    assert_eq!(list.body["page"], 1);
    assert_eq!(list.body["perPage"], 50);

    let bad_role = get(
        &harness.router,
        "/api/admin/users?role=guest",
        &[("authorization", admin.as_str())],
    )
    .await;
    assert_eq!(bad_role.status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_role.body["error"], "invalid_role");

    let self_ban = request(
        &harness.router,
        Method::PATCH,
        &format!("/api/admin/users/{admin_id}/ban"),
        &[("authorization", admin.as_str())],
        Some(json!({ "durationDays": 1 })),
    )
    .await;
    assert_eq!(self_ban.status, StatusCode::FORBIDDEN);
    assert_eq!(
        self_ban.body["message"],
        "you cannot modify your own account"
    );

    let banned = request(
        &harness.router,
        Method::PATCH,
        &format!("/api/admin/users/{user_id}/ban"),
        &[("authorization", admin.as_str())],
        Some(json!({ "durationDays": 1 })),
    )
    .await;
    assert_eq!(banned.status, StatusCode::OK, "{}", banned.raw_body);
    assert_eq!(banned.body["user"]["status"], "disabled");
    assert!(banned.body["user"]["bannedUntil"].is_string());

    let bad_duration = request(
        &harness.router,
        Method::PATCH,
        &format!("/api/admin/users/{user_id}/ban"),
        &[("authorization", admin.as_str())],
        Some(json!({ "durationDays": 0 })),
    )
    .await;
    assert_eq!(bad_duration.status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_duration.body["error"], "invalid_duration");

    let login = post_json(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "bob@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(login.status, StatusCode::FORBIDDEN);
    assert_eq!(login.body["error"], "account_banned");

    let blocked = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", auth(&user_token).as_str())],
    )
    .await;
    assert_eq!(blocked.status, StatusCode::UNAUTHORIZED);

    let unbanned = request(
        &harness.router,
        Method::PATCH,
        &format!("/api/admin/users/{user_id}/unban"),
        &[("authorization", admin.as_str())],
        None,
    )
    .await;
    assert_eq!(unbanned.status, StatusCode::OK, "{}", unbanned.raw_body);
    assert_eq!(unbanned.body["user"]["status"], "active");
    assert!(unbanned.body["user"]["bannedUntil"].is_null());

    let renamed = request(
        &harness.router,
        Method::PATCH,
        &format!("/api/admin/users/{user_id}/profile"),
        &[("authorization", admin.as_str())],
        Some(json!({ "username": "bobby", "password": "newpassword123" })),
    )
    .await;
    assert_eq!(renamed.status, StatusCode::OK, "{}", renamed.raw_body);
    assert_eq!(renamed.body["user"]["username"], "bobby");

    let relogin = post_json(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "bob@example.com", "password": "newpassword123" }),
    )
    .await;
    assert_eq!(relogin.status, StatusCode::OK, "{}", relogin.raw_body);

    let deleted = request(
        &harness.router,
        Method::DELETE,
        &format!("/api/admin/users/{user_id}"),
        &[("authorization", admin.as_str())],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.raw_body);
    assert_eq!(deleted.body["ok"], true);

    let after = get(
        &harness.router,
        "/api/admin/users?q=bobby",
        &[("authorization", admin.as_str())],
    )
    .await;
    assert_eq!(after.body["total"], 0);

    let user_without_key = get(
        &harness.router,
        "/api/admin/users",
        &[("authorization", auth(&user_token).as_str())],
    )
    .await;
    assert_eq!(user_without_key.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn superadmin_roles_and_maintenance() {
    let harness = harness_with("http://127.0.0.1:1", &[], &["root@example.com"]);
    let (root_token, root_id) = session(&harness, "root", "root@example.com").await;
    let (user_token, user_id) = session(&harness, "bob", "bob@example.com").await;
    let (carol_token, _) = session(&harness, "carol", "carol@example.com").await;
    let root = auth(&root_token);

    let list = get(
        &harness.router,
        "/api/superadmin/users",
        &[("authorization", root.as_str())],
    )
    .await;
    assert_eq!(list.status, StatusCode::OK, "{}", list.raw_body);
    assert_eq!(list.body["total"], 3);
    assert_eq!(list.body["users"][0]["username"], "bob");
    assert_eq!(list.body["users"][2]["role"], "superadmin");

    let promoted = request(
        &harness.router,
        Method::PATCH,
        &format!("/api/superadmin/users/{user_id}/role"),
        &[("authorization", root.as_str())],
        Some(json!({ "role": "reviewer" })),
    )
    .await;
    assert_eq!(promoted.status, StatusCode::OK, "{}", promoted.raw_body);
    assert_eq!(promoted.body["user"]["role"], "reviewer");

    let self_change = request(
        &harness.router,
        Method::PATCH,
        &format!("/api/superadmin/users/{root_id}/role"),
        &[("authorization", root.as_str())],
        Some(json!({ "role": "admin" })),
    )
    .await;
    assert_eq!(self_change.status, StatusCode::FORBIDDEN);
    assert_eq!(
        self_change.body["message"],
        "you cannot change your own role"
    );

    let state = get(
        &harness.router,
        "/api/superadmin/service-state",
        &[("authorization", root.as_str())],
    )
    .await;
    assert_eq!(state.status, StatusCode::OK, "{}", state.raw_body);
    assert_eq!(state.body["mode"], "running");
    assert!(state.body["updatedAt"].is_null());

    let maintenance = request(
        &harness.router,
        Method::PUT,
        "/api/superadmin/service-state",
        &[("authorization", root.as_str())],
        Some(json!({ "mode": "maintenance" })),
    )
    .await;
    assert_eq!(
        maintenance.status,
        StatusCode::OK,
        "{}",
        maintenance.raw_body
    );
    assert_eq!(maintenance.body["mode"], "maintenance");
    assert!(maintenance.body["updatedAt"].is_string());

    let invalid = request(
        &harness.router,
        Method::PUT,
        "/api/superadmin/service-state",
        &[("authorization", root.as_str())],
        Some(json!({ "mode": "paused" })),
    )
    .await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid.body["error"], "invalid_service_mode");

    let user_blocked = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", auth(&carol_token).as_str())],
    )
    .await;
    assert_eq!(user_blocked.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(user_blocked.body["error"], "service_maintenance");

    let reviewer_allowed = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", auth(&user_token).as_str())],
    )
    .await;
    assert_eq!(
        reviewer_allowed.status,
        StatusCode::OK,
        "{}",
        reviewer_allowed.raw_body
    );

    let root_allowed = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", root.as_str())],
    )
    .await;
    assert_eq!(
        root_allowed.status,
        StatusCode::OK,
        "{}",
        root_allowed.raw_body
    );

    let reset = request(
        &harness.router,
        Method::PUT,
        "/api/superadmin/service-state",
        &[("authorization", root.as_str())],
        Some(json!({ "mode": "running" })),
    )
    .await;
    assert_eq!(reset.status, StatusCode::OK);
}

#[tokio::test]
async fn admin_mail_lifecycle() {
    let harness = harness_with("http://127.0.0.1:1", &["admin@example.com"], &[]);
    let (admin_token, _) = session(&harness, "adminuser", "admin@example.com").await;
    let (user_token, user_id) = session(&harness, "bob", "bob@example.com").await;
    let admin = auth(&admin_token);

    let created = post_json(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", admin.as_str())],
        json!({
            "title": "Maintenance",
            "sender": "system",
            "content": "Tonight",
            "pinned": true,
        }),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.raw_body);
    let mail_id = created.body["mail"]["id"].as_str().unwrap().to_string();
    assert_eq!(created.body["mail"]["audience"], "all");
    assert_eq!(created.body["mail"]["pinned"], true);
    assert!(created.body["mail"]["recipients"]
        .as_array()
        .unwrap()
        .is_empty());

    let listed = get(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", admin.as_str())],
    )
    .await;
    assert_eq!(listed.status, StatusCode::OK, "{}", listed.raw_body);
    assert_eq!(listed.body["mails"].as_array().unwrap().len(), 1);
    assert_eq!(listed.body["mails"][0]["title"], "Maintenance");

    let user_mails = get(
        &harness.router,
        "/api/mails",
        &[
            ("x-api-key", API_KEY),
            ("authorization", auth(&user_token).as_str()),
        ],
    )
    .await;
    assert_eq!(user_mails.status, StatusCode::OK, "{}", user_mails.raw_body);
    assert_eq!(user_mails.body["mails"][0]["title"], "Maintenance");
    assert_eq!(user_mails.body["mails"][0]["read"], false);

    let targeted = post_json(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", admin.as_str())],
        json!({
            "title": "Direct",
            "sender": "system",
            "content": "Hi",
            "audience": "users",
            "recipients": ["bob"],
        }),
    )
    .await;
    assert_eq!(
        targeted.status,
        StatusCode::CREATED,
        "{}",
        targeted.raw_body
    );
    assert_eq!(targeted.body["mail"]["recipients"][0]["username"], "bob");
    assert_eq!(targeted.body["mail"]["recipients"][0]["id"], user_id);

    let unknown = post_json(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", admin.as_str())],
        json!({
            "title": "Direct",
            "sender": "system",
            "content": "Hi",
            "audience": "users",
            "recipients": ["missing-user"],
        }),
    )
    .await;
    assert_eq!(
        unknown.status,
        StatusCode::BAD_REQUEST,
        "{}",
        unknown.raw_body
    );
    assert_eq!(unknown.body["error"], "unknown_recipient");
    assert_eq!(unknown.body["recipient"], "missing-user");

    let updated = request(
        &harness.router,
        Method::PATCH,
        &format!("/api/admin/mails/{mail_id}"),
        &[("authorization", admin.as_str())],
        Some(json!({ "title": "Updated" })),
    )
    .await;
    assert_eq!(updated.status, StatusCode::OK, "{}", updated.raw_body);
    assert_eq!(updated.body["mail"]["title"], "Updated");

    let empty_update = request(
        &harness.router,
        Method::PATCH,
        &format!("/api/admin/mails/{mail_id}"),
        &[("authorization", admin.as_str())],
        Some(json!({})),
    )
    .await;
    assert_eq!(empty_update.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        empty_update.body["message"],
        "at least one of title, content, sender or pinned is required"
    );

    let no_cross_write = post_json(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", auth(&user_token).as_str())],
        json!({ "title": "Nope", "sender": "x", "content": "y" }),
    )
    .await;
    assert_eq!(no_cross_write.status, StatusCode::UNAUTHORIZED);

    let deleted = request(
        &harness.router,
        Method::DELETE,
        &format!("/api/admin/mails/{mail_id}"),
        &[("authorization", admin.as_str())],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.raw_body);

    let after = get(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", admin.as_str())],
    )
    .await;
    assert_eq!(after.body["mails"].as_array().unwrap().len(), 1);

    let missing = request(
        &harness.router,
        Method::DELETE,
        "/api/admin/mails/does-not-exist",
        &[("authorization", admin.as_str())],
        None,
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
    assert_eq!(missing.body["error"], "mail_not_found");

    let admin_key = get(
        &harness.router,
        "/api/admin/mails",
        &[("x-api-key", API_KEY)],
    )
    .await;
    assert_eq!(admin_key.status, StatusCode::UNAUTHORIZED);
}
