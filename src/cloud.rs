use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::Value;

use crate::openlist::{
    OpenListClient, OpenListDirectoryEntry, OpenListError, OpenListFile, OpenListSearchEntry,
    OpenListTransferOptions, OpenListUploadOptions,
};
use crate::paths::{
    build_download_url, cloud_display_path, is_valid_entry_name, join_openlist_path,
    normalize_openlist_path, parent_openlist_path, resolve_cloud_openlist_path,
};

const MAX_PATH_LENGTH: usize = 4096;
const MAX_NAMES: usize = 1000;
const MAX_PER_PAGE: i64 = 1000;
const MAX_SEARCH_PER_PAGE: i64 = 200;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CloudAccess {
    pub reviewer: bool,
}

pub const FULL_CLOUD_ACCESS: CloudAccess = CloudAccess { reviewer: false };
pub const REVIEWER_CLOUD_ACCESS: CloudAccess = CloudAccess { reviewer: true };

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl CloudError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
        }
    }

    fn invalid_input(message: impl Into<String>) -> Self {
        Self::new(400, "invalid_input", message)
    }

    fn internal() -> Self {
        Self::new(500, "internal_error", "internal server error")
    }
}

impl std::fmt::Display for CloudError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CloudError {}

impl From<OpenListError> for CloudError {
    fn from(error: OpenListError) -> Self {
        let status = if (400..=599).contains(&error.status) {
            error.status
        } else {
            502
        };
        let code = if status == 404 {
            "not_found"
        } else {
            "openlist_error"
        };
        CloudError::new(status, code, error.message)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: i64,
    pub modified: String,
    pub created: String,
    #[serde(rename = "type")]
    pub entry_type: i64,
    pub hash_info: Option<Value>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudDirEntry {
    pub name: String,
    pub path: String,
    pub modified: String,
}

#[derive(Debug, Clone)]
pub struct CloudListResult {
    pub path: String,
    pub files: Vec<CloudEntry>,
    pub total: usize,
    pub write: bool,
    pub provider: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CloudDirectories {
    pub path: String,
    pub dirs: Vec<CloudDirEntry>,
}

#[derive(Debug, Clone)]
pub struct CloudSearchResult {
    pub files: Vec<CloudEntry>,
    pub total: usize,
}

#[derive(Debug, Clone)]
pub struct CloudListParams {
    pub path: Option<String>,
    pub page: i64,
    pub per_page: i64,
    pub refresh: bool,
}

#[derive(Debug, Clone)]
pub struct CloudSearchParams {
    pub parent: Option<String>,
    pub keywords: Option<String>,
    pub scope: u8,
    pub page: i64,
    pub per_page: i64,
}

#[derive(Debug, Clone)]
pub struct CloudUploadParams {
    pub path: Option<String>,
    pub overwrite: bool,
    pub length: Option<i64>,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CloudUploadResult {
    pub path: String,
    pub size: u64,
}

pub struct CloudService {
    openlist: Arc<OpenListClient>,
    base_path: String,
    reviewer_root: String,
    upload_max_bytes: u64,
    task_timeout_ms: u64,
}

impl CloudService {
    pub fn new(
        openlist: Arc<OpenListClient>,
        base_path: &str,
        upload_max_bytes: u64,
        task_timeout_ms: u64,
    ) -> Self {
        let base_path = normalize_openlist_path(base_path).unwrap_or_else(|_| "/".to_string());
        let reviewer_root = join_openlist_path(&base_path, "/SongPackages")
            .unwrap_or_else(|_| "/SongPackages".to_string());
        Self {
            openlist,
            base_path,
            reviewer_root,
            upload_max_bytes,
            task_timeout_ms,
        }
    }

    pub async fn list(
        &self,
        params: &CloudListParams,
        access: CloudAccess,
        site_url: &str,
    ) -> Result<CloudListResult, CloudError> {
        let full = self.resolve(params.path.as_deref())?;
        self.check_access(&full, access)?;
        let page = require_integer(params.page, "page", 1, MAX_SAFE_INTEGER)?;
        let per_page = require_integer(params.per_page, "perPage", 0, MAX_PER_PAGE)?;

        let listing = self
            .openlist
            .list_directory_with(&full, page as u64, per_page as usize, params.refresh)
            .await?;

        let mut files = Vec::with_capacity(listing.content.len());
        for file in &listing.content {
            let path = join_openlist_path(&full, &file.name).map_err(|_| CloudError::internal())?;
            files.push(self.to_entry_at(&path, file, site_url)?);
        }

        Ok(CloudListResult {
            path: self.display(&full)?,
            files,
            total: listing.total,
            write: listing.write,
            provider: listing.provider,
        })
    }

    pub async fn info(
        &self,
        path: Option<&str>,
        access: CloudAccess,
        site_url: &str,
    ) -> Result<CloudEntry, CloudError> {
        let full = self.resolve(path)?;
        self.check_access(&full, access)?;
        let info = self.openlist.get_info(&full).await?;
        self.to_entry_at(&full, &info, site_url)
    }

    pub async fn directories(
        &self,
        path: Option<&str>,
        access: CloudAccess,
    ) -> Result<CloudDirectories, CloudError> {
        let full = self.resolve(path)?;
        self.check_access(&full, access)?;
        let items = self.openlist.get_directories(&full).await?;

        let mut seen: HashSet<String> = HashSet::new();
        let mut dirs = Vec::new();
        for item in &items {
            let Some(item_path) = self.directory_item_path(&full, item) else {
                continue;
            };
            if !seen.insert(item_path.clone()) || !self.is_accessible(&item_path, access) {
                continue;
            }
            dirs.push(CloudDirEntry {
                name: item.name.clone(),
                path: self.display(&item_path)?,
                modified: item.modified.clone().unwrap_or_default(),
            });
        }

        Ok(CloudDirectories {
            path: self.display(&full)?,
            dirs,
        })
    }

    pub async fn search(
        &self,
        params: &CloudSearchParams,
        access: CloudAccess,
    ) -> Result<CloudSearchResult, CloudError> {
        let parent = self.resolve(params.parent.as_deref())?;
        self.check_access(&parent, access)?;

        let keywords = match params.keywords.as_deref() {
            Some(value) if !value.trim().is_empty() => value.trim().to_string(),
            _ => return Err(CloudError::invalid_input("keywords is required")),
        };
        if keywords.chars().count() > 256 {
            return Err(CloudError::invalid_input(
                "keywords must not exceed 256 characters",
            ));
        }
        let page = require_integer(params.page, "page", 1, MAX_SAFE_INTEGER)?;
        let per_page = require_integer(params.per_page, "perPage", 1, MAX_SEARCH_PER_PAGE)?;

        let result = self
            .openlist
            .search(
                &parent,
                &keywords,
                params.scope,
                page as u64,
                per_page as usize,
            )
            .await?;

        let mut files = Vec::new();
        for item in &result.content {
            if let Some(entry) = self.search_entry(&parent, item, access) {
                files.push(entry);
            }
        }
        Ok(CloudSearchResult {
            files,
            total: result.total,
        })
    }

    pub async fn make_directory(&self, body: &Value) -> Result<String, CloudError> {
        let input = require_object(body)?;
        let parent = self.resolve(optional_string(input, "parent")?.as_deref())?;
        let name = require_entry_name(input.get("name"))?;
        let full = join_openlist_path(&parent, &name).map_err(|_| CloudError::internal())?;

        self.openlist.make_directory(&full).await?;
        self.display(&full)
    }

    pub async fn rename(&self, body: &Value, access: CloudAccess) -> Result<String, CloudError> {
        let input = require_object(body)?;
        let full = self.resolve(optional_string(input, "path")?.as_deref())?;
        if full == self.base_path {
            return Err(CloudError::invalid_input(
                "the cloud root cannot be renamed",
            ));
        }
        self.ensure_file(&full, access).await?;
        let name = require_entry_name(input.get("name"))?;
        let overwrite = optional_boolean(input, "overwrite", false)?;

        self.openlist.rename(&full, &name, overwrite).await?;
        let parent = parent_openlist_path(&full).map_err(|_| CloudError::internal())?;
        let renamed = join_openlist_path(&parent, &name).map_err(|_| CloudError::internal())?;
        self.display(&renamed)
    }

    pub async fn move_entries(
        &self,
        body: &Value,
        access: CloudAccess,
    ) -> Result<usize, CloudError> {
        self.transfer(TransferKind::Move, body, access).await
    }

    pub async fn copy_entries(
        &self,
        body: &Value,
        access: CloudAccess,
    ) -> Result<usize, CloudError> {
        if access.reviewer {
            return Err(CloudError::new(
                403,
                "forbidden",
                "reviewers cannot copy files",
            ));
        }
        self.transfer(TransferKind::Copy, body, access).await
    }

    pub async fn remove(&self, body: &Value, access: CloudAccess) -> Result<usize, CloudError> {
        let input = require_object(body)?;
        let dir = self.resolve(optional_string(input, "dir")?.as_deref())?;
        let names = require_names(input.get("names"))?;
        self.check_access(&dir, access)?;
        if access.reviewer {
            for name in &names {
                let full = join_openlist_path(&dir, name).map_err(|_| CloudError::internal())?;
                self.ensure_file(&full, access).await?;
            }
        }

        self.openlist.remove(&dir, &names).await?;
        Ok(names.len())
    }

    pub async fn upload(
        &self,
        params: CloudUploadParams,
        body: Body,
    ) -> Result<CloudUploadResult, CloudError> {
        let full = self.resolve(params.path.as_deref())?;
        if full == self.base_path {
            return Err(CloudError::invalid_input(
                "upload path must point to a file",
            ));
        }
        let name = full.rsplit('/').next().unwrap_or("");
        if !is_valid_entry_name(name) {
            return Err(CloudError::invalid_input(
                "upload path must end with a valid file name",
            ));
        }

        let length = match params.length {
            Some(length) if length >= 0 => length as u64,
            _ => {
                return Err(CloudError::new(
                    411,
                    "length_required",
                    "Content-Length header is required",
                ))
            }
        };
        if length > self.upload_max_bytes {
            return Err(upload_too_large(self.upload_max_bytes));
        }

        let max_bytes = self.upload_max_bytes;
        let received = Arc::new(AtomicU64::new(0));
        let exceeded = Arc::new(AtomicBool::new(false));
        let limit_received = Arc::clone(&received);
        let limit_exceeded = Arc::clone(&exceeded);
        let stream = body.into_data_stream().map(move |chunk| {
            let chunk = chunk.map_err(|error| {
                std::io::Error::new(std::io::ErrorKind::Other, error.to_string())
            })?;
            let total =
                limit_received.fetch_add(chunk.len() as u64, Ordering::SeqCst) + chunk.len() as u64;
            if total > max_bytes {
                limit_exceeded.store(true, Ordering::SeqCst);
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    "upload_too_large",
                ));
            }
            Ok(chunk)
        });

        let upload = self
            .openlist
            .upload_stream(
                &full,
                reqwest::Body::wrap_stream(stream),
                OpenListUploadOptions {
                    length,
                    overwrite: params.overwrite,
                    sha256: params.sha256.as_deref(),
                    task_timeout_ms: self.task_timeout_ms,
                },
            )
            .await;

        if let Err(error) = upload {
            if exceeded.load(Ordering::SeqCst) {
                return Err(upload_too_large(self.upload_max_bytes));
            }
            return Err(error.into());
        }
        if exceeded.load(Ordering::SeqCst) {
            return Err(upload_too_large(self.upload_max_bytes));
        }

        Ok(CloudUploadResult {
            path: self.display(&full)?,
            size: length,
        })
    }

    async fn transfer(
        &self,
        kind: TransferKind,
        body: &Value,
        access: CloudAccess,
    ) -> Result<usize, CloudError> {
        let input = require_object(body)?;
        let src_dir = self.resolve(optional_string(input, "srcDir")?.as_deref())?;
        let dst_dir = self.resolve(optional_string(input, "dstDir")?.as_deref())?;
        let names = require_names(input.get("names"))?;
        let options = self.transfer_options(input)?;
        self.check_access(&src_dir, access)?;
        self.check_access(&dst_dir, access)?;

        if dst_dir == src_dir {
            return Err(CloudError::invalid_input(
                "destination directory must differ from the source directory",
            ));
        }
        for name in &names {
            let source = join_openlist_path(&src_dir, name).map_err(|_| CloudError::internal())?;
            if dst_dir == source || dst_dir.starts_with(&format!("{source}/")) {
                return Err(CloudError::invalid_input(format!(
                    "cannot {} '{name}' into itself",
                    kind.as_str()
                )));
            }
            if access.reviewer {
                self.ensure_file(&source, access).await?;
            }
        }

        match kind {
            TransferKind::Move => {
                self.openlist
                    .move_files(&src_dir, &dst_dir, &names, options)
                    .await?
            }
            TransferKind::Copy => {
                self.openlist
                    .copy_files(&src_dir, &dst_dir, &names, options)
                    .await?
            }
        }
        Ok(names.len())
    }

    fn transfer_options(
        &self,
        input: &serde_json::Map<String, Value>,
    ) -> Result<OpenListTransferOptions, CloudError> {
        let overwrite = optional_boolean(input, "overwrite", false)?;
        let skip_existing = optional_boolean(input, "skipExisting", false)?;
        if overwrite && skip_existing {
            return Err(CloudError::invalid_input(
                "overwrite and skipExisting cannot both be true",
            ));
        }
        Ok(OpenListTransferOptions {
            overwrite,
            skip_existing,
            merge: optional_boolean(input, "merge", false)?,
            task_timeout_ms: self.task_timeout_ms,
        })
    }

    fn check_access(&self, full_path: &str, access: CloudAccess) -> Result<(), CloudError> {
        if !access.reviewer {
            return Ok(());
        }
        if !self.is_accessible(full_path, access) {
            return Err(CloudError::new(
                403,
                "forbidden",
                "reviewers may only access the /SongPackages directory",
            ));
        }
        Ok(())
    }

    fn is_accessible(&self, full_path: &str, access: CloudAccess) -> bool {
        if !access.reviewer {
            return true;
        }
        full_path == self.reviewer_root
            || full_path.starts_with(&format!("{}/", self.reviewer_root))
    }

    async fn ensure_file(&self, full_path: &str, access: CloudAccess) -> Result<(), CloudError> {
        if !access.reviewer {
            return Ok(());
        }
        self.check_access(full_path, access)?;
        let info = self.openlist.get_info(full_path).await?;
        if info.is_dir {
            return Err(CloudError::new(
                403,
                "forbidden",
                "reviewers cannot rename, move or delete directories",
            ));
        }
        Ok(())
    }

    fn resolve(&self, raw: Option<&str>) -> Result<String, CloudError> {
        if let Some(raw) = raw {
            if raw.chars().count() > MAX_PATH_LENGTH {
                return Err(CloudError::new(400, "invalid_path", "path is too long"));
            }
        }
        resolve_cloud_openlist_path(&self.base_path, raw)
            .map_err(|_| CloudError::new(400, "invalid_path", "path is invalid"))
    }

    fn display(&self, full_path: &str) -> Result<String, CloudError> {
        cloud_display_path(&self.base_path, full_path)
            .map_err(|_| CloudError::new(404, "not_found", "path is outside the cloud root"))
    }

    fn to_entry_at(
        &self,
        full_path: &str,
        file: &OpenListFile,
        site_url: &str,
    ) -> Result<CloudEntry, CloudError> {
        let name = if file.name.is_empty() {
            full_path.rsplit('/').next().unwrap_or("").to_string()
        } else {
            file.name.clone()
        };
        let url = if file.is_dir {
            None
        } else {
            Some(
                build_download_url(site_url, full_path, file.sign.as_deref())
                    .map_err(|_| CloudError::internal())?,
            )
        };
        Ok(CloudEntry {
            name,
            path: self.display(full_path)?,
            is_dir: file.is_dir,
            size: file.size,
            modified: file.modified.clone().unwrap_or_default(),
            created: file.created.clone().unwrap_or_default(),
            entry_type: file.entry_type.unwrap_or(if file.is_dir { 1 } else { 0 }),
            hash_info: file.hash_info.clone(),
            url,
        })
    }

    fn search_entry(
        &self,
        parent: &str,
        item: &OpenListSearchEntry,
        access: CloudAccess,
    ) -> Option<CloudEntry> {
        let mut item_parent = parent.to_string();
        if let Some(raw_parent) = item.parent.as_deref().filter(|value| !value.is_empty()) {
            let normalized = normalize_openlist_path(raw_parent).ok()?;
            self.display(&normalized).ok()?;
            item_parent = normalized;
        }
        let full = join_openlist_path(&item_parent, &item.name).ok()?;
        self.display(&full).ok()?;
        self.check_access(&full, access).ok()?;
        Some(CloudEntry {
            name: item.name.clone(),
            path: self.display(&full).ok()?,
            is_dir: item.is_dir,
            size: item.size.unwrap_or(0),
            modified: String::new(),
            created: String::new(),
            entry_type: item.entry_type.unwrap_or(if item.is_dir { 1 } else { 0 }),
            hash_info: None,
            url: None,
        })
    }

    fn directory_item_path(
        &self,
        default_parent: &str,
        item: &OpenListDirectoryEntry,
    ) -> Option<String> {
        let mut candidates: Vec<String> = Vec::new();
        if let Some(path) = item.path.as_deref().filter(|value| !value.is_empty()) {
            candidates.push(path.to_string());
        }
        if let Some(parent) = item.parent.as_deref().filter(|value| !value.is_empty()) {
            if let Ok(joined) = join_openlist_path(parent, &item.name) {
                candidates.push(joined);
            }
        }
        if candidates.is_empty() {
            if let Ok(joined) = join_openlist_path(default_parent, &item.name) {
                candidates.push(joined);
            }
        }

        for candidate in candidates {
            if let Ok(full) = normalize_openlist_path(&candidate) {
                if self.display(&full).is_ok() {
                    return Some(full);
                }
            }
        }
        None
    }
}

#[derive(Debug, Clone, Copy)]
enum TransferKind {
    Move,
    Copy,
}

impl TransferKind {
    fn as_str(self) -> &'static str {
        match self {
            TransferKind::Move => "move",
            TransferKind::Copy => "copy",
        }
    }
}

fn upload_too_large(max_bytes: u64) -> CloudError {
    CloudError::new(
        413,
        "upload_too_large",
        format!("upload must not exceed {max_bytes} bytes"),
    )
}

fn require_object(value: &Value) -> Result<&serde_json::Map<String, Value>, CloudError> {
    value
        .as_object()
        .ok_or_else(|| CloudError::invalid_input("request body must be a JSON object"))
}

fn optional_string(
    input: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<Option<String>, CloudError> {
    match input.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(CloudError::invalid_input(format!(
            "{field} must be a string"
        ))),
    }
}

fn optional_boolean(
    input: &serde_json::Map<String, Value>,
    field: &str,
    fallback: bool,
) -> Result<bool, CloudError> {
    match input.get(field) {
        None | Some(Value::Null) => Ok(fallback),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(CloudError::invalid_input(format!(
            "{field} must be a boolean"
        ))),
    }
}

fn require_entry_name(value: Option<&Value>) -> Result<String, CloudError> {
    let Some(Value::String(value)) = value else {
        return Err(CloudError::invalid_input("name is required"));
    };
    let name = value.trim();
    if !is_valid_entry_name(name) {
        return Err(CloudError::invalid_input(
            "name must be a single path segment without slashes and at most 255 bytes",
        ));
    }
    Ok(name.to_string())
}

fn require_names(value: Option<&Value>) -> Result<Vec<String>, CloudError> {
    let Some(Value::Array(items)) = value else {
        return Err(CloudError::invalid_input("names must be a non-empty array"));
    };
    if items.is_empty() {
        return Err(CloudError::invalid_input("names must be a non-empty array"));
    }
    if items.len() > MAX_NAMES {
        return Err(CloudError::invalid_input(format!(
            "names must not contain more than {MAX_NAMES} entries"
        )));
    }

    let mut seen: HashSet<String> = HashSet::new();
    let mut names = Vec::new();
    for item in items {
        let name = require_entry_name(Some(item))?;
        if seen.insert(name.clone()) {
            names.push(name);
        }
    }
    Ok(names)
}

fn require_integer(value: i64, field: &str, min: i64, max: i64) -> Result<i64, CloudError> {
    if value < min || value > max {
        return Err(CloudError::invalid_input(format!(
            "{field} must be an integer between {min} and {max}"
        )));
    }
    Ok(value)
}
