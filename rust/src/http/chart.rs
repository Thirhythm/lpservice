use std::collections::HashMap;

use axum::extract::{Extension, Query, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post, put};
use axum::Router;
use serde_json::json;

use crate::charts::{ChartError, ChartUploadParams};
use crate::error::ApiError;
use crate::http::auth::AccountContext;
use crate::http::body::JsonBody;
use crate::http::{json_response, to_value};
use crate::request_url::resolve_download_base;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/charts/mine", get(list_mine))
        .route("/api/charts/upload", put(upload))
        .route("/api/charts/remove", post(remove))
}

async fn list_mine(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let site_url = resolve_download_base(&headers, state.config.openlist.public_url.as_deref());
    let result = state
        .charts
        .list_mine(&context.user.username, &site_url)
        .await?;

    Ok(json_response(
        StatusCode::OK,
        json!({
            "charts": to_value(&result.charts)?,
            "skipped": result.skipped,
        }),
    ))
}

async fn upload(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Result<Response, ApiError> {
    ensure_binary_upload(request.headers())?;
    let params = ChartUploadParams {
        username: context.user.username.clone(),
        name: query.get("name").cloned(),
        length: Some(parse_content_length(request.headers())?),
        body: request.into_body(),
    };
    let result = state.charts.upload(params).await?;
    Ok(json_response(StatusCode::OK, to_value(&result)?))
}

async fn remove(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let path = state.charts.remove(&context.user.username, &body).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "ok": true, "path": path }),
    ))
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
        return Err(ChartError::new(
            415,
            "unsupported_media_type",
            "上传请求必须是二进制数据（Content-Type: application/octet-stream）",
        )
        .into());
    }
    Ok(())
}

fn parse_content_length(headers: &HeaderMap) -> Result<i64, ApiError> {
    let Some(raw) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
    else {
        return Err(ChartError::new(411, "length_required", "缺少 Content-Length 请求头").into());
    };
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(ChartError::new(411, "length_required", "缺少 Content-Length 请求头").into());
    }
    match raw.parse::<i64>() {
        Ok(length) => Ok(length),
        Err(_) => Err(ChartError::new(400, "invalid_input", "Content-Length 请求头无效").into()),
    }
}
