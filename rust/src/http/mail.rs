use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{delete, get, patch, post};
use axum::Router;
use serde_json::json;

use crate::blocking;
use crate::error::ApiError;
use crate::http::auth::AccountContext;
use crate::http::body::read_json_body;
use crate::http::{json_response, to_value};
use crate::mails::{MailActor, MAIL_BODY_LIMIT};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/mails", get(list))
        .route("/api/mails/{id}/read", post(mark_read))
        .route("/api/mails/{id}", delete(delete_mail))
}

pub fn admin_router() -> Router<AppState> {
    Router::new()
        .route("/api/admin/mails", get(list_admin).post(create_mail))
        .route(
            "/api/admin/mails/{id}",
            patch(update_mail).delete(delete_admin_mail),
        )
}

async fn list(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
) -> Result<Response, ApiError> {
    let mails = state.mails.clone();
    let user_id = context.user.id.clone();
    let items = blocking::run(move || mails.list_for_user(&user_id)).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "mails": to_value(&items)? }),
    ))
}

async fn mark_read(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Path(mail_id): Path<String>,
) -> Result<Response, ApiError> {
    let mails = state.mails.clone();
    let user_id = context.user.id.clone();
    let read_at = blocking::run(move || mails.mark_read(&user_id, &mail_id)).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "ok": true, "readAt": read_at }),
    ))
}

async fn delete_mail(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Path(mail_id): Path<String>,
) -> Result<Response, ApiError> {
    let mails = state.mails.clone();
    let user_id = context.user.id.clone();
    blocking::run(move || mails.delete_for_user(&user_id, &mail_id)).await?;
    Ok(json_response(StatusCode::OK, json!({ "ok": true })))
}

async fn create_mail(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    request: axum::extract::Request,
) -> Result<Response, ApiError> {
    let body = read_json_body(request, MAIL_BODY_LIMIT).await?;
    let mails = state.mails.clone();
    let actor = mail_actor(&context);
    let mail = blocking::run(move || mails.create(&body, &actor.id)).await?;
    Ok(json_response(
        StatusCode::CREATED,
        json!({ "mail": to_value(&mail)? }),
    ))
}

async fn list_admin(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
) -> Result<Response, ApiError> {
    let mails = state.mails.clone();
    let actor = mail_actor(&context);
    let items = blocking::run(move || mails.list_admin(&actor)).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "mails": to_value(&items)? }),
    ))
}

async fn update_mail(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Path(mail_id): Path<String>,
    request: axum::extract::Request,
) -> Result<Response, ApiError> {
    let body = read_json_body(request, MAIL_BODY_LIMIT).await?;
    let mails = state.mails.clone();
    let actor = mail_actor(&context);
    let mail = blocking::run(move || mails.update(&mail_id, &body, &actor)).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "mail": to_value(&mail)? }),
    ))
}

async fn delete_admin_mail(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
    Path(mail_id): Path<String>,
) -> Result<Response, ApiError> {
    let mails = state.mails.clone();
    let actor = mail_actor(&context);
    blocking::run(move || mails.delete(&mail_id, &actor)).await?;
    Ok(json_response(StatusCode::OK, json!({ "ok": true })))
}

fn mail_actor(context: &AccountContext) -> MailActor {
    MailActor {
        id: context.user.id.clone(),
        role: context.user.role,
    }
}
