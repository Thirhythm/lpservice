mod common;

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::json;

use lpservice::cloud::{CloudService, CloudUploadParams};
use lpservice::config::OpenListConfig;
use lpservice::openlist::{OpenListClient, OpenListTransferOptions, OpenListUploadOptions};

use common::FakeOpenList;

fn client(base_url: &str) -> OpenListClient {
    OpenListClient::new(OpenListConfig {
        base_url: base_url.to_string(),
        username: Some("admin".to_string()),
        password: Some("secret".to_string()),
        token: None,
        base_path: "/data".to_string(),
        local_root: PathBuf::from("."),
        timeout_ms: 5_000,
        public_url: None,
    })
}

#[tokio::test]
async fn cloud_file_operations_send_the_documented_payloads() {
    let openlist = FakeOpenList::default();
    openlist.set_files(
        "/data",
        vec![json!({ "name": "a.zip", "size": 3, "is_dir": false })],
    );
    openlist.set_info(
        "/data/a.zip",
        json!({ "name": "a.zip", "size": 3, "is_dir": false }),
    );
    openlist.set_dirs(vec![json!({
        "name": "sub",
        "parent": "/data",
        "modified": "2026-01-01T00:00:00Z",
    })]);
    openlist.set_search_results(vec![json!({
        "parent": "/data",
        "name": "a.zip",
        "is_dir": false,
        "size": 3,
    })]);
    let base_url = openlist.spawn().await;
    let client = client(&base_url);

    let listing = client
        .list_directory_with("/data", 2, 10, true)
        .await
        .unwrap();
    assert_eq!(listing.content.len(), 1);
    assert_eq!(listing.total, 1);
    assert!(listing.write);
    assert_eq!(listing.provider.as_deref(), Some("Local"));
    assert_eq!(
        openlist.last_request("/api/fs/list").body,
        json!({
            "path": "/data",
            "password": "",
            "page": 2,
            "per_page": 10,
            "refresh": true,
        })
    );

    let info = client.get_info("/data/a.zip").await.unwrap();
    assert_eq!(info.name, "a.zip");
    assert_eq!(
        openlist.last_request("/api/fs/get").body,
        json!({ "path": "/data/a.zip", "password": "" })
    );

    let dirs = client.get_directories("/data").await.unwrap();
    assert_eq!(dirs[0].name, "sub");
    assert_eq!(
        openlist.last_request("/api/fs/dirs").body,
        json!({ "path": "/data", "password": "", "force_root": false })
    );

    let search = client.search("/data", "zip", 1, 2, 5).await.unwrap();
    assert_eq!(search.total, 1);
    assert_eq!(
        openlist.last_request("/api/fs/search").body,
        json!({
            "parent": "/data",
            "keywords": "zip",
            "scope": 1,
            "page": 2,
            "per_page": 5,
        })
    );

    client.make_directory("/data/new").await.unwrap();
    assert_eq!(
        openlist.last_request("/api/fs/mkdir").body,
        json!({ "path": "/data/new" })
    );

    client.rename("/data/a.zip", "b.zip", true).await.unwrap();
    assert_eq!(
        openlist.last_request("/api/fs/rename").body,
        json!({ "path": "/data/a.zip", "name": "b.zip", "overwrite": true })
    );

    client
        .move_files(
            "/data",
            "/archive",
            &["a.zip".to_string()],
            OpenListTransferOptions {
                overwrite: true,
                skip_existing: false,
                merge: true,
                task_timeout_ms: 1_000,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        openlist.last_request("/api/fs/move").body,
        json!({
            "src_dir": "/data",
            "dst_dir": "/archive",
            "names": ["a.zip"],
            "overwrite": true,
            "skip_existing": false,
            "merge": true,
        })
    );

    client
        .copy_files(
            "/data",
            "/archive",
            &["sub".to_string()],
            OpenListTransferOptions {
                overwrite: false,
                skip_existing: true,
                merge: false,
                task_timeout_ms: 1_000,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        openlist.last_request("/api/fs/copy").body,
        json!({
            "src_dir": "/data",
            "dst_dir": "/archive",
            "names": ["sub"],
            "overwrite": false,
            "skip_existing": true,
            "merge": false,
        })
    );

    client
        .remove("/data", &["a.zip".to_string()])
        .await
        .unwrap();
    assert_eq!(
        openlist.last_request("/api/fs/remove").body,
        json!({ "dir": "/data", "names": ["a.zip"] })
    );
}

#[tokio::test]
async fn move_waits_for_an_asynchronous_openlist_task() {
    let openlist = FakeOpenList::default();
    openlist.set_task_states(&[1, 2]);
    let base_url = openlist.spawn().await;
    let client = client(&base_url);

    client
        .move_files(
            "/data",
            "/archive",
            &["a.zip".to_string()],
            OpenListTransferOptions {
                overwrite: false,
                skip_existing: false,
                merge: false,
                task_timeout_ms: 5_000,
            },
        )
        .await
        .unwrap();

    let task_calls = openlist
        .calls()
        .iter()
        .filter(|call| call.starts_with("task "))
        .count();
    assert_eq!(task_calls, 2);
}

#[tokio::test]
async fn move_surfaces_a_failed_openlist_task() {
    let openlist = FakeOpenList::default();
    openlist.set_task_states(&[7]);
    let base_url = openlist.spawn().await;
    let client = client(&base_url);

    let error = client
        .copy_files(
            "/data",
            "/archive",
            &["a.zip".to_string()],
            OpenListTransferOptions {
                overwrite: false,
                skip_existing: false,
                merge: false,
                task_timeout_ms: 5_000,
            },
        )
        .await
        .unwrap_err();
    assert!(error.message.contains("disk full"), "{}", error.message);
}

#[tokio::test]
async fn upload_sends_raw_bytes_with_file_path_and_hash_headers() {
    let openlist = FakeOpenList::default();
    let base_url = openlist.spawn().await;
    let client = client(&base_url);

    client
        .upload_stream(
            "/data/my file.bin",
            reqwest::Body::from("hello"),
            OpenListUploadOptions {
                length: 5,
                overwrite: true,
                sha256: Some("abc123"),
                task_timeout_ms: 1_000,
            },
        )
        .await
        .unwrap();

    let uploads = openlist.uploads();
    assert_eq!(uploads.len(), 1);
    let upload = &uploads[0];
    assert_eq!(upload.path, "/data/my%20file.bin");
    assert_eq!(upload.body, b"hello");
    assert_eq!(upload.overwrite, "true");
    assert_eq!(upload.content_length.as_deref(), Some("5"));
    assert_eq!(upload.sha256.as_deref(), Some("abc123"));
    assert_eq!(
        upload.content_type.as_deref(),
        Some("application/octet-stream")
    );
    assert_eq!(upload.authorization.as_deref(), Some("static-token"));
}

#[tokio::test]
async fn cloud_service_resolves_and_streams_an_upload_through_the_openlist_client() {
    let openlist = FakeOpenList::default();
    let base_url = openlist.spawn().await;
    let service = CloudService::new(Arc::new(client(&base_url)), "/data", 1024, 1_000);

    let result = service
        .upload(
            CloudUploadParams {
                path: Some("/incoming/a b.bin".to_string()),
                overwrite: false,
                length: Some(5),
                sha256: None,
            },
            axum::body::Body::from("hello"),
        )
        .await
        .unwrap();

    assert_eq!(result.path, "/incoming/a b.bin");
    assert_eq!(result.size, 5);
    let uploads = openlist.uploads();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].path, "/data/incoming/a%20b.bin");
    assert_eq!(uploads[0].overwrite, "false");
    assert_eq!(uploads[0].body, b"hello");
}

#[tokio::test]
async fn upload_keeps_upstream_403_and_does_not_retry_the_stream() {
    let openlist = FakeOpenList::default();
    openlist.fail("/api/fs/put", 403, "no permission");
    let base_url = openlist.spawn().await;
    let client = client(&base_url);

    let error = client
        .upload_stream(
            "/data/a.bin",
            reqwest::Body::from("x"),
            OpenListUploadOptions {
                length: 1,
                overwrite: false,
                sha256: None,
                task_timeout_ms: 1_000,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(error.status, 403);
    assert!(error.message.contains("no permission"), "{}", error.message);
    assert_eq!(openlist.uploads().len(), 1);
}
