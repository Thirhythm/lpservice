use axum::body::Body;
use axum::extract::{Extension, Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use rust_embed::RustEmbed;
use serde_json::json;

use crate::blocking;
use crate::error::ApiError;
use crate::http::auth::AccountContext;
use crate::http::{json_response, to_value};
use crate::roles::AccountRole;
use crate::state::AppState;
use crate::time::now_iso;

/// The dashboard is compiled into the binary; frontend changes require a rebuild.
#[derive(RustEmbed)]
#[folder = "$CARGO_MANIFEST_DIR/../public/dashboard/"]
struct DashboardAssets;

const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; base-uri 'none'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'";

pub async fn overview(
    State(state): State<AppState>,
    Extension(context): Extension<AccountContext>,
) -> Result<Response, ApiError> {
    let accounts = state.accounts.clone();
    let service_state = state.service_state.clone();
    let (total_users, service) =
        blocking::run(move || Ok::<_, ApiError>((accounts.count_users()?, service_state.get()?)))
            .await?;

    let mut payload = json!({
        "totalUsers": total_users,
        "service": to_value(&service)?,
        "generatedAt": now_iso(),
    });
    if context.user.role == AccountRole::Superadmin {
        let system = state.system_metrics.get().await;
        payload["system"] = to_value(&system)?;
    }

    Ok(json_response(StatusCode::OK, payload))
}

pub async fn index() -> Response {
    serve("index.html")
}

pub async fn asset(Path(relative): Path<String>) -> Response {
    if relative.is_empty() || relative == "/" {
        serve("index.html")
    } else {
        serve(&relative)
    }
}

fn serve(relative: &str) -> Response {
    if relative.split('/').any(|part| part == "..") {
        return not_found();
    }

    match DashboardAssets::get(relative) {
        Some(content) => {
            let mut response = Response::new(Body::from(content.data.into_owned()));
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(content_type(relative)),
            );
            apply_headers(response.headers_mut());
            response
        }
        None => not_found(),
    }
}

fn not_found() -> Response {
    let mut response = (StatusCode::NOT_FOUND, "not found").into_response();
    apply_headers(response.headers_mut());
    response
}

fn apply_headers(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CONTENT_SECURITY_POLICY),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
}

fn content_type(relative: &str) -> &'static str {
    let extension = std::path::Path::new(relative)
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase());
    match extension.as_deref() {
        Some("html") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_known_extensions() {
        assert_eq!(content_type("index.html"), "text/html; charset=utf-8");
        assert_eq!(
            content_type("views/account.js"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(content_type("favicon-32.PNG"), "image/png");
        assert_eq!(content_type("styles.css"), "text/css; charset=utf-8");
        assert_eq!(content_type("unknown.bin"), "application/octet-stream");
        assert_eq!(content_type("no-extension"), "application/octet-stream");
    }
}
