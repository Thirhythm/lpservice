use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

use crate::accounts::AccountUser;
use crate::blocking;
use crate::error::ApiError;
use crate::roles::AccountRole;
use crate::state::AppState;

/// Account endpoints reachable without the shared API key.
pub fn is_public_account_path(path: &str) -> bool {
    matches!(
        path,
        "/api/account/login"
            | "/api/account/register"
            | "/api/account/register/code"
            | "/api/account/password-reset"
            | "/api/account/password-reset/code"
    )
}

/// Endpoints that always require the shared API key, never a session.
pub fn is_strict_api_key_path(path: &str) -> bool {
    matches!(path, "/api/download" | "/api/sha256")
}

/// Signed-in accounts may manage their own profile without the shared key.
pub fn is_session_account_path(path: &str) -> bool {
    matches!(
        path,
        "/api/account/me"
            | "/api/account/password"
            | "/api/account/logout"
            | "/api/account/config"
            | "/api/account/email-change/code"
    )
}

/// Ordinary users manage their own charts from the dashboard without the key.
pub fn is_chart_session_path(path: &str) -> bool {
    matches!(
        path,
        "/api/charts/mine" | "/api/charts/upload" | "/api/charts/remove"
    )
}

#[derive(Clone)]
pub struct AccountContext {
    pub user: AccountUser,
    pub token: String,
}

#[derive(Clone)]
pub struct AccountGuardState {
    pub state: AppState,
    pub minimum: Option<AccountRole>,
}

// Every API request needs the shared key. The dashboard logs in through
// /api/account/login (which cannot carry the key) and then acts as a manager,
// so verified reviewer/admin/superadmin sessions are allowed without it.
pub async fn global_api_key_guard(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let path = request.uri().path().to_string();
    if !path.starts_with("/api/") || is_public_account_path(&path) || is_strict_api_key_path(&path)
    {
        return Ok(next.run(request).await);
    }

    if let Some(candidate) = read_api_key(request.headers()) {
        if constant_time_eq(candidate.as_bytes(), state.config.api_key.as_bytes()) {
            return Ok(next.run(request).await);
        }
    }

    if let Some(token) = parse_bearer_token(request.headers()) {
        let accounts = state.accounts.clone();
        let role = blocking::run(move || accounts.authenticate(&token))
            .await
            .ok()
            .flatten()
            .map(|user| user.role);
        if let Some(role) = role {
            if role.has_role_at_least(AccountRole::Reviewer)
                || is_session_account_path(&path)
                || is_chart_session_path(&path)
            {
                return Ok(next.run(request).await);
            }
        }
    }

    Err(ApiError::unauthorized())
}

pub async fn strict_api_key_guard(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let service_state = state.service_state.clone();
    let maintenance = blocking::run(move || service_state.is_maintenance())
        .await
        .map_err(ApiError::from)?;
    if maintenance {
        return Ok(maintenance_response());
    }

    if let Some(candidate) = read_api_key(request.headers()) {
        if constant_time_eq(candidate.as_bytes(), state.config.api_key.as_bytes()) {
            return Ok(next.run(request).await);
        }
    }

    Err(ApiError::unauthorized())
}

pub async fn account_guard(
    State(guard): State<AccountGuardState>,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let token = parse_bearer_token(request.headers()).ok_or_else(unauthorized_account)?;
    let accounts = guard.state.accounts.clone();
    let lookup = token.clone();
    let user = blocking::run(move || accounts.authenticate(&lookup))
        .await
        .ok()
        .flatten()
        .ok_or_else(unauthorized_account)?;

    if user.role == AccountRole::User {
        let service_state = guard.state.service_state.clone();
        let maintenance = blocking::run(move || service_state.is_maintenance())
            .await
            .map_err(ApiError::from)?;
        if maintenance {
            return Ok(maintenance_response());
        }
    }

    if let Some(minimum) = guard.minimum {
        if !user.role.has_role_at_least(minimum) {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "forbidden",
                format!("{} role or higher required", minimum.as_str()),
            ));
        }
    }

    request
        .extensions_mut()
        .insert(AccountContext { user, token });
    Ok(next.run(request).await)
}

fn unauthorized_account() -> ApiError {
    ApiError::new(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        "missing or invalid account token",
    )
}

fn maintenance_response() -> Response {
    let mut response = (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({
            "error": "service_maintenance",
            "message": "service is under maintenance",
        })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub fn read_api_key(headers: &HeaderMap) -> Option<String> {
    if let Some(value) = headers
        .get("x-api-key")
        .and_then(|value| value.to_str().ok())
    {
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    parse_bearer_token(headers)
}

pub fn parse_bearer_token(headers: &HeaderMap) -> Option<String> {
    parse_bearer_value(headers.get(header::AUTHORIZATION)?.to_str().ok()?)
}

fn parse_bearer_value(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let scheme = parts.next()?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = parts.next()?.trim();
    if token.is_empty() {
        return None;
    }
    Some(token.to_string())
}

pub fn constant_time_eq(candidate: &[u8], expected: &[u8]) -> bool {
    if candidate.len() != expected.len() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in candidate.iter().zip(expected.iter()) {
        difference |= left ^ right;
    }
    difference == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn parses_bearer_tokens_case_insensitively() {
        assert_eq!(parse_bearer_value("Bearer abc"), Some("abc".to_string()));
        assert_eq!(
            parse_bearer_value("  bearer   abc  "),
            Some("abc".to_string())
        );
        assert_eq!(parse_bearer_value("Basic abc"), None);
        assert_eq!(parse_bearer_value("Bearer"), None);
        assert_eq!(parse_bearer_value("Bearer   "), None);
    }

    #[test]
    fn prefers_api_key_header_over_bearer() {
        let mut headers = HeaderMap::new();
        headers.insert("x-api-key", HeaderValue::from_static("key-1"));
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer key-2"),
        );
        assert_eq!(read_api_key(&headers), Some("key-1".to_string()));

        let mut headers = HeaderMap::new();
        headers.insert("x-api-key", HeaderValue::from_static(""));
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer key-2"),
        );
        assert_eq!(read_api_key(&headers), Some("key-2".to_string()));
    }

    #[test]
    fn constant_time_comparison_matches_exact_bytes() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }

    #[test]
    fn classifies_protected_paths() {
        assert!(is_public_account_path("/api/account/login"));
        assert!(!is_public_account_path("/api/account/me"));
        assert!(is_strict_api_key_path("/api/download"));
        assert!(is_session_account_path("/api/account/config"));
        assert!(is_chart_session_path("/api/charts/upload"));
        assert!(!is_chart_session_path("/api/charts/other"));
    }
}
