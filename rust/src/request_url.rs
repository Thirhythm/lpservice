use axum::http::HeaderMap;

/// Download links must point at the domain the caller actually used; falling
/// back to OPENLIST_BASE_URL would leak 127.0.0.1 URLs to remote clients.
pub fn resolve_download_base(headers: &HeaderMap, public_url: Option<&str>) -> String {
    match public_url {
        Some(url) => url.to_string(),
        None => request_origin(headers),
    }
}

pub fn request_origin(headers: &HeaderMap) -> String {
    let protocol = match first_header_value(headers, "x-forwarded-proto") {
        Some(value) if value == "https" => "https",
        _ => "http",
    };
    let host = first_header_value(headers, "x-forwarded-host")
        .or_else(|| first_header_value(headers, "host"))
        .unwrap_or_else(|| "localhost".to_string());
    format!("{protocol}://{host}")
}

fn first_header_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let value = headers.get(name)?.to_str().ok()?;
    let first = value.split(',').next()?.trim();
    if first.is_empty() {
        None
    } else {
        Some(first.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.insert(*name, HeaderValue::from_static(value));
        }
        map
    }

    #[test]
    fn prefers_the_public_url() {
        assert_eq!(
            resolve_download_base(
                &headers(&[("host", "api.example.com")]),
                Some("https://pan.example.com")
            ),
            "https://pan.example.com"
        );
    }

    #[test]
    fn honours_forwarded_protocol_and_host() {
        assert_eq!(
            resolve_download_base(
                &headers(&[
                    ("host", "api.example.com"),
                    ("x-forwarded-proto", "https"),
                    ("x-forwarded-host", "cdn.example.com"),
                ]),
                None
            ),
            "https://cdn.example.com"
        );
        assert_eq!(
            resolve_download_base(
                &headers(&[
                    ("host", "api.example.com"),
                    ("x-forwarded-proto", "http, https")
                ]),
                None
            ),
            "http://api.example.com"
        );
        assert_eq!(
            resolve_download_base(&headers(&[]), None),
            "http://localhost"
        );
    }
}
