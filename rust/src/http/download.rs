use std::collections::HashMap;

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};

use crate::http::{js_compare, json_response};
use crate::modules::resolve_module;
use crate::paths::{build_download_url, display_openlist_path, join_openlist_path};
use crate::request_url::resolve_download_base;
use crate::sha256::HashInput;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/download", get(download))
        .route("/api/sha256", get(sha256))
}

async fn download(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, crate::error::ApiError> {
    let module = resolve_module(
        query.get("module").map(String::as_str),
        &state.config.openlist.base_path,
    )?;
    let site_url = resolve_download_base(&headers, state.config.openlist.public_url.as_deref());

    let files = state.openlist.list_files(&module.openlist_path).await?;
    let mut items = Vec::new();
    for file in files.into_iter().filter(|file| !file.is_dir) {
        let full_path = join_openlist_path(&module.openlist_path, &file.name)?;
        items.push(json!({
            "name": file.name,
            "path": display_openlist_path(&full_path)?,
            "size": file.size,
            "modified": file.modified.unwrap_or_default(),
            "url": build_download_url(&site_url, &full_path, file.sign.as_deref())?,
        }));
    }
    sort_by_name(&mut items);

    Ok(json_response(
        StatusCode::OK,
        json!({ "module": module.name, "files": items }),
    ))
}

async fn sha256(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, crate::error::ApiError> {
    let module = resolve_module(
        query.get("module").map(String::as_str),
        &state.config.openlist.base_path,
    )?;

    let files = state.openlist.list_files(&module.openlist_path).await?;
    let mut inputs = Vec::new();
    for file in files.into_iter().filter(|file| !file.is_dir) {
        let path = join_openlist_path(&module.openlist_path, &file.name)?;
        inputs.push(HashInput { path, file });
    }

    let hashes = state.sha256.get_hashes(inputs.clone()).await?;
    let keys = inputs.iter().map(|input| input.path.clone()).collect();
    if let Err(error) = state.sha256.finalize(&module.openlist_path, keys).await {
        tracing::warn!(error = %error, "failed to persist SHA256 cache");
    }

    let mut items = Vec::new();
    for input in inputs {
        items.push(json!({
            "name": input.file.name,
            "path": display_openlist_path(&input.path)?,
            "size": input.file.size,
            "modified": input.file.modified.unwrap_or_default(),
            "sha256": hashes.get(&input.path).cloned().unwrap_or_default(),
        }));
    }
    sort_by_name(&mut items);

    Ok(json_response(
        StatusCode::OK,
        json!({ "module": module.name, "files": items }),
    ))
}

fn sort_by_name(items: &mut [Value]) {
    items.sort_by(|left, right| {
        js_compare(
            left.get("name").and_then(Value::as_str).unwrap_or(""),
            right.get("name").and_then(Value::as_str).unwrap_or(""),
        )
    });
}
