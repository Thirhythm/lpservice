use std::collections::HashMap;

use axum::extract::{Extension, Query, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post, put};
use axum::Router;
use serde_json::json;

use crate::cloud::{
    CloudAccess, CloudError, CloudListParams, CloudSearchParams, CloudUploadParams,
    FULL_CLOUD_ACCESS, REVIEWER_CLOUD_ACCESS,
};
use crate::error::ApiError;
use crate::http::auth::AccountContext;
use crate::http::body::JsonBody;
use crate::http::{json_response, to_value};
use crate::request_url::resolve_download_base;
use crate::roles::AccountRole;
use crate::state::AppState;

pub fn reviewer_router() -> Router<AppState> {
    Router::new()
        .route("/api/admin/cloud/list", get(list))
        .route("/api/admin/cloud/info", get(info))
        .route("/api/admin/cloud/dirs", get(dirs))
        .route("/api/admin/cloud/search", get(search))
        .route("/api/admin/cloud/rename", post(rename))
        .route("/api/admin/cloud/move", post(move_entries))
        .route("/api/admin/cloud/remove", post(remove))
}

pub fn admin_router() -> Router<AppState> {
    Router::new()
        .route("/api/admin/cloud/mkdir", post(make_directory))
        .route("/api/admin/cloud/copy", post(copy))
        .route("/api/admin/cloud/upload", put(upload))
}

async fn list(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let params = CloudListParams {
        path: query_string(&query, "path"),
        page: query_integer(&query, "page", 1, "page")?,
        per_page: query_integer(&query, "perPage", 100, "perPage")?,
        refresh: query_boolean(&query, "refresh", false, "refresh")?,
    };
    let site_url = resolve_download_base(&headers, state.config.openlist.public_url.as_deref());
    let result = state
        .cloud
        .list(&params, cloud_access(&context), &site_url)
        .await?;

    Ok(json_response(
        StatusCode::OK,
        json!({
            "path": result.path,
            "files": to_value(&result.files)?,
            "total": result.total,
            "write": result.write,
            "provider": result.provider,
        }),
    ))
}

async fn info(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let site_url = resolve_download_base(&headers, state.config.openlist.public_url.as_deref());
    let entry = state
        .cloud
        .info(
            query_string(&query, "path").as_deref(),
            cloud_access(&context),
            &site_url,
        )
        .await?;

    Ok(json_response(
        StatusCode::OK,
        json!({ "file": to_value(&entry)? }),
    ))
}

async fn dirs(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let result = state
        .cloud
        .directories(
            query_string(&query, "path").as_deref(),
            cloud_access(&context),
        )
        .await?;

    Ok(json_response(
        StatusCode::OK,
        json!({
            "path": result.path,
            "dirs": to_value(&result.dirs)?,
        }),
    ))
}

async fn search(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let params = CloudSearchParams {
        parent: query_string(&query, "parent"),
        keywords: query_string(&query, "q"),
        scope: query_scope(&query)?,
        page: query_integer(&query, "page", 1, "page")?,
        per_page: query_integer(&query, "perPage", 30, "perPage")?,
    };
    let result = state.cloud.search(&params, cloud_access(&context)).await?;

    Ok(json_response(
        StatusCode::OK,
        json!({
            "files": to_value(&result.files)?,
            "total": result.total,
        }),
    ))
}

async fn make_directory(
    State(state): State<AppState>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let path = state.cloud.make_directory(&body).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "ok": true, "path": path }),
    ))
}

async fn rename(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let path = state.cloud.rename(&body, cloud_access(&context)).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "ok": true, "path": path }),
    ))
}

async fn move_entries(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let count = state
        .cloud
        .move_entries(&body, cloud_access(&context))
        .await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "ok": true, "count": count }),
    ))
}

async fn copy(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let count = state
        .cloud
        .copy_entries(&body, cloud_access(&context))
        .await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "ok": true, "count": count }),
    ))
}

async fn remove(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let count = state.cloud.remove(&body, cloud_access(&context)).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "ok": true, "count": count }),
    ))
}

async fn upload(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Result<Response, ApiError> {
    ensure_binary_upload(request.headers())?;
    let params = CloudUploadParams {
        path: query_string(&query, "path"),
        overwrite: query_boolean(&query, "overwrite", false, "overwrite")?,
        length: parse_content_length(request.headers())?,
        sha256: request
            .headers()
            .get("x-file-sha256")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string),
    };
    let body = request.into_body();
    let result = state.cloud.upload(params, body).await?;

    Ok(json_response(
        StatusCode::OK,
        json!({ "ok": true, "path": result.path, "size": result.size }),
    ))
}

fn cloud_access(context: &AccountContext) -> CloudAccess {
    if context.user.role == AccountRole::Reviewer {
        REVIEWER_CLOUD_ACCESS
    } else {
        FULL_CLOUD_ACCESS
    }
}

fn ensure_binary_upload(headers: &HeaderMap) -> Result<(), ApiError> {
    let Some(value) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    else {
        return Ok(());
    };
    let media = value
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if media == "application/json" || media == "text/plain" {
        return Err(ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "upload body must be raw binary data (Content-Type: application/octet-stream)",
        ));
    }
    Ok(())
}

fn parse_content_length(headers: &HeaderMap) -> Result<Option<i64>, ApiError> {
    let Some(raw) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
    else {
        return Err(
            CloudError::new(411, "length_required", "Content-Length header is required").into(),
        );
    };
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(
            CloudError::new(411, "length_required", "Content-Length header is required").into(),
        );
    }
    match raw.parse::<i64>() {
        Ok(length) => Ok(Some(length)),
        Err(_) => {
            Err(CloudError::new(400, "invalid_input", "Content-Length header is invalid").into())
        }
    }
}

fn query_string(query: &HashMap<String, String>, key: &str) -> Option<String> {
    query.get(key).cloned()
}

fn query_integer(
    query: &HashMap<String, String>,
    key: &str,
    fallback: i64,
    field: &str,
) -> Result<i64, ApiError> {
    let Some(raw) = query.get(key) else {
        return Ok(fallback);
    };
    if raw.is_empty() {
        return Ok(fallback);
    }
    match raw.parse::<i64>() {
        Ok(value) if value.unsigned_abs() <= 9_007_199_254_740_991 => Ok(value),
        _ => {
            Err(CloudError::new(400, "invalid_input", format!("{field} must be an integer")).into())
        }
    }
}

fn query_scope(query: &HashMap<String, String>) -> Result<u8, ApiError> {
    match query.get("scope").map(String::as_str) {
        None | Some("") | Some("0") | Some("folder") => Ok(0),
        Some("1") | Some("recursive") => Ok(1),
        Some(_) => {
            Err(CloudError::new(400, "invalid_input", "scope must be folder or recursive").into())
        }
    }
}

fn query_boolean(
    query: &HashMap<String, String>,
    key: &str,
    fallback: bool,
    field: &str,
) -> Result<bool, ApiError> {
    match query.get(key).map(String::as_str) {
        None | Some("") => Ok(fallback),
        Some("true") | Some("1") => Ok(true),
        Some("false") | Some("0") => Ok(false),
        Some(_) => Err(CloudError::new(
            400,
            "invalid_input",
            format!("{field} must be true or false"),
        )
        .into()),
    }
}
