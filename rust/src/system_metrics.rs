use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;

use crate::blocking;
use crate::time::{iso_at, Clock};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuMetrics {
    pub usage_percent: f64,
    pub cores: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryMetrics {
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub free_bytes: u64,
    pub usage_percent: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskMetrics {
    pub path: String,
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub available_bytes: u64,
    pub usage_percent: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadMetrics {
    pub one: f64,
    pub five: f64,
    pub fifteen: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMetrics {
    pub sampled_at: String,
    pub hostname: String,
    pub platform: String,
    pub arch: String,
    pub uptime_seconds: u64,
    pub cpu: CpuMetrics,
    pub memory: MemoryMetrics,
    pub disk: Option<DiskMetrics>,
    pub load: LoadMetrics,
}

#[derive(Clone)]
pub struct SystemMetricsService {
    disk_root: PathBuf,
    cpu_sample: Duration,
    clock: Clock,
}

impl SystemMetricsService {
    pub fn new(disk_root: impl Into<PathBuf>, cpu_sample: Option<Duration>) -> Self {
        Self {
            disk_root: disk_root.into(),
            cpu_sample: cpu_sample.unwrap_or(Duration::from_millis(120)),
            clock: crate::time::system_clock(),
        }
    }

    pub async fn get(&self) -> SystemMetrics {
        let disk_root = self.disk_root.clone();
        let sample = self.cpu_sample;
        let metrics = blocking::run(move || collect(&disk_root, sample)).await;
        SystemMetrics {
            sampled_at: iso_at((self.clock)()),
            ..metrics
        }
    }
}

fn collect(disk_root: &PathBuf, sample: Duration) -> SystemMetrics {
    let before = cpu_snapshot();
    std::thread::sleep(sample);
    let after = cpu_snapshot();

    let total = after.total.saturating_sub(before.total);
    let idle = after.idle.saturating_sub(before.idle);
    let usage = if total > 0 {
        round((1.0 - idle as f64 / total as f64).max(0.0) * 100.0)
    } else {
        0.0
    };

    let memory = read_memory();
    let load = read_load();

    SystemMetrics {
        sampled_at: String::new(),
        hostname: hostname(),
        platform: platform().to_string(),
        arch: arch().to_string(),
        uptime_seconds: uptime_seconds(),
        cpu: CpuMetrics {
            usage_percent: usage,
            cores: cpu_count(),
        },
        memory,
        disk: read_disk(disk_root),
        load,
    }
}

fn round(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

#[derive(Debug, Clone, Copy, Default)]
struct CpuSnapshot {
    idle: u64,
    total: u64,
}

#[cfg(target_os = "linux")]
fn cpu_snapshot() -> CpuSnapshot {
    let raw = match std::fs::read_to_string("/proc/stat") {
        Ok(raw) => raw,
        Err(_) => return CpuSnapshot::default(),
    };
    let Some(line) = raw.lines().find(|line| line.starts_with("cpu ")) else {
        return CpuSnapshot::default();
    };
    let values: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|value| value.parse().ok())
        .collect();
    // NodeJS os.cpus() exposes user, nice, sys, idle and irq only.
    let get = |index: usize| values.get(index).copied().unwrap_or(0);
    let (user, nice, system, idle, irq) = (get(0), get(1), get(2), get(3), get(5));
    CpuSnapshot {
        idle,
        total: user + nice + system + idle + irq,
    }
}

#[cfg(not(target_os = "linux"))]
fn cpu_snapshot() -> CpuSnapshot {
    CpuSnapshot::default()
}

#[cfg(target_os = "linux")]
fn cpu_count() -> usize {
    let raw = std::fs::read_to_string("/proc/stat").unwrap_or_default();
    let mut cores = raw.lines().filter(|line| line.starts_with("cpu")).count();
    if cores > 0 {
        cores -= 1;
    }
    if cores > 0 {
        cores
    } else {
        std::thread::available_parallelism()
            .map(|value| value.get())
            .unwrap_or(1)
    }
}

#[cfg(not(target_os = "linux"))]
fn cpu_count() -> usize {
    std::thread::available_parallelism()
        .map(|value| value.get())
        .unwrap_or(1)
}

#[cfg(target_os = "linux")]
fn read_memory() -> MemoryMetrics {
    let raw = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let mut total_kib = 0u64;
    let mut free_kib = 0u64;
    for line in raw.lines() {
        let mut parts = line.split_whitespace();
        match parts.next() {
            Some("MemTotal:") => total_kib = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0),
            Some("MemFree:") => free_kib = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0),
            _ => {}
        }
    }
    build_memory(total_kib * 1024, free_kib * 1024)
}

#[cfg(not(target_os = "linux"))]
fn read_memory() -> MemoryMetrics {
    build_memory(0, 0)
}

fn build_memory(total_bytes: u64, free_bytes: u64) -> MemoryMetrics {
    let used_bytes = total_bytes.saturating_sub(free_bytes);
    MemoryMetrics {
        total_bytes,
        used_bytes,
        free_bytes,
        usage_percent: if total_bytes > 0 {
            round(used_bytes as f64 / total_bytes as f64 * 100.0)
        } else {
            0.0
        },
    }
}

#[cfg(target_os = "linux")]
fn read_load() -> LoadMetrics {
    let raw = std::fs::read_to_string("/proc/loadavg").unwrap_or_default();
    let values: Vec<f64> = raw
        .split_whitespace()
        .take(3)
        .filter_map(|value| value.parse().ok())
        .collect();
    LoadMetrics {
        one: round(values.first().copied().unwrap_or(0.0)),
        five: round(values.get(1).copied().unwrap_or(0.0)),
        fifteen: round(values.get(2).copied().unwrap_or(0.0)),
    }
}

#[cfg(not(target_os = "linux"))]
fn read_load() -> LoadMetrics {
    LoadMetrics {
        one: 0.0,
        five: 0.0,
        fifteen: 0.0,
    }
}

#[cfg(target_os = "linux")]
fn uptime_seconds() -> u64 {
    let raw = std::fs::read_to_string("/proc/uptime").unwrap_or_default();
    raw.split_whitespace()
        .next()
        .and_then(|value| value.parse::<f64>().ok())
        .map(|value| value.round() as u64)
        .unwrap_or(0)
}

#[cfg(not(target_os = "linux"))]
fn uptime_seconds() -> u64 {
    0
}

#[cfg(target_os = "linux")]
fn read_disk(root: &PathBuf) -> Option<DiskMetrics> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let path = CString::new(root.as_os_str().as_bytes()).ok()?;
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    let result = unsafe { libc::statvfs(path.as_ptr(), &mut stats) };
    if result != 0 {
        return None;
    }

    let block_size = stats.f_bsize as u64;
    let total_bytes = stats.f_blocks as u64 * block_size;
    let available_bytes = stats.f_bavail as u64 * block_size;
    let used_bytes = (stats.f_blocks as u64).saturating_sub(stats.f_bfree as u64) * block_size;
    Some(DiskMetrics {
        path: root.display().to_string(),
        total_bytes,
        used_bytes,
        available_bytes,
        usage_percent: if total_bytes > 0 {
            round(used_bytes as f64 / total_bytes as f64 * 100.0)
        } else {
            0.0
        },
    })
}

#[cfg(not(target_os = "linux"))]
fn read_disk(_root: &PathBuf) -> Option<DiskMetrics> {
    None
}

#[cfg(target_os = "linux")]
fn hostname() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .map(|value| value.trim().to_string())
        .unwrap_or_else(|_| "localhost".to_string())
}

#[cfg(not(target_os = "linux"))]
fn hostname() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "localhost".to_string())
}

fn platform() -> &'static str {
    if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        std::env::consts::OS
    }
}

/// NodeJS reports `process.arch` names such as `x64` instead of `x86_64`.
fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        "arm" => "arm",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_to_one_decimal_like_javascript() {
        assert_eq!(round(12.34), 12.3);
        assert_eq!(round(12.35), 12.4);
        assert_eq!(round(0.0), 0.0);
    }

    #[test]
    fn maps_node_architecture_names() {
        assert!(matches!(
            arch(),
            "x64" | "arm64" | "ia32" | "arm" | "s390x" | "ppc64" | "riscv64"
        ));
    }
}
