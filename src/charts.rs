use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use futures_util::stream::{self, StreamExt};
use serde::Serialize;
use serde_json::Value;

use crate::blocking;
use crate::chart_package::{read_chart_metadata, ChartMetadata, ChartPackageError};
use crate::openlist::{OpenListClient, OpenListError, OpenListFile, OpenListUploadOptions};
use crate::paths::{
    build_download_url, cloud_display_path, is_valid_entry_name, join_openlist_path,
    normalize_openlist_path, parent_openlist_path, resolve_cloud_openlist_path, resolve_local_path,
    ENTRY_NAME_MAX_BYTES,
};
use crate::validation::normalize_username;

const MAX_DEPTH: u32 = 8;
const MAX_FILES: usize = 5000;
const METADATA_CONCURRENCY: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ChartStatus {
    Pending,
    Published,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChartRecord {
    pub name: String,
    pub path: String,
    pub title: String,
    pub creator: String,
    pub size: i64,
    pub modified: String,
    pub status: ChartStatus,
    pub url: String,
}

#[derive(Debug, Clone)]
pub struct ChartListResult {
    pub charts: Vec<ChartRecord>,
    pub skipped: usize,
}

#[derive(Debug)]
pub struct ChartUploadParams {
    pub username: String,
    pub name: Option<String>,
    pub length: Option<i64>,
    pub body: Body,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartUploadResult {
    pub ok: bool,
    pub name: String,
    pub path: String,
    pub title: String,
    pub renamed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChartError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl ChartError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
        }
    }

    fn internal() -> Self {
        Self::new(500, "internal_error", "internal server error")
    }
}

impl std::fmt::Display for ChartError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ChartError {}

impl From<OpenListError> for ChartError {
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
        ChartError::new(status, code, error.message)
    }
}

struct ChartRoot {
    name: &'static str,
    path: String,
    status: ChartStatus,
}

struct ChartCandidate {
    path: String,
    file: OpenListFile,
    status: ChartStatus,
}

pub struct ChartService {
    openlist: Arc<OpenListClient>,
    local_root: PathBuf,
    base_path: String,
    upload_max_bytes: u64,
    task_timeout_ms: u64,
    roots: Vec<ChartRoot>,
}

impl ChartService {
    pub fn new(
        openlist: Arc<OpenListClient>,
        local_root: PathBuf,
        base_path: &str,
        upload_max_bytes: u64,
        task_timeout_ms: u64,
    ) -> Self {
        let base_path = normalize_openlist_path(base_path).unwrap_or_else(|_| "/".to_string());
        let roots = [
            ("Pending", ChartStatus::Pending),
            ("Sympathy", ChartStatus::Published),
            ("Album", ChartStatus::Published),
        ]
        .into_iter()
        .map(|(name, status)| ChartRoot {
            name,
            path: join_openlist_path(&base_path, &format!("/SongPackages/{name}"))
                .unwrap_or_else(|_| format!("/SongPackages/{name}")),
            status,
        })
        .collect();

        Self {
            openlist,
            local_root,
            base_path,
            upload_max_bytes,
            task_timeout_ms,
            roots,
        }
    }

    pub async fn list_mine(
        &self,
        username: &str,
        site_url: &str,
    ) -> Result<ChartListResult, ChartError> {
        let target = normalize_username(username);
        let mut candidates = Vec::new();

        for root in &self.roots {
            let found = self.collect_packages(&root.path).await?;
            for (path, file) in found {
                candidates.push(ChartCandidate {
                    path,
                    file,
                    status: root.status,
                });
            }
        }

        let mut metadata: Vec<Option<ChartMetadata>> = vec![None; candidates.len()];
        let local_root = self.local_root.clone();
        let base_path = self.base_path.clone();
        let paths: Vec<(usize, String)> = candidates
            .iter()
            .enumerate()
            .map(|(index, candidate)| (index, candidate.path.clone()))
            .collect();
        let mut evaluations = stream::iter(paths)
            .map(move |(index, path)| {
                let local_root = local_root.clone();
                let base_path = base_path.clone();
                async move {
                    let local = resolve_local_path(&local_root, &base_path, &path);
                    let metadata = match local {
                        Ok(local) => blocking::run(move || read_chart_metadata(&local))
                            .await
                            .ok(),
                        Err(_) => None,
                    };
                    (index, metadata)
                }
            })
            .buffer_unordered(METADATA_CONCURRENCY);
        while let Some((index, found)) = evaluations.next().await {
            metadata[index] = found;
        }

        let mut charts = Vec::new();
        let mut skipped = 0usize;
        for (candidate, metadata) in candidates.iter().zip(metadata.iter()) {
            let Some(metadata) = metadata else {
                skipped += 1;
                continue;
            };
            if metadata.creator.is_empty() || normalize_username(&metadata.creator) != target {
                continue;
            }
            charts.push(ChartRecord {
                name: candidate.file.name.clone(),
                path: self.display(&candidate.path)?,
                title: if metadata.title.is_empty() {
                    candidate.file.name.clone()
                } else {
                    metadata.title.clone()
                },
                creator: metadata.creator.clone(),
                size: candidate.file.size,
                modified: candidate.file.modified.clone().unwrap_or_default(),
                status: candidate.status,
                url: build_download_url(site_url, &candidate.path, candidate.file.sign.as_deref())
                    .map_err(|_| ChartError::internal())?,
            });
        }

        charts.sort_by(|left, right| {
            crate::http::js_compare(&right.modified, &left.modified)
                .then_with(|| crate::http::js_compare(&left.name, &right.name))
        });

        Ok(ChartListResult { charts, skipped })
    }

    pub async fn upload(&self, params: ChartUploadParams) -> Result<ChartUploadResult, ChartError> {
        let original_name = require_package_name(params.name.as_deref())?;
        let length = match params.length {
            Some(length) if length >= 0 => length as u64,
            _ => {
                return Err(ChartError::new(
                    411,
                    "length_required",
                    "缺少 Content-Length 请求头",
                ))
            }
        };
        if length > self.upload_max_bytes {
            return Err(upload_too_large(self.upload_max_bytes));
        }

        let pending = self
            .roots
            .iter()
            .find(|root| root.name == "Pending")
            .ok_or_else(ChartError::internal)?;
        let pending_path = pending.path.clone();

        let temp_directory = tempfile::Builder::new()
            .prefix("lpservice-chart-")
            .tempdir()
            .map_err(|error| {
                tracing::error!(error = %error, "failed to create the chart temp directory");
                ChartError::internal()
            })?;
        let temp_file = temp_directory.path().join("package.lpz");

        let received = write_upload(params.body, &temp_file, self.upload_max_bytes).await?;
        if received != length {
            return Err(ChartError::new(
                400,
                "length_mismatch",
                "上传的数据长度与 Content-Length 不一致",
            ));
        }

        let metadata = {
            let path = temp_file.clone();
            blocking::run(move || read_chart_metadata(&path))
                .await
                .map_err(|error| invalid_chart_package(error))?
        };
        if metadata.creator.is_empty()
            || normalize_username(&metadata.creator) != normalize_username(&params.username)
        {
            return Err(ChartError::new(
                403,
                "creator_mismatch",
                "chart.lp 中的 Creator 与当前账户用户名不一致",
            ));
        }

        let existing = self.list_package_names(&pending_path).await?;
        let target_name = resolve_unique_name(&original_name, &existing)?;
        let target_path =
            join_openlist_path(&pending_path, &target_name).map_err(|_| ChartError::internal())?;

        let file = tokio::fs::File::open(&temp_file).await.map_err(|error| {
            tracing::error!(error = %error, "failed to reopen the chart package");
            ChartError::new(500, "internal_error", "上传的谱面文件不可用")
        })?;
        let stream = tokio_util::io::ReaderStream::new(file);
        self.openlist
            .upload_stream(
                &target_path,
                reqwest::Body::wrap_stream(stream),
                OpenListUploadOptions {
                    length: received,
                    overwrite: false,
                    sha256: None,
                    task_timeout_ms: self.task_timeout_ms,
                },
            )
            .await?;

        Ok(ChartUploadResult {
            ok: true,
            name: target_name.clone(),
            path: self.display(&target_path)?,
            title: if metadata.title.is_empty() {
                target_name.clone()
            } else {
                metadata.title.clone()
            },
            renamed: target_name != original_name,
        })
    }

    pub async fn remove(&self, username: &str, body: &Value) -> Result<String, ChartError> {
        let input = require_object(body)?;
        let raw = match input.get("path") {
            Some(Value::String(value)) if !value.trim().is_empty() => value.clone(),
            _ => return Err(ChartError::new(400, "invalid_input", "缺少谱面路径")),
        };
        let full = resolve_cloud_openlist_path(&self.base_path, Some(&raw))
            .map_err(|_| ChartError::new(400, "invalid_input", "谱面路径无效"))?;
        let name = full.rsplit('/').next().unwrap_or("").to_string();
        if !is_lpz_name(&name) {
            return Err(ChartError::new(400, "invalid_input", "只能删除 .lpz 文件"));
        }
        if self.root_for(&full).is_none() {
            return Err(ChartError::new(
                403,
                "forbidden",
                "只能删除谱面目录中的文件",
            ));
        }

        let local = resolve_local_path(&self.local_root, &self.base_path, &full)
            .map_err(|_| ChartError::new(403, "forbidden", "无法验证谱面作者，不能删除"))?;
        let metadata = blocking::run(move || {
            if !local.exists() {
                return Err(true);
            }
            read_chart_metadata(&local).map_err(|_| false)
        })
        .await;
        let metadata = match metadata {
            Ok(metadata) => metadata,
            Err(true) => return Err(ChartError::new(404, "chart_not_found", "谱面文件不存在")),
            Err(false) => {
                return Err(ChartError::new(
                    403,
                    "forbidden",
                    "无法验证谱面作者，不能删除",
                ))
            }
        };
        if metadata.creator.is_empty()
            || normalize_username(&metadata.creator) != normalize_username(username)
        {
            return Err(ChartError::new(403, "forbidden", "只能删除自己上传的谱面"));
        }

        let parent = parent_openlist_path(&full).map_err(|_| ChartError::internal())?;
        self.openlist.remove(&parent, &[name]).await?;
        self.display(&full)
    }

    async fn collect_packages(
        &self,
        root: &str,
    ) -> Result<Vec<(String, OpenListFile)>, ChartError> {
        let mut found = Vec::new();
        let mut pending = vec![(root.to_string(), 0u32)];

        while let Some((directory, depth)) = pending.pop() {
            if depth > MAX_DEPTH || found.len() >= MAX_FILES {
                break;
            }
            let files = match self.openlist.list_files(&directory).await {
                Ok(files) => files,
                Err(error) if error.status == 404 => continue,
                Err(error) => return Err(error.into()),
            };
            for file in files {
                if found.len() >= MAX_FILES {
                    break;
                }
                let full = join_openlist_path(&directory, &file.name)
                    .map_err(|_| ChartError::internal())?;
                if file.is_dir {
                    pending.push((full, depth + 1));
                } else if is_lpz_name(&file.name) {
                    found.push((full, file));
                }
            }
        }
        Ok(found)
    }

    async fn list_package_names(&self, directory: &str) -> Result<HashSet<String>, ChartError> {
        let files = match self.openlist.list_files(directory).await {
            Ok(files) => files,
            Err(error) if error.status == 404 => {
                self.openlist.make_directory(directory).await?;
                Vec::new()
            }
            Err(error) => return Err(error.into()),
        };
        Ok(files.iter().map(|file| file.name.to_lowercase()).collect())
    }

    fn root_for(&self, full_path: &str) -> Option<&ChartRoot> {
        self.roots
            .iter()
            .find(|root| full_path.starts_with(&format!("{}/", root.path)))
    }

    fn display(&self, full_path: &str) -> Result<String, ChartError> {
        cloud_display_path(&self.base_path, full_path)
            .map_err(|_| ChartError::new(404, "not_found", "path is outside the cloud root"))
    }
}

async fn write_upload(
    body: Body,
    path: &std::path::Path,
    max_bytes: u64,
) -> Result<u64, ChartError> {
    use tokio::io::AsyncWriteExt;

    let mut file = tokio::fs::File::create(path).await.map_err(|error| {
        tracing::error!(error = %error, "failed to create the chart temp file");
        ChartError::internal()
    })?;
    let mut stream = body.into_data_stream();
    let mut received = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| {
            tracing::error!(error = %error, "failed to read the chart upload");
            ChartError::internal()
        })?;
        received += chunk.len() as u64;
        if received > max_bytes {
            return Err(upload_too_large(max_bytes));
        }
        file.write_all(&chunk).await.map_err(|error| {
            tracing::error!(error = %error, "failed to write the chart temp file");
            ChartError::internal()
        })?;
    }
    file.flush().await.map_err(|error| {
        tracing::error!(error = %error, "failed to flush the chart temp file");
        ChartError::internal()
    })?;
    Ok(received)
}

fn invalid_chart_package(error: ChartPackageError) -> ChartError {
    ChartError::new(
        400,
        "invalid_chart_package",
        format!("无法读取 chart.lp：{error}"),
    )
}

fn require_package_name(value: Option<&str>) -> Result<String, ChartError> {
    let Some(value) = value else {
        return Err(ChartError::new(400, "invalid_name", "缺少文件名"));
    };
    let name = value.trim();
    if !is_valid_entry_name(name) {
        return Err(ChartError::new(400, "invalid_name", "文件名无效"));
    }
    if !is_lpz_name(name) {
        return Err(ChartError::new(400, "invalid_name", "只能上传 .lpz 文件"));
    }
    Ok(name.to_string())
}

fn resolve_unique_name(name: &str, taken: &HashSet<String>) -> Result<String, ChartError> {
    if !taken.contains(&name.to_lowercase()) {
        return Ok(name.to_string());
    }

    let (base, extension) = match name.rfind('.') {
        Some(index) if index > 0 => (&name[..index], &name[index..]),
        _ => (name, ""),
    };
    for index in 1..10000usize {
        let suffix = format!(" ({index}){extension}");
        if suffix.len() >= ENTRY_NAME_MAX_BYTES {
            continue;
        }
        let available = ENTRY_NAME_MAX_BYTES - suffix.len();
        let candidate = format!("{}{}", truncate_utf8(base, available), suffix);
        if !taken.contains(&candidate.to_lowercase()) {
            return Ok(candidate);
        }
    }
    Err(ChartError::new(
        409,
        "name_conflict",
        "无法生成可用的文件名",
    ))
}

fn truncate_utf8(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let mut result = String::new();
    for character in value.chars() {
        if result.len() + character.len_utf8() > max_bytes {
            break;
        }
        result.push(character);
    }
    result
}

fn is_lpz_name(name: &str) -> bool {
    name.to_lowercase().ends_with(".lpz")
}

fn require_object(value: &Value) -> Result<&serde_json::Map<String, Value>, ChartError> {
    value
        .as_object()
        .ok_or_else(|| ChartError::new(400, "invalid_input", "请求体必须是 JSON 对象"))
}

fn upload_too_large(max_bytes: u64) -> ChartError {
    ChartError::new(
        413,
        "upload_too_large",
        format!("谱面文件不能超过 {max_bytes} 字节"),
    )
}
