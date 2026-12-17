use std::collections::HashMap;

use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{delete, get, patch};
use axum::Router;
use serde_json::json;

use crate::accounts::ListUsersParams;
use crate::blocking;
use crate::error::ApiError;
use crate::http::auth::AccountContext;
use crate::http::body::JsonBody;
use crate::http::{json_response, to_value};
use crate::roles::AccountRole;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/admin/users", get(list))
        .route("/api/admin/users/{id}/ban", patch(ban))
        .route("/api/admin/users/{id}/unban", patch(unban))
        .route("/api/admin/users/{id}/profile", patch(update_profile))
        .route("/api/admin/users/{id}", delete(delete_user))
}

async fn list(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let params = parse_list_users_query(&query)?;
    let accounts = state.accounts.clone();
    let result = blocking::run(move || accounts.list_users(&params)).await?;
    Ok(json_response(StatusCode::OK, to_value(&result)?))
}

async fn ban(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Path(user_id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let actor = context.user;
    let user = blocking::run(move || accounts.ban_user(&actor, &user_id, &body)).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "user": to_value(&user)? }),
    ))
}

async fn unban(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Path(user_id): Path<String>,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let actor = context.user;
    let user = blocking::run(move || accounts.unban_user(&actor, &user_id)).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "user": to_value(&user)? }),
    ))
}

async fn update_profile(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Path(user_id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let actor = context.user;
    let user = blocking::run(move || accounts.update_user(&actor, &user_id, &body)).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "user": to_value(&user)? }),
    ))
}

async fn delete_user(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Path(user_id): Path<String>,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let actor = context.user;
    blocking::run(move || accounts.delete_user(&actor, &user_id)).await?;
    Ok(json_response(StatusCode::OK, json!({ "ok": true })))
}

pub fn parse_list_users_query(
    query: &HashMap<String, String>,
) -> Result<ListUsersParams, ApiError> {
    let search = query.get("search").or_else(|| query.get("q")).cloned();
    let role = match query.get("role").map(String::as_str) {
        None | Some("") => None,
        Some(raw) => Some(AccountRole::parse(raw).ok_or_else(|| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_role",
                "role must be superadmin, admin, reviewer or user",
            )
        })?),
    };

    Ok(ListUsersParams {
        search,
        role,
        page: query_integer(query, "page", 1, "page")?,
        per_page: query_integer(query, "perPage", 50, "perPage")?,
    })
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
        Ok(value) if value >= 1 => Ok(value),
        _ => Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_input",
            format!("{field} must be a positive integer"),
        )),
    }
}
