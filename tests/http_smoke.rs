use std::collections::HashSet;
use std::path::PathBuf;

use axum::body::Body;
use axum::http::{header, HeaderMap, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use tower::ServiceExt;

use lpservice::config::{AccountsConfig, CloudConfig, Config, OpenListConfig};
use lpservice::http::build_router;
use lpservice::state::AppState;

fn test_config() -> Config {
    Config {
        port: 3000,
        host: "127.0.0.1".to_string(),
        api_key: "k".repeat(32),
        openlist: OpenListConfig {
            base_url: "https://pan.example.com".to_string(),
            username: None,
            password: None,
            token: Some("token".to_string()),
            base_path: "/".to_string(),
            local_root: PathBuf::from("/home/user000/openlist"),
            timeout_ms: 15_000,
            public_url: None,
        },
        accounts: AccountsConfig {
            db_path: PathBuf::from(":memory:"),
            admin_emails: HashSet::new(),
            super_admin_emails: HashSet::new(),
            token_ttl_days: 30,
        },
        cloud: CloudConfig {
            upload_max_bytes: 1024,
            task_timeout_ms: 1_000,
        },
        mail: None,
        hash_cache_path: PathBuf::from("hash-cache.json"),
        sha256_concurrency: 2,
    }
}

fn test_router() -> Router {
    build_router(AppState::new(test_config()).expect("state"))
}

struct ResponseSnapshot {
    status: StatusCode,
    headers: HeaderMap,
    body: String,
}

async fn call(router: Router, path: &str, headers: &[(&str, &str)]) -> ResponseSnapshot {
    let mut request = Request::builder().uri(path).method("GET");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = router
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    ResponseSnapshot {
        status,
        headers,
        body: String::from_utf8_lossy(&bytes).to_string(),
    }
}

#[tokio::test]
async fn healthz_reports_ok() {
    let response = call(test_router(), "/healthz", &[]).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body, r#"{"status":"ok"}"#);
    assert_eq!(
        response.headers.get(header::CONTENT_TYPE).unwrap(),
        "application/json"
    );
}

#[tokio::test]
async fn dashboard_serves_embedded_index_and_assets() {
    let index = call(test_router(), "/dashboard", &[]).await;
    assert_eq!(index.status, StatusCode::OK);
    assert_eq!(
        index.headers.get(header::CONTENT_TYPE).unwrap(),
        "text/html; charset=utf-8"
    );
    assert_eq!(index.headers.get(header::X_FRAME_OPTIONS).unwrap(), "DENY");
    assert_eq!(
        index.headers.get(header::CACHE_CONTROL).unwrap(),
        "no-cache"
    );
    assert!(index
        .headers
        .get(header::CONTENT_SECURITY_POLICY)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("frame-ancestors 'none'"));
    assert!(index.body.contains("LuoPulse Adornment Console"));

    let trailing = call(test_router(), "/dashboard/", &[]).await;
    assert_eq!(trailing.status, StatusCode::OK);
    assert_eq!(trailing.body, index.body);

    let script = call(test_router(), "/dashboard/app.js", &[]).await;
    assert_eq!(script.status, StatusCode::OK);
    assert_eq!(
        script.headers.get(header::CONTENT_TYPE).unwrap(),
        "text/javascript; charset=utf-8"
    );

    let nested = call(test_router(), "/dashboard/views/account.js", &[]).await;
    assert_eq!(nested.status, StatusCode::OK);
}

#[tokio::test]
async fn dashboard_returns_plain_text_404_for_unknown_files() {
    let response = call(test_router(), "/dashboard/missing.js", &[]).await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
    assert_eq!(response.body, "not found");
    assert_eq!(
        response.headers.get(header::CONTENT_TYPE).unwrap(),
        "text/plain; charset=utf-8"
    );
    assert_eq!(
        response.headers.get(header::CACHE_CONTROL).unwrap(),
        "no-cache"
    );
}

#[tokio::test]
async fn api_requires_api_key() {
    let response = call(test_router(), "/api/account/me", &[]).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        response.headers.get(header::WWW_AUTHENTICATE).unwrap(),
        "Bearer realm=\"lpservice\""
    );
    assert!(response.body.contains(r#""error":"unauthorized""#));
}

#[tokio::test]
async fn api_accepts_api_key_and_bearer_token() {
    let api_key = "k".repeat(32);
    let direct = call(
        test_router(),
        "/api/does-not-exist",
        &[("x-api-key", &api_key)],
    )
    .await;
    assert_ne!(direct.status, StatusCode::UNAUTHORIZED);
    assert_eq!(direct.status, StatusCode::NOT_FOUND);

    let bearer = format!("Bearer {api_key}");
    let via_header = call(
        test_router(),
        "/api/does-not-exist",
        &[("authorization", &bearer)],
    )
    .await;
    assert_ne!(via_header.status, StatusCode::UNAUTHORIZED);
    assert_eq!(via_header.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn strict_api_key_paths_use_their_own_guard() {
    // /api/download enforces the key inside its own guard, not the global one.
    let response = call(test_router(), "/api/download", &[]).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        response.headers.get(header::WWW_AUTHENTICATE).unwrap(),
        "Bearer realm=\"lpservice\""
    );

    let session_only = call(
        test_router(),
        "/api/download",
        &[("authorization", "Bearer session-token-0123456789")],
    )
    .await;
    assert_eq!(session_only.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        session_only.headers.get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );
}

#[tokio::test]
async fn public_account_paths_skip_the_api_key() {
    let response = call(test_router(), "/api/account/login", &[]).await;
    assert_ne!(response.status, StatusCode::UNAUTHORIZED);
}
