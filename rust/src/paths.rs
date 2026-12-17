use std::fmt;
use std::path::{Component, Path, PathBuf};

use url::Url;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathError {
    message: String,
}

impl PathError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for PathError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for PathError {}

pub const ENTRY_NAME_MAX_BYTES: usize = 255;

pub fn normalize_openlist_path(raw: &str) -> Result<String, PathError> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Ok("/".to_string());
    }
    let with_leading = if trimmed.starts_with('/') {
        trimmed
    } else {
        format!("/{trimmed}")
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in with_leading.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(PathError::new(format!("invalid OpenList path: {raw}")));
        }
        parts.push(part);
    }
    if parts.is_empty() {
        Ok("/".to_string())
    } else {
        Ok(format!("/{}", parts.join("/")))
    }
}

pub fn join_openlist_path(base_path: &str, relative_path: &str) -> Result<String, PathError> {
    let base = normalize_openlist_path(base_path)?;
    let relative = normalize_openlist_path(relative_path)?;
    if base == "/" {
        return Ok(relative);
    }
    if relative == "/" {
        return Ok(base);
    }
    Ok(format!("{base}{relative}"))
}

pub fn strip_openlist_base_path(base_path: &str, openlist_path: &str) -> Result<String, PathError> {
    let base = normalize_openlist_path(base_path)?;
    let full = normalize_openlist_path(openlist_path)?;
    if base == "/" {
        return Ok(full);
    }
    if full == base {
        return Ok("/".to_string());
    }
    if !full.starts_with(&format!("{base}/")) {
        return Err(PathError::new(format!(
            "path {full} is outside OpenList mount {base}"
        )));
    }
    Ok(full[base.len()..].to_string())
}

pub fn display_openlist_path(openlist_path: &str) -> Result<String, PathError> {
    let normalized = normalize_openlist_path(openlist_path)?;
    Ok(normalized.trim_start_matches('/').to_string())
}

/// Lexically resolves a path against the current working directory, matching
/// the semantics of NodeJS `path.resolve` (no symlink resolution).
pub fn resolve_path(raw: &str) -> PathBuf {
    let candidate = Path::new(raw);
    let absolute = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(candidate)
    };
    lexical_normalize(&absolute)
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => result.push(prefix.as_os_str()),
            Component::RootDir => result.push(std::path::MAIN_SEPARATOR.to_string()),
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            Component::Normal(part) => result.push(part),
        }
    }
    result
}

pub fn resolve_local_path(
    local_root: &Path,
    base_path: &str,
    openlist_path: &str,
) -> Result<PathBuf, PathError> {
    let root = lexical_normalize(local_root);
    let relative = strip_openlist_base_path(base_path, openlist_path)?;
    let mut resolved = root.clone();
    for part in relative.split('/').filter(|part| !part.is_empty()) {
        resolved.push(part);
    }
    if resolved == root || !resolved.starts_with(&root) {
        return Err(PathError::new(format!(
            "refusing to access path outside {}: {openlist_path}",
            root.display()
        )));
    }
    Ok(resolved)
}

pub fn resolve_cloud_openlist_path(
    base_path: &str,
    raw: Option<&str>,
) -> Result<String, PathError> {
    let value = raw.unwrap_or("");
    join_openlist_path(base_path, &normalize_openlist_path(value)?)
}

pub fn cloud_display_path(base_path: &str, openlist_path: &str) -> Result<String, PathError> {
    strip_openlist_base_path(base_path, openlist_path)
}

pub fn is_valid_entry_name(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." {
        return false;
    }
    if name
        .chars()
        .any(|c| c == '/' || c == '\\' || c.is_control() || c == '\u{7f}')
    {
        return false;
    }
    name.len() <= ENTRY_NAME_MAX_BYTES
}

pub fn parent_openlist_path(openlist_path: &str) -> Result<String, PathError> {
    let normalized = normalize_openlist_path(openlist_path)?;
    match normalized.rfind('/') {
        Some(index) if index > 0 => Ok(normalized[..index].to_string()),
        _ => Ok("/".to_string()),
    }
}

pub fn encode_openlist_path(openlist_path: &str) -> Result<String, PathError> {
    let normalized = normalize_openlist_path(openlist_path)?;
    Ok(normalized
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(encode_uri_component)
        .collect::<Vec<_>>()
        .join("/"))
}

fn encode_uri_component(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.as_bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            encoded.push(*byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn encode_query_value(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        let keep = byte.is_ascii_alphanumeric() || matches!(byte, b'*' | b'-' | b'.' | b'_');
        if keep {
            encoded.push(*byte as char);
        } else if *byte == b' ' {
            encoded.push('+');
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

pub fn build_download_url(
    site_url: &str,
    openlist_path: &str,
    sign: Option<&str>,
) -> Result<String, PathError> {
    let base = site_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(PathError::new("download site URL is empty"));
    }
    let encoded = encode_openlist_path(openlist_path)?;
    let mut url = format!("{base}/d/{encoded}");
    if let Some(sign) = sign.filter(|value| !value.is_empty()) {
        url.push_str("?sign=");
        url.push_str(&encode_query_value(sign));
    }
    if Url::parse(&url).is_err() {
        return Err(PathError::new(format!("invalid download URL: {url}")));
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_path_handles_slashes_and_dots() {
        assert_eq!(normalize_openlist_path("").unwrap(), "/");
        assert_eq!(normalize_openlist_path("/").unwrap(), "/");
        assert_eq!(
            normalize_openlist_path("SongPackages/Sympathy").unwrap(),
            "/SongPackages/Sympathy"
        );
        assert_eq!(
            normalize_openlist_path("//SongPackages//Sympathy/").unwrap(),
            "/SongPackages/Sympathy"
        );
        assert_eq!(
            normalize_openlist_path("SongPackages\\Sympathy").unwrap(),
            "/SongPackages/Sympathy"
        );
        assert!(normalize_openlist_path("/SongPackages/../secret")
            .unwrap_err()
            .to_string()
            .contains("invalid OpenList path"));
    }

    #[test]
    fn join_path_combines_mount_and_module() {
        assert_eq!(
            join_openlist_path("/", "SongPackages/Sympathy").unwrap(),
            "/SongPackages/Sympathy"
        );
        assert_eq!(
            join_openlist_path("/local", "SongPackages/Sympathy").unwrap(),
            "/local/SongPackages/Sympathy"
        );
    }

    #[test]
    fn strip_path_returns_relative_to_mount() {
        assert_eq!(
            strip_openlist_base_path("/", "/SongPackages/Sympathy/a.zip").unwrap(),
            "/SongPackages/Sympathy/a.zip"
        );
        assert_eq!(
            strip_openlist_base_path("/local", "/local/SongPackages/Sympathy/a.zip").unwrap(),
            "/SongPackages/Sympathy/a.zip"
        );
        assert!(
            strip_openlist_base_path("/local", "/other/SongPackages/a.zip")
                .unwrap_err()
                .to_string()
                .contains("outside OpenList mount")
        );
    }

    #[test]
    fn display_path_removes_leading_slash() {
        assert_eq!(
            display_openlist_path("/SongPackages/Sympathy/a.zip").unwrap(),
            "SongPackages/Sympathy/a.zip"
        );
    }

    #[test]
    fn local_path_maps_onto_root_and_blocks_escape() {
        let directory = tempfile::tempdir().unwrap();
        let local_root = directory.path();

        assert_eq!(
            resolve_local_path(local_root, "/", "/SongPackages/Sympathy/a.zip").unwrap(),
            local_root
                .join("SongPackages")
                .join("Sympathy")
                .join("a.zip")
        );
        assert_eq!(
            resolve_local_path(local_root, "/local", "/local/SongPackages/Sympathy/a.zip").unwrap(),
            local_root
                .join("SongPackages")
                .join("Sympathy")
                .join("a.zip")
        );
        assert!(
            resolve_local_path(local_root, "/", "/SongPackages/../secret")
                .unwrap_err()
                .to_string()
                .contains("invalid OpenList path")
        );
    }

    #[test]
    fn entry_names_reject_separators_and_long_names() {
        assert!(is_valid_entry_name("a.zip"));
        assert!(is_valid_entry_name("中文 名.zip"));
        assert!(!is_valid_entry_name(""));
        assert!(!is_valid_entry_name("."));
        assert!(!is_valid_entry_name(".."));
        assert!(!is_valid_entry_name("a/b"));
        assert!(!is_valid_entry_name("a\\b"));
        assert!(!is_valid_entry_name("a\u{7f}b"));
        assert!(!is_valid_entry_name(&"a".repeat(256)));
        assert!(is_valid_entry_name(&"a".repeat(255)));
    }

    #[test]
    fn parent_path_moves_up_one_level() {
        assert_eq!(parent_openlist_path("/a/b/c.zip").unwrap(), "/a/b");
        assert_eq!(parent_openlist_path("/a").unwrap(), "/");
        assert_eq!(parent_openlist_path("/").unwrap(), "/");
    }

    #[test]
    fn download_url_encodes_segments_and_signature() {
        assert_eq!(
            build_download_url(
                "https://pan.example.com/",
                "/SongPackages/Sympathy/a b#1.zip",
                None
            )
            .unwrap(),
            "https://pan.example.com/d/SongPackages/Sympathy/a%20b%231.zip"
        );
        assert_eq!(
            build_download_url(
                "https://pan.example.com",
                "/SongPackages/Sympathy/中文.zip",
                Some("sig+/=")
            )
            .unwrap(),
            "https://pan.example.com/d/SongPackages/Sympathy/%E4%B8%AD%E6%96%87.zip?sign=sig%2B%2F%3D"
        );
        assert_eq!(
            build_download_url("https://pan.example.com/alist", "/SongPackages/a.zip", None)
                .unwrap(),
            "https://pan.example.com/alist/d/SongPackages/a.zip"
        );
        assert_eq!(
            encode_openlist_path("/SongPackages/中文/a.zip").unwrap(),
            "SongPackages/%E4%B8%AD%E6%96%87/a.zip"
        );
        assert!(build_download_url(" ", "/a.zip", None).is_err());
    }
}
