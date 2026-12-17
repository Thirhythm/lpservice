use axum::body::{to_bytes, Bytes};
use axum::extract::{FromRequest, Request};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use serde_json::Value;

use crate::error::ApiError;

pub const JSON_BODY_LIMIT: usize = 1024 * 1024;

/// Parses a JSON request body, mapping oversized bodies to `body_too_large`
/// and malformed JSON to `invalid_json` like the Fastify error handler.
pub struct JsonBody(pub Value);

impl<S> FromRequest<S> for JsonBody
where
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        let bytes = match Bytes::from_request(request, state).await {
            Ok(bytes) => bytes,
            Err(rejection) => return Err(map_bytes_rejection(rejection.into_response().status())),
        };
        parse_json(bytes, JSON_BODY_LIMIT)
    }
}

/// Reads a JSON body with an explicit limit, used by routes whose body limit
/// differs from the 1 MiB default (for example the 2 MiB account config).
pub async fn read_json_body(request: Request, limit: usize) -> Result<Value, ApiError> {
    let bytes = to_bytes(request.into_body(), limit)
        .await
        .map_err(|_| ApiError::body_too_large())?;
    Ok(parse_json(bytes, limit)?.0)
}

fn parse_json(bytes: Bytes, limit: usize) -> Result<JsonBody, ApiError> {
    if bytes.len() > limit {
        return Err(ApiError::body_too_large());
    }
    if bytes.is_empty() {
        return Err(ApiError::invalid_json());
    }
    serde_json::from_slice(&bytes)
        .map(JsonBody)
        .map_err(|_| ApiError::invalid_json())
}

fn map_bytes_rejection(status: StatusCode) -> ApiError {
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        ApiError::body_too_large()
    } else {
        ApiError::invalid_json()
    }
}
