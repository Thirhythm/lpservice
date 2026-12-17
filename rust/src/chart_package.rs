use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::Value;

use crate::validation::js_trim;

const EOCD_SIGNATURE: u32 = 0x0605_4b50;
const CENTRAL_DIRECTORY_SIGNATURE: u32 = 0x0201_4b50;
const LOCAL_FILE_SIGNATURE: u32 = 0x0403_4b50;
const EOCD_MIN_SIZE: u64 = 22;
const MAX_COMMENT_SIZE: u64 = 0xffff;
const MAX_CHART_BYTES: usize = 16 * 1024 * 1024;
const MAX_CENTRAL_DIRECTORY_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChartPackageError {
    message: String,
}

impl ChartPackageError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ChartPackageError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ChartPackageError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChartMetadata {
    pub creator: String,
    pub title: String,
}

pub fn read_chart_metadata(file_path: &Path) -> Result<ChartMetadata, ChartPackageError> {
    let content = read_chart_document(file_path)?;
    parse_chart_document(&content)
}

pub fn parse_chart_document(content: &[u8]) -> Result<ChartMetadata, ChartPackageError> {
    let text = std::str::from_utf8(content)
        .map_err(|_| ChartPackageError::new("chart.lp is not valid JSON"))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);

    let document: Value = serde_json::from_str(text)
        .map_err(|_| ChartPackageError::new("chart.lp is not valid JSON"))?;
    let general = document
        .get("General")
        .and_then(Value::as_object)
        .ok_or_else(|| ChartPackageError::new("chart.lp is missing the \"General\" object"))?;

    Ok(ChartMetadata {
        creator: general
            .get("Creator")
            .and_then(Value::as_str)
            .map(js_trim)
            .unwrap_or("")
            .to_string(),
        title: general
            .get("Title")
            .and_then(Value::as_str)
            .map(js_trim)
            .unwrap_or("")
            .to_string(),
    })
}

struct CentralDirectoryEntry {
    name: String,
    method: u16,
    compressed_size: u64,
    uncompressed_size: u64,
    local_offset: u64,
}

fn read_chart_document(file_path: &Path) -> Result<Vec<u8>, ChartPackageError> {
    let mut file =
        File::open(file_path).map_err(|error| ChartPackageError::new(error.to_string()))?;
    let size = file
        .metadata()
        .map_err(|error| ChartPackageError::new(error.to_string()))?
        .len();
    if size < EOCD_MIN_SIZE {
        return Err(ChartPackageError::new(
            "file is too small to be a .lpz archive",
        ));
    }

    let tail_length = size.min(EOCD_MIN_SIZE + MAX_COMMENT_SIZE);
    let mut tail = vec![0u8; tail_length as usize];
    read_exact_at(&mut file, &mut tail, size - tail_length)?;

    let eocd_index = find_end_of_central_directory(&tail).ok_or_else(|| {
        ChartPackageError::new("archive has no ZIP end-of-central-directory record")
    })?;
    let eocd_offset = size - tail_length + eocd_index as u64;

    let total_entries = read_u16(&tail, eocd_index + 10) as u64;
    let directory_size = read_u32(&tail, eocd_index + 12) as u64;
    let directory_offset = read_u32(&tail, eocd_index + 16) as u64;
    if total_entries == 0xffff || directory_size == 0xffff_ffff || directory_offset == 0xffff_ffff {
        return Err(ChartPackageError::new("ZIP64 archives are not supported"));
    }
    if directory_size == 0 || total_entries == 0 {
        return Err(ChartPackageError::new("archive is empty"));
    }
    if directory_size > MAX_CENTRAL_DIRECTORY_BYTES {
        return Err(ChartPackageError::new(
            "archive central directory is too large",
        ));
    }
    if directory_offset + directory_size > eocd_offset {
        return Err(ChartPackageError::new(
            "archive central directory is corrupt",
        ));
    }

    let mut directory = vec![0u8; directory_size as usize];
    read_exact_at(&mut file, &mut directory, directory_offset)?;
    let entry = select_chart_entry(parse_central_directory(&directory, total_entries as usize)?)?;

    if entry.uncompressed_size > MAX_CHART_BYTES as u64
        || entry.compressed_size > MAX_CHART_BYTES as u64
    {
        return Err(ChartPackageError::new("chart.lp is too large"));
    }

    let mut local_header = [0u8; 30];
    read_exact_at(&mut file, &mut local_header, entry.local_offset)?;
    if read_u32(&local_header, 0) != LOCAL_FILE_SIGNATURE {
        return Err(ChartPackageError::new("chart.lp local header is corrupt"));
    }
    let data_offset = entry.local_offset
        + 30
        + read_u16(&local_header, 26) as u64
        + read_u16(&local_header, 28) as u64;
    if data_offset + entry.compressed_size > size {
        return Err(ChartPackageError::new("chart.lp data is truncated"));
    }

    let mut data = vec![0u8; entry.compressed_size as usize];
    read_exact_at(&mut file, &mut data, data_offset)?;

    match entry.method {
        0 => Ok(data),
        8 => decompress(&data),
        method => Err(ChartPackageError::new(format!(
            "unsupported ZIP compression method {method}"
        ))),
    }
}

fn decompress(data: &[u8]) -> Result<Vec<u8>, ChartPackageError> {
    let mut decoder = flate2::read::DeflateDecoder::new(data);
    let mut output = Vec::new();
    let mut limited = decoder.by_ref().take(MAX_CHART_BYTES as u64 + 1);
    limited
        .read_to_end(&mut output)
        .map_err(|_| ChartPackageError::new("chart.lp could not be decompressed"))?;
    if output.len() > MAX_CHART_BYTES {
        return Err(ChartPackageError::new("chart.lp is too large"));
    }
    Ok(output)
}

fn find_end_of_central_directory(tail: &[u8]) -> Option<usize> {
    if tail.len() < EOCD_MIN_SIZE as usize {
        return None;
    }
    let mut index = tail.len() - EOCD_MIN_SIZE as usize;
    loop {
        if read_u32(tail, index) == EOCD_SIGNATURE {
            let comment_length = read_u16(tail, index + 20) as usize;
            if index + EOCD_MIN_SIZE as usize + comment_length == tail.len() {
                return Some(index);
            }
        }
        if index == 0 {
            return None;
        }
        index -= 1;
    }
}

fn parse_central_directory(
    directory: &[u8],
    total_entries: usize,
) -> Result<Vec<CentralDirectoryEntry>, ChartPackageError> {
    let mut entries = Vec::new();
    let mut offset = 0usize;

    for _ in 0..total_entries {
        if offset + 46 > directory.len() {
            return Err(ChartPackageError::new(
                "archive central directory is truncated",
            ));
        }
        if read_u32(directory, offset) != CENTRAL_DIRECTORY_SIGNATURE {
            return Err(ChartPackageError::new(
                "archive central directory is corrupt",
            ));
        }

        let flags = read_u16(directory, offset + 8);
        let method = read_u16(directory, offset + 10);
        let compressed_size = read_u32(directory, offset + 20) as u64;
        let uncompressed_size = read_u32(directory, offset + 24) as u64;
        let name_length = read_u16(directory, offset + 28) as usize;
        let extra_length = read_u16(directory, offset + 30) as usize;
        let comment_length = read_u16(directory, offset + 32) as usize;
        let local_offset = read_u32(directory, offset + 42) as u64;
        let next = offset + 46 + name_length + extra_length + comment_length;
        if next > directory.len() {
            return Err(ChartPackageError::new(
                "archive central directory is truncated",
            ));
        }
        if compressed_size == 0xffff_ffff
            || uncompressed_size == 0xffff_ffff
            || local_offset == 0xffff_ffff
        {
            return Err(ChartPackageError::new("ZIP64 archives are not supported"));
        }

        let name_bytes = &directory[offset + 46..offset + 46 + name_length];
        let name = if flags & 0x800 != 0 {
            String::from_utf8_lossy(name_bytes).to_string()
        } else {
            name_bytes.iter().map(|byte| *byte as char).collect()
        };
        if !name.ends_with('/') {
            entries.push(CentralDirectoryEntry {
                name,
                method,
                compressed_size,
                uncompressed_size,
                local_offset,
            });
        }
        offset = next;
    }

    Ok(entries)
}

fn select_chart_entry(
    mut entries: Vec<CentralDirectoryEntry>,
) -> Result<CentralDirectoryEntry, ChartPackageError> {
    entries.retain(|entry| chart_entry_rank(&entry.name) < 2);
    if entries.is_empty() {
        return Err(ChartPackageError::new("archive does not contain chart.lp"));
    }
    entries.sort_by(|left, right| {
        chart_entry_rank(&left.name)
            .cmp(&chart_entry_rank(&right.name))
            .then(left.name.len().cmp(&right.name.len()))
    });
    Ok(entries.remove(0))
}

fn chart_entry_rank(name: &str) -> u8 {
    let normalized = name.replace('\\', "/").to_lowercase();
    if normalized == "chart.lp" {
        0
    } else if normalized.ends_with("/chart.lp") {
        1
    } else {
        2
    }
}

fn read_exact_at(
    file: &mut File,
    buffer: &mut [u8],
    position: u64,
) -> Result<(), ChartPackageError> {
    file.seek(SeekFrom::Start(position))
        .map_err(|error| ChartPackageError::new(error.to_string()))?;
    let mut read = 0usize;
    while read < buffer.len() {
        match file.read(&mut buffer[read..]) {
            Ok(0) => return Err(ChartPackageError::new("archive is truncated")),
            Ok(count) => read += count,
            Err(error) => return Err(ChartPackageError::new(error.to_string())),
        }
    }
    Ok(())
}

fn read_u16(buffer: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([buffer[offset], buffer[offset + 1]])
}

fn read_u32(buffer: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        buffer[offset],
        buffer[offset + 1],
        buffer[offset + 2],
        buffer[offset + 3],
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::DeflateEncoder;
    use flate2::Compression;
    use std::io::Write;

    fn build_archive(name: &str, content: &[u8], compress: bool) -> Vec<u8> {
        let stored = if compress {
            let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(content).unwrap();
            encoder.finish().unwrap()
        } else {
            content.to_vec()
        };
        let method: u16 = if compress { 8 } else { 0 };

        let mut archive = Vec::new();
        let name_bytes = name.as_bytes();

        let mut local = Vec::new();
        local.extend_from_slice(&LOCAL_FILE_SIGNATURE.to_le_bytes());
        local.extend_from_slice(&20u16.to_le_bytes());
        local.extend_from_slice(&0u16.to_le_bytes());
        local.extend_from_slice(&method.to_le_bytes());
        local.extend_from_slice(&0u16.to_le_bytes());
        local.extend_from_slice(&0u16.to_le_bytes());
        local.extend_from_slice(&0u32.to_le_bytes());
        local.extend_from_slice(&(stored.len() as u32).to_le_bytes());
        local.extend_from_slice(&(content.len() as u32).to_le_bytes());
        local.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        local.extend_from_slice(&0u16.to_le_bytes());
        local.extend_from_slice(name_bytes);
        archive.extend_from_slice(&local);
        archive.extend_from_slice(&stored);

        let directory_offset = 0u32;
        let mut directory = Vec::new();
        directory.extend_from_slice(&CENTRAL_DIRECTORY_SIGNATURE.to_le_bytes());
        directory.extend_from_slice(&20u16.to_le_bytes());
        directory.extend_from_slice(&20u16.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        directory.extend_from_slice(&method.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        directory.extend_from_slice(&0u32.to_le_bytes());
        directory.extend_from_slice(&(stored.len() as u32).to_le_bytes());
        directory.extend_from_slice(&(content.len() as u32).to_le_bytes());
        directory.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        directory.extend_from_slice(&0u32.to_le_bytes());
        directory.extend_from_slice(&directory_offset.to_le_bytes());
        directory.extend_from_slice(name_bytes);

        let directory_size = directory.len() as u32;
        let actual_directory_offset = archive.len() as u32;
        archive.extend_from_slice(&directory);

        let mut eocd = Vec::new();
        eocd.extend_from_slice(&EOCD_SIGNATURE.to_le_bytes());
        eocd.extend_from_slice(&0u16.to_le_bytes());
        eocd.extend_from_slice(&0u16.to_le_bytes());
        eocd.extend_from_slice(&1u16.to_le_bytes());
        eocd.extend_from_slice(&1u16.to_le_bytes());
        eocd.extend_from_slice(&directory_size.to_le_bytes());
        eocd.extend_from_slice(&actual_directory_offset.to_le_bytes());
        eocd.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&eocd);

        archive
    }

    #[test]
    fn reads_stored_and_deflated_chart_metadata() {
        let document = br#"{"General":{"Creator":" Alice ","Title":" Song "}}"#;
        for compress in [false, true] {
            let archive = build_archive("chart.lp", document, compress);
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("a.lpz");
            std::fs::write(&path, &archive).unwrap();
            let metadata = read_chart_metadata(&path).unwrap();
            assert_eq!(metadata.creator, "Alice");
            assert_eq!(metadata.title, "Song");
        }
    }

    #[test]
    fn strips_bom_before_parsing() {
        let mut content = vec![0xef, 0xbb, 0xbf];
        content.extend_from_slice(br#"{"General":{"Creator":"root"}}"#);
        let metadata = parse_chart_document(&content).unwrap();
        assert_eq!(metadata.creator, "root");
    }

    #[test]
    fn rejects_missing_general_and_bad_json() {
        assert_eq!(
            parse_chart_document(b"{}").unwrap_err().to_string(),
            "chart.lp is missing the \"General\" object"
        );
        assert_eq!(
            parse_chart_document(b"not json").unwrap_err().to_string(),
            "chart.lp is not valid JSON"
        );
    }

    #[test]
    fn rejects_small_or_corrupt_archives() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("bad.lpz");
        std::fs::write(&path, b"tiny").unwrap();
        assert_eq!(
            read_chart_metadata(&path).unwrap_err().to_string(),
            "file is too small to be a .lpz archive"
        );

        std::fs::write(&path, vec![0u8; 64]).unwrap();
        assert_eq!(
            read_chart_metadata(&path).unwrap_err().to_string(),
            "archive has no ZIP end-of-central-directory record"
        );
    }
}
