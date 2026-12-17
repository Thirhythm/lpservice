use std::collections::HashMap;

use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};

use crate::accounts::AccountError;
use crate::blocking;
use crate::error::ApiError;
use crate::http::admin_user::parse_list_users_query;
use crate::http::auth::AccountContext;
use crate::http::body::{read_json_body, JsonBody};
use crate::http::{json_response, to_value};
use crate::service_state::ServiceMode;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/superadmin/users", get(list))
        .route(
            "/api/superadmin/users/{id}/role",
            axum::routing::patch(set_role),
        )
        .route(
            "/api/superadmin/service-state",
            get(get_service_state).put(put_service_state),
        )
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

async fn set_role(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Path(user_id): Path<String>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let actor_id = context.user.id.clone();
    let user = blocking::run(move || accounts.set_role(&user_id, &body, Some(&actor_id))).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "user": to_value(&user)? }),
    ))
}

async fn get_service_state(State(state): State<AppState>) -> Result<Response, ApiError> {
    let service_state = state.service_state.clone();
    let value = blocking::run(move || service_state.get()).await?;
    Ok(json_response(StatusCode::OK, to_value(&value)?))
}

async fn put_service_state(
    State(state): State<AppState>,
    request: axum::extract::Request,
) -> Result<Response, ApiError> {
    let body: Value = read_json_body(request, crate::http::body::JSON_BODY_LIMIT).await?;
    if !body.is_object() {
        return Err(
            AccountError::new(400, "invalid_input", "request body must be a JSON object").into(),
        );
    }
    let mode = match body.get("mode").and_then(Value::as_str) {
        Some(value) => ServiceMode::parse(value),
        None => None,
    };
    let Some(mode) = mode else {
        return Err(AccountError::new(
            400,
            "invalid_service_mode",
            "mode must be \"running\" or \"maintenance\"",
        )
        .into());
    };

    let service_state = state.service_state.clone();
    let value = blocking::run(move || service_state.set_mode(mode)).await?;
    Ok(json_response(StatusCode::OK, to_value(&value)?))
}
