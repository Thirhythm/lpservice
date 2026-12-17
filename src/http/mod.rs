pub mod account;
pub mod admin_user;
pub mod auth;
pub mod body;
pub mod chart;
pub mod cloud;
pub mod dashboard;
pub mod download;
pub mod mail;
pub mod superadmin;

use std::cmp::Ordering;
use std::time::Instant;

use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Serialize;
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::roles::AccountRole;
use crate::state::AppState;

pub fn build_router(state: AppState) -> Router {
    let account_guard = auth::AccountGuardState {
        state: state.clone(),
        minimum: None,
    };
    let reviewer_guard = auth::AccountGuardState {
        state: state.clone(),
        minimum: Some(AccountRole::Reviewer),
    };
    let admin_guard = auth::AccountGuardState {
        state: state.clone(),
        minimum: Some(AccountRole::Admin),
    };
    let superadmin_guard = auth::AccountGuardState {
        state: state.clone(),
        minimum: Some(AccountRole::Superadmin),
    };

    let account_routes = Router::new()
        .merge(account::public_router())
        .merge(
            account::protected_router().route_layer(middleware::from_fn_with_state(
                account_guard.clone(),
                auth::account_guard,
            )),
        )
        .merge(mail::router().route_layer(middleware::from_fn_with_state(
            account_guard.clone(),
            auth::account_guard,
        )))
        .merge(chart::router().route_layer(middleware::from_fn_with_state(
            account_guard.clone(),
            auth::account_guard,
        )))
        .merge(
            mail::admin_router().route_layer(middleware::from_fn_with_state(
                admin_guard.clone(),
                auth::account_guard,
            )),
        )
        .merge(
            admin_user::router().route_layer(middleware::from_fn_with_state(
                admin_guard.clone(),
                auth::account_guard,
            )),
        )
        .merge(
            superadmin::router().route_layer(middleware::from_fn_with_state(
                superadmin_guard,
                auth::account_guard,
            )),
        )
        .merge(
            cloud::reviewer_router().route_layer(middleware::from_fn_with_state(
                reviewer_guard.clone(),
                auth::account_guard,
            )),
        )
        .merge(
            cloud::admin_router().route_layer(middleware::from_fn_with_state(
                admin_guard,
                auth::account_guard,
            )),
        )
        .merge(
            Router::new()
                .route("/api/dashboard/overview", get(dashboard::overview))
                .route_layer(middleware::from_fn_with_state(
                    reviewer_guard,
                    auth::account_guard,
                )),
        )
        .layer(middleware::from_fn(no_store));

    let download_routes = download::router()
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            auth::strict_api_key_guard,
        ))
        .layer(middleware::from_fn(no_store));

    Router::new()
        .route("/healthz", get(healthz))
        .route("/dashboard", get(dashboard::index))
        .route("/dashboard/", get(dashboard::index))
        .route("/dashboard/{*path}", get(dashboard::asset))
        .merge(account_routes)
        .merge(download_routes)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::global_api_key_guard,
        ))
        .layer(middleware::from_fn(log_requests))
        .with_state(state)
}

pub fn json_response(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

pub fn to_value<T: Serialize>(value: &T) -> Result<Value, ApiError> {
    serde_json::to_value(value).map_err(|error| {
        tracing::error!(error = %error, "failed to serialize response");
        ApiError::internal()
    })
}

/// Orders strings by UTF-16 code units, matching JavaScript `<` comparisons.
pub fn js_compare(left: &str, right: &str) -> Ordering {
    let mut left = left.encode_utf16();
    let mut right = right.encode_utf16();
    loop {
        match (left.next(), right.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(left), Some(right)) => match left.cmp(&right) {
                Ordering::Equal => continue,
                ordering => return ordering,
            },
        }
    }
}

async fn healthz() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn log_requests(request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    let started = Instant::now();
    let response = next.run(request).await;
    tracing::info!(
        method = %method,
        path = %path,
        status = response.status().as_u16(),
        elapsed_ms = started.elapsed().as_millis() as u64,
        "request"
    );
    response
}

#[cfg(test)]
mod tests {
    use super::js_compare;
    use std::cmp::Ordering;

    #[test]
    fn sorts_by_utf16_code_units() {
        assert_eq!(js_compare("a.zip", "b.zip"), Ordering::Less);
        assert_eq!(js_compare("b.zip", "a.zip"), Ordering::Greater);
        assert_eq!(js_compare("same", "same"), Ordering::Equal);
    }
}
