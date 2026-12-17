mod common;

use axum::http::StatusCode;
use serde_json::{json, Value};

use common::*;

const HELLO_SHA256: &str = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";

fn download_files() -> Vec<Value> {
    vec![
        json!({
            "name": "b.zip",
            "size": 20,
            "is_dir": false,
            "modified": "2026-01-02T00:00:00Z",
            "sign": "sig+/=",
        }),
        json!({
            "name": "a b#1.zip",
            "size": 10,
            "is_dir": false,
            "modified": "2026-01-01T00:00:00Z",
        }),
        json!({ "name": "subdir", "size": 0, "is_dir": true }),
    ]
}

#[tokio::test]
async fn download_returns_sorted_links_with_signature() {
    let server = spawn_openlist_server(download_files(), Some("static-token".into())).await;
    let harness = Harness::new(HarnessOptions {
        openlist_base_url: server,
        ..HarnessOptions::default()
    });

    let response = get(
        &harness.router,
        "/api/download?module=sympathy",
        &[
            ("x-api-key", API_KEY),
            ("host", "api.example.com"),
            ("x-forwarded-proto", "https"),
        ],
    )
    .await;

    assert_eq!(response.status, StatusCode::OK, "{}", response.raw_body);
    assert_eq!(response.headers.get("cache-control").unwrap(), "no-store");
    assert_eq!(response.body["module"], "sympathy");
    let files = response.body["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files[0]["name"], "a b#1.zip");
    assert_eq!(files[1]["name"], "b.zip");
    assert_eq!(files[0]["path"], "SongPackages/Sympathy/a b#1.zip");
    assert_eq!(files[0]["size"], 10);
    assert_eq!(files[0]["modified"], "2026-01-01T00:00:00Z");
    assert_eq!(
        files[0]["url"],
        "https://api.example.com/d/SongPackages/Sympathy/a%20b%231.zip"
    );
    assert_eq!(
        files[1]["url"],
        "https://api.example.com/d/SongPackages/Sympathy/b.zip?sign=sig%2B%2F%3D"
    );
}

#[tokio::test]
async fn openlist_public_url_overrides_the_request_origin() {
    let server = spawn_openlist_server(
        vec![json!({ "name": "a.zip", "size": 1, "is_dir": false })],
        Some("static-token".into()),
    )
    .await;
    let harness = Harness::new(HarnessOptions {
        openlist_base_url: server,
        public_url: Some("https://pan.example.com".to_string()),
        ..HarnessOptions::default()
    });

    let response = get(
        &harness.router,
        "/api/download?module=sympathy",
        &[
            ("x-api-key", API_KEY),
            ("host", "api.example.com"),
            ("x-forwarded-proto", "https"),
        ],
    )
    .await;

    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(
        response.body["files"][0]["url"],
        "https://pan.example.com/d/SongPackages/Sympathy/a.zip"
    );
}

#[tokio::test]
async fn download_accepts_authorization_bearer_with_the_api_key() {
    let server = spawn_openlist_server(vec![], Some("static-token".into())).await;
    let harness = Harness::new(HarnessOptions {
        openlist_base_url: server,
        ..HarnessOptions::default()
    });

    let bearer = format!("Bearer {API_KEY}");
    let response = get(
        &harness.router,
        "/api/download?module=sympathy",
        &[("authorization", bearer.as_str())],
    )
    .await;

    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body, json!({ "module": "sympathy", "files": [] }));
}

#[tokio::test]
async fn missing_or_unknown_modules_return_400_with_valid_values() {
    let harness = Harness::new(HarnessOptions::default());

    let missing = get(&harness.router, "/api/download", &[("x-api-key", API_KEY)]).await;
    assert_eq!(missing.status, StatusCode::BAD_REQUEST);
    assert_eq!(missing.body["error"], "invalid_module");
    assert!(missing.body["message"]
        .as_str()
        .unwrap()
        .contains("module is required"));

    let invalid = get(
        &harness.router,
        "/api/sha256?module=other",
        &[("x-api-key", API_KEY)],
    )
    .await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    assert!(invalid.body["message"]
        .as_str()
        .unwrap()
        .contains("valid values: sympathy"));
}

#[tokio::test]
async fn sha256_prefers_openlist_hashes_and_persists_them() {
    let server = spawn_openlist_server(
        vec![json!({
            "name": "a.zip",
            "size": 11,
            "is_dir": false,
            "modified": "2026-01-01T00:00:00Z",
            "hash_info": { "sha256": HELLO_SHA256.to_uppercase() },
        })],
        Some("static-token".into()),
    )
    .await;
    let harness = Harness::new(HarnessOptions {
        openlist_base_url: server,
        ..HarnessOptions::default()
    });

    let response = get(
        &harness.router,
        "/api/sha256?module=sympathy",
        &[("x-api-key", API_KEY)],
    )
    .await;

    assert_eq!(response.status, StatusCode::OK, "{}", response.raw_body);
    assert_eq!(response.body["module"], "sympathy");
    assert_eq!(response.body["files"][0]["name"], "a.zip");
    assert_eq!(
        response.body["files"][0]["path"],
        "SongPackages/Sympathy/a.zip"
    );
    assert_eq!(response.body["files"][0]["sha256"], HELLO_SHA256);

    let persisted: Value = serde_json::from_str(
        &std::fs::read_to_string(&harness.cache_path).expect("hash cache file"),
    )
    .unwrap();
    assert_eq!(persisted["version"], 1);
    assert_eq!(
        persisted["entries"]["/SongPackages/Sympathy/a.zip"]["sha256"],
        HELLO_SHA256
    );
}

#[tokio::test]
async fn sha256_falls_back_to_the_local_file_and_reuses_the_cache() {
    let server = spawn_openlist_server(
        vec![json!({
            "name": "a.zip",
            "size": 11,
            "is_dir": false,
            "modified": "2026-01-01T00:00:00Z",
        })],
        Some("static-token".into()),
    )
    .await;
    let harness = Harness::new(HarnessOptions {
        openlist_base_url: server,
        ..HarnessOptions::default()
    });

    let module_directory = harness.local_root.join("SongPackages").join("Sympathy");
    std::fs::create_dir_all(&module_directory).unwrap();
    let file_path = module_directory.join("a.zip");
    std::fs::write(&file_path, "hello world").unwrap();

    let first = get(
        &harness.router,
        "/api/sha256?module=sympathy",
        &[("x-api-key", API_KEY)],
    )
    .await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.raw_body);
    assert_eq!(first.body["files"][0]["sha256"], HELLO_SHA256);

    std::fs::remove_file(&file_path).unwrap();
    let second = get(
        &harness.router,
        "/api/sha256?module=sympathy",
        &[("x-api-key", API_KEY)],
    )
    .await;
    assert_eq!(second.status, StatusCode::OK, "{}", second.raw_body);
    assert_eq!(second.body["files"][0]["sha256"], HELLO_SHA256);
}

#[tokio::test]
async fn sha256_returns_502_when_the_file_cannot_be_read() {
    let server = spawn_openlist_server(
        vec![json!({
            "name": "missing.zip",
            "size": 11,
            "is_dir": false,
            "modified": "2026-01-01T00:00:00Z",
        })],
        Some("static-token".into()),
    )
    .await;
    let harness = Harness::new(HarnessOptions {
        openlist_base_url: server,
        ..HarnessOptions::default()
    });

    let response = get(
        &harness.router,
        "/api/sha256?module=sympathy",
        &[("x-api-key", API_KEY)],
    )
    .await;

    assert_eq!(response.status, StatusCode::BAD_GATEWAY);
    assert_eq!(response.body["error"], "hash_failed");
    assert!(response.body["message"]
        .as_str()
        .unwrap()
        .contains("missing.zip"));
}
