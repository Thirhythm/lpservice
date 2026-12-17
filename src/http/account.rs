use axum::extract::{Extension, Request, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{get, post, put};
use axum::Router;
use serde_json::{json, Value};

use crate::accounts::CONFIG_BODY_LIMIT;
use crate::blocking;
use crate::error::ApiError;
use crate::http::auth::AccountContext;
use crate::http::body::{read_json_body, JsonBody};
use crate::http::{json_response, to_value};
use crate::state::AppState;
use crate::verification::VerificationPurpose;

pub fn public_router() -> Router<AppState> {
    Router::new()
        .route("/api/account/register/code", post(register_code))
        .route("/api/account/register", post(register))
        .route(
            "/api/account/password-reset/code",
            post(password_reset_code),
        )
        .route("/api/account/password-reset", post(password_reset))
        .route("/api/account/login", post(login))
}

pub fn protected_router() -> Router<AppState> {
    Router::new()
        .route("/api/account/logout", post(logout))
        .route("/api/account/me", get(me).patch(update_me))
        .route("/api/account/email-change/code", post(email_change_code))
        .route("/api/account/password", put(change_password))
        .route("/api/account/config", get(get_config).put(save_config))
}

async fn register_code(
    State(state): State<AppState>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let result = state.verification.request_registration_code(&body).await?;
    Ok(json_response(StatusCode::OK, to_value(&result)?))
}

async fn register(
    State(state): State<AppState>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let email = body
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let code = body.get("code").cloned();

    let accounts = state.accounts.clone();
    let verification = state.verification.clone();
    let session = blocking::run(move || {
        verification.assert_code(VerificationPurpose::Register, &email, code.as_ref())?;
        let session = accounts.register(&body)?;
        verification.clear(VerificationPurpose::Register, &email)?;
        Ok::<_, ApiError>(session)
    })
    .await?;

    Ok(json_response(StatusCode::CREATED, to_value(&session)?))
}

async fn password_reset_code(
    State(state): State<AppState>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let result = state
        .verification
        .request_password_reset_code(&body)
        .await?;
    Ok(json_response(StatusCode::OK, to_value(&result)?))
}

async fn password_reset(
    State(state): State<AppState>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let email = body
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let code = body.get("code").cloned();
    let new_password = body.get("newPassword").cloned().unwrap_or(Value::Null);

    let accounts = state.accounts.clone();
    let verification = state.verification.clone();
    blocking::run(move || {
        verification.assert_code(VerificationPurpose::Reset, &email, code.as_ref())?;
        accounts.reset_password(&email, &new_password)?;
        verification.clear(VerificationPurpose::Reset, &email)?;
        Ok::<_, ApiError>(())
    })
    .await?;

    Ok(json_response(StatusCode::OK, json!({ "ok": true })))
}

async fn login(
    State(state): State<AppState>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let session = blocking::run(move || accounts.login(&body)).await?;
    Ok(json_response(StatusCode::OK, to_value(&session)?))
}

async fn logout(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let token = context.token;
    blocking::run(move || accounts.logout(&token)).await?;
    Ok(json_response(StatusCode::OK, json!({ "ok": true })))
}

async fn me(Extension(context): Extension<AccountContext>) -> Result<Response, ApiError> {
    Ok(json_response(
        StatusCode::OK,
        json!({ "user": to_value(&context.user)? }),
    ))
}

async fn email_change_code(
    State(state): State<AppState>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let result = state.verification.request_email_change_code(&body).await?;
    Ok(json_response(StatusCode::OK, to_value(&result)?))
}

async fn update_me(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let next_email = body
        .get("email")
        .and_then(Value::as_str)
        .map(str::to_string);
    let changes_email = next_email
        .as_deref()
        .map(|next| {
            crate::validation::normalize_email(next)
                != crate::validation::normalize_email(&context.user.email)
        })
        .unwrap_or(false);
    let code = body.get("code").cloned();

    let accounts = state.accounts.clone();
    let verification = state.verification.clone();
    let user_id = context.user.id.clone();
    let user = blocking::run(move || {
        if changes_email {
            let email = next_email.clone().unwrap_or_default();
            verification.assert_code(VerificationPurpose::EmailChange, &email, code.as_ref())?;
        }
        let user = accounts.update_profile(&user_id, &body)?;
        if changes_email {
            if let Some(email) = next_email.as_deref() {
                verification.clear(VerificationPurpose::EmailChange, email)?;
            }
        }
        Ok::<_, ApiError>(user)
    })
    .await?;

    Ok(json_response(
        StatusCode::OK,
        json!({ "user": to_value(&user)? }),
    ))
}

async fn change_password(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    JsonBody(body): JsonBody,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let user_id = context.user.id.clone();
    let token = context.token;
    blocking::run(move || accounts.change_password(&user_id, &token, &body)).await?;
    Ok(json_response(StatusCode::OK, json!({ "ok": true })))
}

async fn get_config(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let user_id = context.user.id.clone();
    let document = blocking::run(move || accounts.get_config(&user_id)).await?;
    Ok(json_response(StatusCode::OK, to_value(&document)?))
}

async fn save_config(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    request: Request,
) -> Result<Response, ApiError> {
    let body = read_json_body(request, CONFIG_BODY_LIMIT).await?;
    let accounts = state.accounts.clone();
    let user_id = context.user.id.clone();
    let document = blocking::run(move || accounts.save_config(&user_id, &body)).await?;
    Ok(json_response(StatusCode::OK, to_value(&document)?))
}
