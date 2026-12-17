use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use lpservice::config::OpenListConfig;
use lpservice::openlist::OpenListClient;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Paginate,
    Relogin,
    StaticTokenExpired,
    NotFound,
}

#[derive(Clone)]
struct Context {
    mode: Mode,
    logins: Arc<AtomicUsize>,
    lists: Arc<AtomicUsize>,
}

async fn login(State(context): State<Context>, Json(body): Json<Value>) -> Response {
    let attempt = context.logins.fetch_add(1, Ordering::SeqCst) + 1;
    if context.mode == Mode::Paginate {
        assert_eq!(body["username"], "admin");
        assert_eq!(body["password"], "secret");
    }
    let token = match context.mode {
        Mode::Relogin => {
            if attempt == 1 {
                "token-1"
            } else {
                "token-2"
            }
        }
        Mode::NotFound => "token",
        _ => "token-1",
    };
    Json(json!({
        "code": 200,
        "message": "success",
        "data": { "token": token },
    }))
    .into_response()
}

async fn settings() -> Response {
    Json(json!({
        "code": 200,
        "message": "success",
        "data": { "site_url": "https://pan.example.com/" },
    }))
    .into_response()
}

async fn list(
    State(context): State<Context>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    context.lists.fetch_add(1, Ordering::SeqCst);
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");

    match context.mode {
        Mode::Paginate => {
            assert_eq!(body["path"], "/SongPackages/Sympathy");
            assert_eq!(body["per_page"], 100);
            let page = body["page"].as_u64().unwrap_or(0);
            if page == 1 {
                let content: Vec<Value> = (0..100)
                    .map(|index| {
                        json!({
                            "name": format!("f{index}.zip"),
                            "size": 1,
                            "is_dir": false,
                            "modified": "2026-01-01T00:00:00Z",
                        })
                    })
                    .collect();
                Json(json!({
                    "code": 200,
                    "message": "success",
                    "data": { "content": content, "total": 101 },
                }))
                .into_response()
            } else {
                Json(json!({
                    "code": 200,
                    "message": "success",
                    "data": {
                        "content": [{ "name": "last.zip", "size": 1, "is_dir": false }],
                        "total": 101,
                    },
                }))
                .into_response()
            }
        }
        Mode::Relogin => {
            if authorization == "token-1" {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": 401, "message": "token expired" })),
                )
                    .into_response();
            }
            assert_eq!(authorization, "token-2");
            Json(json!({
                "code": 200,
                "message": "success",
                "data": {
                    "content": [{ "name": "a.zip", "size": 3, "is_dir": false }],
                    "total": 1,
                },
            }))
            .into_response()
        }
        Mode::StaticTokenExpired => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "code": 401, "message": "token expired" })),
        )
            .into_response(),
        Mode::NotFound => (
            StatusCode::NOT_FOUND,
            Json(json!({ "code": 404, "message": "object not found" })),
        )
            .into_response(),
    }
}

async fn spawn(mode: Mode) -> (String, Context) {
    let context = Context {
        mode,
        logins: Arc::new(AtomicUsize::new(0)),
        lists: Arc::new(AtomicUsize::new(0)),
    };
    let app = Router::new()
        .route("/api/auth/login", post(login))
        .route("/api/public/settings", get(settings))
        .route("/api/fs/list", post(list))
        .with_state(context.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{address}"), context)
}

fn config(base_url: &str, token: Option<&str>) -> OpenListConfig {
    OpenListConfig {
        base_url: base_url.to_string(),
        username: if token.is_some() {
            None
        } else {
            Some("admin".to_string())
        },
        password: if token.is_some() {
            None
        } else {
            Some("secret".to_string())
        },
        token: token.map(str::to_string),
        base_path: "/".to_string(),
        local_root: std::path::PathBuf::from("/tmp/openlist"),
        timeout_ms: 5_000,
        public_url: None,
    }
}

#[tokio::test]
async fn list_files_paginates_logs_in_and_reads_site_url() {
    let (base_url, context) = spawn(Mode::Paginate).await;
    let client = OpenListClient::new(config(&base_url, None));

    let files = client
        .list_files("/SongPackages/Sympathy")
        .await
        .expect("list files");
    assert_eq!(files.len(), 101);
    assert_eq!(files[100].name, "last.zip");
    assert_eq!(context.lists.load(Ordering::SeqCst), 2);
    assert_eq!(context.logins.load(Ordering::SeqCst), 1);
    assert_eq!(client.get_site_url().await, "https://pan.example.com");
}

#[tokio::test]
async fn list_files_relogs_in_when_the_token_expires() {
    let (base_url, context) = spawn(Mode::Relogin).await;
    let client = OpenListClient::new(config(&base_url, None));

    let files = client
        .list_files("/SongPackages/Sympathy")
        .await
        .expect("list files");
    assert_eq!(files.len(), 1);
    assert_eq!(context.logins.load(Ordering::SeqCst), 2);
    assert_eq!(context.lists.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn static_tokens_skip_login_and_map_expiry_to_502() {
    let (base_url, context) = spawn(Mode::StaticTokenExpired).await;
    let client = OpenListClient::new(config(&base_url, Some("static-token")));

    let error = client
        .list_files("/SongPackages/Sympathy")
        .await
        .unwrap_err();
    assert_eq!(error.status, 502);
    assert!(error.message.contains("token expired"), "{}", error.message);
    assert_eq!(context.logins.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn missing_openlist_paths_map_to_404() {
    let (base_url, _context) = spawn(Mode::NotFound).await;
    let client = OpenListClient::new(config(&base_url, None));

    let error = client.list_files("/missing").await.unwrap_err();
    assert_eq!(error.status, 404);
    assert!(
        error.message.contains("object not found"),
        "{}",
        error.message
    );
}
