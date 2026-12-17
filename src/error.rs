use std::fmt;

use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{Map, Value};

use crate::db::DbError;

/// Unified API error model: `{ "error": code, "message": message, ...details }`.
#[derive(Debug, Clone)]
pub struct ApiError {
    status: StatusCode,
    code: String,
    message: String,
    details: Option<Map<String, Value>>,
}

impl ApiError {
    pub fn new(status: StatusCode, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: Map<String, Value>) -> Self {
        self.details = Some(details);
        self
    }

    pub fn status(&self) -> StatusCode {
        self.status
    }

    pub fn code(&self) -> &str {
        &self.code
    }

    pub fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "missing or invalid API key",
        )
    }

    pub fn service_maintenance() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_maintenance",
            "service is under maintenance",
        )
    }

    pub fn invalid_json() -> Self {
        Self::new(
            StatusCode::BAD_REQUEST,
            "invalid_json",
            "request body is not valid JSON",
        )
    }

    pub fn body_too_large() -> Self {
        Self::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "body_too_large",
            "request body is too large",
        )
    }

    pub fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "internal server error",
        )
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ApiError {}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut body = Map::new();
        body.insert("error".to_string(), Value::String(self.code));
        body.insert("message".to_string(), Value::String(self.message));
        if let Some(details) = self.details {
            body.extend(details);
        }

        let mut response = (self.status, Json(Value::Object(body))).into_response();
        if self.status == StatusCode::UNAUTHORIZED {
            response.headers_mut().insert(
                header::WWW_AUTHENTICATE,
                HeaderValue::from_static("Bearer realm=\"lpservice\""),
            );
        }
        response
    }
}

impl From<DbError> for ApiError {
    fn from(error: DbError) -> Self {
        tracing::error!(error = %error, "database error");
        ApiError::internal()
    }
}

fn with_optional_details(mut error: ApiError, details: Option<Map<String, Value>>) -> ApiError {
    if let Some(details) = details {
        error.details = Some(details);
    }
    error
}

impl From<crate::accounts::AccountError> for ApiError {
    fn from(error: crate::accounts::AccountError) -> Self {
        let status =
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        with_optional_details(
            ApiError::new(status, error.code, error.message),
            error.details,
        )
    }
}

impl From<crate::verification::VerificationError> for ApiError {
    fn from(error: crate::verification::VerificationError) -> Self {
        let status =
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        with_optional_details(
            ApiError::new(status, error.code, error.message),
            error.details,
        )
    }
}

impl From<crate::mails::MailError> for ApiError {
    fn from(error: crate::mails::MailError) -> Self {
        let status =
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        with_optional_details(
            ApiError::new(status, error.code, error.message),
            error.details,
        )
    }
}

impl From<crate::cloud::CloudError> for ApiError {
    fn from(error: crate::cloud::CloudError) -> Self {
        let status =
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        ApiError::new(status, error.code, error.message)
    }
}

impl From<crate::charts::ChartError> for ApiError {
    fn from(error: crate::charts::ChartError) -> Self {
        let status =
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        ApiError::new(status, error.code, error.message)
    }
}

impl From<crate::modules::ModuleError> for ApiError {
    fn from(error: crate::modules::ModuleError) -> Self {
        ApiError::new(StatusCode::BAD_REQUEST, "invalid_module", error.to_string())
    }
}

impl From<crate::paths::PathError> for ApiError {
    fn from(error: crate::paths::PathError) -> Self {
        tracing::error!(error = %error, "path error");
        ApiError::internal()
    }
}

impl From<crate::openlist::OpenListError> for ApiError {
    fn from(error: crate::openlist::OpenListError) -> Self {
        let status = if (400..=599).contains(&error.status) {
            StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_GATEWAY)
        } else {
            StatusCode::BAD_GATEWAY
        };
        let code = if status == StatusCode::NOT_FOUND {
            "not_found"
        } else {
            "openlist_error"
        };
        ApiError::new(status, code, error.message)
    }
}

impl From<crate::sha256::HashComputationError> for ApiError {
    fn from(error: crate::sha256::HashComputationError) -> Self {
        tracing::error!(error = %error, "SHA256 computation failed");
        ApiError::new(StatusCode::BAD_GATEWAY, "hash_failed", error.message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    async fn call(error: ApiError) -> (StatusCode, axum::http::HeaderMap, Value) {
        let response = RouterStub::response(error).await;
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, headers, serde_json::from_slice(&bytes).unwrap())
    }

    struct RouterStub;

    impl RouterStub {
        async fn response(error: ApiError) -> Response {
            let router = axum::Router::new().route(
                "/fail",
                axum::routing::get(move || {
                    let error = error.clone();
                    async move { error }
                }),
            );
            router
                .oneshot(Request::builder().uri("/fail").body(Body::empty()).unwrap())
                .await
                .unwrap()
        }
    }

    #[tokio::test]
    async fn serializes_error_body_and_headers() {
        let (status, headers, body) = call(ApiError::unauthorized()).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(
            headers.get(header::WWW_AUTHENTICATE).unwrap(),
            "Bearer realm=\"lpservice\""
        );
        assert_eq!(body["error"], "unauthorized");
        assert_eq!(body["message"], "missing or invalid API key");
    }

    #[tokio::test]
    async fn merges_error_details() {
        let mut details = Map::new();
        details.insert("field".to_string(), Value::String("email".to_string()));
        let error = ApiError::new(StatusCode::BAD_REQUEST, "invalid_email", "invalid")
            .with_details(details);

        let (status, _, body) = call(error).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "invalid_email");
        assert_eq!(body["field"], "email");
    }
}
