mod common;

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::StatusCode;
use serde_json::json;

use lpservice::cloud::{CloudService, CloudUploadParams};
use lpservice::config::OpenListConfig;
use lpservice::openlist::OpenListClient;

use common::{
    auth, get, post as post_json, put_binary, register, FakeOpenList, Harness, HarnessOptions,
};

fn harness_with(base_url: &str, admins: &[&str], super_admins: &[&str]) -> Harness {
    Harness::new(HarnessOptions {
        admin_emails: admins.iter().map(|email| email.to_string()).collect(),
        super_admin_emails: super_admins.iter().map(|email| email.to_string()).collect(),
        openlist_base_url: base_url.to_string(),
        base_path: "/data".to_string(),
        ..HarnessOptions::default()
    })
}

async fn session(harness: &Harness, username: &str, email: &str) -> String {
    let response = register(harness, username, email).await;
    assert_eq!(
        response.status,
        StatusCode::CREATED,
        "{}",
        response.raw_body
    );
    response.body["token"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn cloud_endpoints_require_an_administrator_account() {
    let openlist = FakeOpenList::default();
    openlist.set_files("/data", Vec::new());
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url, &["admin@example.com"], &[]);
    let user_token = session(&harness, "alice", "alice@example.com").await;
    let admin_token = session(&harness, "adminuser", "admin@example.com").await;

    let anonymous = get(&harness.router, "/api/admin/cloud/list", &[]).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);

    let with_api_key = get(
        &harness.router,
        "/api/admin/cloud/list",
        &[("x-api-key", common::API_KEY)],
    )
    .await;
    assert_eq!(with_api_key.status, StatusCode::UNAUTHORIZED);

    let normal_user = get(
        &harness.router,
        "/api/admin/cloud/list",
        &[
            ("authorization", &auth(&user_token)),
            ("x-api-key", common::API_KEY),
        ],
    )
    .await;
    assert_eq!(normal_user.status, StatusCode::FORBIDDEN);
    assert_eq!(normal_user.body["error"], "forbidden");

    let user_without_key = get(
        &harness.router,
        "/api/admin/cloud/list",
        &[("authorization", &auth(&user_token))],
    )
    .await;
    assert_eq!(user_without_key.status, StatusCode::UNAUTHORIZED);
    assert_eq!(user_without_key.body["error"], "unauthorized");

    let admin = get(
        &harness.router,
        "/api/admin/cloud/list",
        &[("authorization", &auth(&admin_token))],
    )
    .await;
    assert_eq!(admin.status, StatusCode::OK, "{}", admin.raw_body);
}

#[tokio::test]
async fn list_and_info_map_openlist_paths_onto_the_cloud_root() {
    let openlist = FakeOpenList::default();
    openlist.set_files(
        "/data/music",
        vec![
            json!({
                "name": "a.zip",
                "size": 3,
                "is_dir": false,
                "modified": "2026-01-01T00:00:00Z",
                "sign": "sig+/=",
                "type": 0,
            }),
            json!({
                "name": "sub",
                "size": 0,
                "is_dir": true,
                "type": 1,
            }),
        ],
    );
    openlist.set_info(
        "/data/music/a.zip",
        json!({
            "name": "a.zip",
            "size": 3,
            "is_dir": false,
            "modified": "2026-01-01T00:00:00Z",
            "sign": "sig",
            "type": 0,
        }),
    );
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url, &["admin@example.com"], &[]);
    let token = session(&harness, "adminuser", "admin@example.com").await;
    let bearer = auth(&token);

    let listed = get(
        &harness.router,
        "/api/admin/cloud/list?path=/music&page=2&perPage=10&refresh=true",
        &[
            ("authorization", bearer.as_str()),
            ("host", "api.example.com"),
            ("x-forwarded-proto", "https"),
        ],
    )
    .await;
    assert_eq!(listed.status, StatusCode::OK, "{}", listed.raw_body);
    let list_body = openlist.last_request("/api/fs/list").body;
    assert_eq!(list_body["path"], "/data/music");
    assert_eq!(list_body["page"], 2);
    assert_eq!(list_body["per_page"], 10);
    assert_eq!(list_body["refresh"], true);

    assert_eq!(listed.body["path"], "/music");
    assert_eq!(listed.body["total"], 2);
    assert_eq!(listed.body["write"], true);
    assert_eq!(listed.body["provider"], "Local");
    assert_eq!(listed.body["files"][0]["path"], "/music/a.zip");
    assert_eq!(
        listed.body["files"][0]["url"],
        "https://api.example.com/d/data/music/a.zip?sign=sig%2B%2F%3D"
    );
    assert_eq!(listed.body["files"][1]["path"], "/music/sub");
    assert_eq!(listed.body["files"][1]["url"], serde_json::Value::Null);

    let info = get(
        &harness.router,
        "/api/admin/cloud/info?path=/music/a.zip",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(info.status, StatusCode::OK, "{}", info.raw_body);
    assert_eq!(info.body["file"]["path"], "/music/a.zip");
    assert_eq!(
        openlist.last_request("/api/fs/get").body["path"],
        "/data/music/a.zip"
    );
}

#[tokio::test]
async fn directory_tree_and_search_results_are_rebased_and_filtered() {
    let openlist = FakeOpenList::default();
    openlist.set_dirs(vec![
        json!({
            "name": "sub",
            "parent": "/data/music",
            "modified": "2026-01-01T00:00:00Z",
        }),
        json!({ "name": "nested", "parent": "/data/music/sub" }),
        json!({ "name": "outside", "parent": "/other" }),
    ]);
    openlist.set_search_results(vec![
        json!({
            "parent": "/data/music",
            "name": "a.zip",
            "is_dir": false,
            "size": 3,
            "type": 0,
        }),
        json!({
            "parent": "/elsewhere",
            "name": "hidden.zip",
            "is_dir": false,
            "size": 1,
        }),
    ]);
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url, &["admin@example.com"], &[]);
    let token = session(&harness, "adminuser", "admin@example.com").await;
    let bearer = auth(&token);

    let dirs = get(
        &harness.router,
        "/api/admin/cloud/dirs?path=/music",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(dirs.status, StatusCode::OK, "{}", dirs.raw_body);
    assert_eq!(
        dirs.body,
        json!({
            "path": "/music",
            "dirs": [
                { "name": "sub", "path": "/music/sub", "modified": "2026-01-01T00:00:00Z" },
                { "name": "nested", "path": "/music/sub/nested", "modified": "" },
            ],
        })
    );

    let search = get(
        &harness.router,
        "/api/admin/cloud/search?parent=/music&q=zip&scope=recursive",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(search.status, StatusCode::OK, "{}", search.raw_body);
    let search_body = openlist.last_request("/api/fs/search").body;
    assert_eq!(search_body["parent"], "/data/music");
    assert_eq!(search_body["keywords"], "zip");
    assert_eq!(search_body["scope"], 1);
    assert_eq!(search_body["page"], 1);
    assert_eq!(search_body["per_page"], 30);

    assert_eq!(search.body["total"], 2);
    let files = search.body["files"].as_array().unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], "/music/a.zip");
}

#[tokio::test]
async fn mutations_validate_names_and_forward_cloud_relative_paths() {
    let openlist = FakeOpenList::default();
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url, &["admin@example.com"], &[]);
    let token = session(&harness, "adminuser", "admin@example.com").await;
    let bearer = auth(&token);

    let mkdir = post_json(
        &harness.router,
        "/api/admin/cloud/mkdir",
        &[("authorization", bearer.as_str())],
        json!({ "parent": "/music", "name": "new" }),
    )
    .await;
    assert_eq!(mkdir.status, StatusCode::OK, "{}", mkdir.raw_body);
    assert_eq!(mkdir.body, json!({ "ok": true, "path": "/music/new" }));
    assert_eq!(
        openlist.last_request("/api/fs/mkdir").body,
        json!({ "path": "/data/music/new" })
    );

    let rename = post_json(
        &harness.router,
        "/api/admin/cloud/rename",
        &[("authorization", bearer.as_str())],
        json!({ "path": "/music/a.zip", "name": "b.zip", "overwrite": true }),
    )
    .await;
    assert_eq!(rename.status, StatusCode::OK, "{}", rename.raw_body);
    assert_eq!(rename.body, json!({ "ok": true, "path": "/music/b.zip" }));
    assert_eq!(
        openlist.last_request("/api/fs/rename").body,
        json!({ "path": "/data/music/a.zip", "name": "b.zip", "overwrite": true })
    );

    let moved = post_json(
        &harness.router,
        "/api/admin/cloud/move",
        &[("authorization", bearer.as_str())],
        json!({ "srcDir": "/music", "dstDir": "/archive", "names": ["a.zip", "a.zip"] }),
    )
    .await;
    assert_eq!(moved.status, StatusCode::OK, "{}", moved.raw_body);
    assert_eq!(moved.body, json!({ "ok": true, "count": 1 }));
    assert_eq!(
        openlist.last_request("/api/fs/move").body,
        json!({
            "src_dir": "/data/music",
            "dst_dir": "/data/archive",
            "names": ["a.zip"],
            "overwrite": false,
            "skip_existing": false,
            "merge": false,
        })
    );

    let copied = post_json(
        &harness.router,
        "/api/admin/cloud/copy",
        &[("authorization", bearer.as_str())],
        json!({ "srcDir": "/music", "dstDir": "/archive", "names": ["sub"], "merge": true }),
    )
    .await;
    assert_eq!(copied.status, StatusCode::OK, "{}", copied.raw_body);
    assert_eq!(
        openlist.last_request("/api/fs/copy").body,
        json!({
            "src_dir": "/data/music",
            "dst_dir": "/data/archive",
            "names": ["sub"],
            "overwrite": false,
            "skip_existing": false,
            "merge": true,
        })
    );

    let removed = post_json(
        &harness.router,
        "/api/admin/cloud/remove",
        &[("authorization", bearer.as_str())],
        json!({ "dir": "/music", "names": ["a.zip"] }),
    )
    .await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.raw_body);
    assert_eq!(
        openlist.last_request("/api/fs/remove").body,
        json!({ "dir": "/data/music", "names": ["a.zip"] })
    );
}

#[tokio::test]
async fn cloud_mutations_reject_traversal_root_rename_and_self_moves() {
    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["admin@example.com".to_string()],
        base_path: "/data".to_string(),
        ..HarnessOptions::default()
    });
    let token = session(&harness, "adminuser", "admin@example.com").await;
    let bearer = auth(&token);

    let traversal = get(
        &harness.router,
        "/api/admin/cloud/list?path=/../secret",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(traversal.status, StatusCode::BAD_REQUEST);
    assert_eq!(traversal.body["error"], "invalid_path");

    let name_with_slash = post_json(
        &harness.router,
        "/api/admin/cloud/mkdir",
        &[("authorization", bearer.as_str())],
        json!({ "parent": "/music", "name": "a/b" }),
    )
    .await;
    assert_eq!(name_with_slash.status, StatusCode::BAD_REQUEST);
    assert_eq!(name_with_slash.body["error"], "invalid_input");

    let root_rename = post_json(
        &harness.router,
        "/api/admin/cloud/rename",
        &[("authorization", bearer.as_str())],
        json!({ "path": "/", "name": "renamed" }),
    )
    .await;
    assert_eq!(root_rename.status, StatusCode::BAD_REQUEST);

    let move_into_self = post_json(
        &harness.router,
        "/api/admin/cloud/move",
        &[("authorization", bearer.as_str())],
        json!({ "srcDir": "/music", "dstDir": "/music/sub", "names": ["sub"] }),
    )
    .await;
    assert_eq!(move_into_self.status, StatusCode::BAD_REQUEST);
    assert!(move_into_self.body["message"]
        .as_str()
        .unwrap()
        .contains("into itself"));

    let same_directory = post_json(
        &harness.router,
        "/api/admin/cloud/copy",
        &[("authorization", bearer.as_str())],
        json!({ "srcDir": "/music", "dstDir": "/music", "names": ["a.zip"] }),
    )
    .await;
    assert_eq!(same_directory.status, StatusCode::BAD_REQUEST);

    let conflicting_flags = post_json(
        &harness.router,
        "/api/admin/cloud/copy",
        &[("authorization", bearer.as_str())],
        json!({
            "srcDir": "/music",
            "dstDir": "/archive",
            "names": ["a.zip"],
            "overwrite": true,
            "skipExisting": true,
        }),
    )
    .await;
    assert_eq!(conflicting_flags.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn upload_streams_raw_bodies_to_openlist() {
    let openlist = FakeOpenList::default();
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url, &["admin@example.com"], &[]);
    let token = session(&harness, "adminuser", "admin@example.com").await;
    let bearer = auth(&token);

    let uploaded = put_binary(
        &harness.router,
        "/api/admin/cloud/upload?path=/incoming/a.bin",
        &[("authorization", bearer.as_str()), ("content-length", "5")],
        b"hello".to_vec(),
    )
    .await;
    assert_eq!(uploaded.status, StatusCode::OK, "{}", uploaded.raw_body);
    assert_eq!(
        uploaded.body,
        json!({ "ok": true, "path": "/incoming/a.bin", "size": 5 })
    );

    let uploads = openlist.uploads();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].path, "/data/incoming/a.bin");
    assert_eq!(uploads[0].body, b"hello");
    assert_eq!(uploads[0].overwrite, "false");
    assert_eq!(uploads[0].content_length.as_deref(), Some("5"));

    let overwritten = put_binary(
        &harness.router,
        "/api/admin/cloud/upload?path=/incoming/a.bin&overwrite=true",
        &[("authorization", bearer.as_str()), ("content-length", "3")],
        b"bye".to_vec(),
    )
    .await;
    assert_eq!(
        overwritten.status,
        StatusCode::OK,
        "{}",
        overwritten.raw_body
    );
    assert_eq!(openlist.uploads()[1].overwrite, "true");

    let root_upload = put_binary(
        &harness.router,
        "/api/admin/cloud/upload?path=/",
        &[("authorization", bearer.as_str()), ("content-length", "1")],
        b"x".to_vec(),
    )
    .await;
    assert_eq!(root_upload.status, StatusCode::BAD_REQUEST);

    let json_body = put_binary(
        &harness.router,
        "/api/admin/cloud/upload?path=/incoming/a.bin",
        &[
            ("authorization", bearer.as_str()),
            ("content-length", "17"),
            ("content-type", "application/json"),
        ],
        br#"{"hello":"world"}"#.to_vec(),
    )
    .await;
    assert_eq!(json_body.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
}

#[tokio::test]
async fn upload_enforces_the_configured_size_limit() {
    let openlist = FakeOpenList::default();
    let base_url = openlist.spawn().await;

    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["admin@example.com".to_string()],
        openlist_base_url: base_url,
        base_path: "/data".to_string(),
        upload_max_bytes: 4,
        ..HarnessOptions::default()
    });
    let token = session(&harness, "adminuser", "admin@example.com").await;

    let response = put_binary(
        &harness.router,
        "/api/admin/cloud/upload?path=/a.bin",
        &[("authorization", &auth(&token)), ("content-length", "5")],
        b"hello".to_vec(),
    )
    .await;
    assert_eq!(response.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(response.body["error"], "upload_too_large");
}

#[tokio::test]
async fn cloud_service_rejects_bodies_that_exceed_the_limit_despite_content_length() {
    let openlist = FakeOpenList::default();
    let base_url = openlist.spawn().await;

    let client = Arc::new(OpenListClient::new(OpenListConfig {
        base_url,
        username: Some("admin".to_string()),
        password: Some("secret".to_string()),
        token: None,
        base_path: "/data".to_string(),
        local_root: PathBuf::from("."),
        timeout_ms: 5_000,
        public_url: None,
    }));
    let service = CloudService::new(client, "/data", 4, 1_000);

    let error = service
        .upload(
            CloudUploadParams {
                path: Some("/a.bin".to_string()),
                overwrite: false,
                length: Some(4),
                sha256: None,
            },
            Body::from("hello"),
        )
        .await
        .unwrap_err();
    assert_eq!(error.status, 413);
    assert_eq!(error.code, "upload_too_large");
}

#[tokio::test]
async fn reviewers_may_only_browse_and_modify_files_inside_song_packages() {
    let openlist = FakeOpenList::default();
    openlist.set_files(
        "/data/SongPackages",
        vec![json!({
            "name": "a.zip",
            "size": 1,
            "is_dir": false,
            "type": 0,
        })],
    );
    openlist.set_files("/data/music", Vec::new());
    openlist.set_info(
        "/data/SongPackages/sub",
        json!({ "name": "sub", "size": 0, "is_dir": true, "type": 1 }),
    );
    openlist.set_info(
        "/data/SongPackages/a.zip",
        json!({ "name": "a.zip", "size": 3, "is_dir": false, "type": 0 }),
    );
    openlist.set_search_results(vec![
        json!({ "parent": "/data/SongPackages", "name": "inside.zip", "is_dir": false, "size": 3 }),
        json!({ "parent": "/data/other", "name": "outside.zip", "is_dir": false, "size": 3 }),
    ]);
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url, &[], &["root@example.com"]);
    let reviewer_token = session(&harness, "reviewer", "reviewer@example.com").await;
    harness.promote("reviewer@example.com", "reviewer");
    let root_token = session(&harness, "root", "root@example.com").await;
    let bearer = auth(&reviewer_token);

    let outside_list = get(
        &harness.router,
        "/api/admin/cloud/list?path=/music",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(outside_list.status, StatusCode::FORBIDDEN);
    assert_eq!(outside_list.body["error"], "forbidden");

    let inside_list = get(
        &harness.router,
        "/api/admin/cloud/list?path=/SongPackages",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(
        inside_list.status,
        StatusCode::OK,
        "{}",
        inside_list.raw_body
    );
    assert_eq!(
        openlist.last_request("/api/fs/list").body["path"],
        "/data/SongPackages"
    );

    for path in [
        "/api/admin/cloud/info?path=/music/a.zip",
        "/api/admin/cloud/dirs?path=/music",
        "/api/admin/cloud/search?parent=/music&q=zip",
    ] {
        let response = get(&harness.router, path, &[("authorization", bearer.as_str())]).await;
        assert_eq!(response.status, StatusCode::FORBIDDEN, "{path}");
    }

    let inside_search = get(
        &harness.router,
        "/api/admin/cloud/search?parent=/SongPackages&q=zip&scope=recursive",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(
        inside_search.status,
        StatusCode::OK,
        "{}",
        inside_search.raw_body
    );
    let names: Vec<&str> = inside_search.body["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| file["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["inside.zip"]);

    let mkdir = post_json(
        &harness.router,
        "/api/admin/cloud/mkdir",
        &[("authorization", bearer.as_str())],
        json!({ "parent": "/SongPackages", "name": "new" }),
    )
    .await;
    assert_eq!(mkdir.status, StatusCode::FORBIDDEN);
    assert_eq!(mkdir.body["message"], "admin role or higher required");

    let copy = post_json(
        &harness.router,
        "/api/admin/cloud/copy",
        &[("authorization", bearer.as_str())],
        json!({
            "srcDir": "/SongPackages",
            "dstDir": "/SongPackages/sub",
            "names": ["a.zip"],
        }),
    )
    .await;
    assert_eq!(copy.status, StatusCode::FORBIDDEN);

    let upload = put_binary(
        &harness.router,
        "/api/admin/cloud/upload?path=/SongPackages/a.zip",
        &[("authorization", bearer.as_str()), ("content-length", "5")],
        b"hello".to_vec(),
    )
    .await;
    assert_eq!(upload.status, StatusCode::FORBIDDEN);

    let rename_directory = post_json(
        &harness.router,
        "/api/admin/cloud/rename",
        &[("authorization", bearer.as_str())],
        json!({ "path": "/SongPackages/sub", "name": "renamed" }),
    )
    .await;
    assert_eq!(rename_directory.status, StatusCode::FORBIDDEN);

    let rename_file = post_json(
        &harness.router,
        "/api/admin/cloud/rename",
        &[("authorization", bearer.as_str())],
        json!({ "path": "/SongPackages/a.zip", "name": "b.zip" }),
    )
    .await;
    assert_eq!(
        rename_file.status,
        StatusCode::OK,
        "{}",
        rename_file.raw_body
    );
    assert_eq!(
        openlist.last_request("/api/fs/rename").body,
        json!({ "path": "/data/SongPackages/a.zip", "name": "b.zip", "overwrite": false })
    );

    let move_outside = post_json(
        &harness.router,
        "/api/admin/cloud/move",
        &[("authorization", bearer.as_str())],
        json!({ "srcDir": "/SongPackages", "dstDir": "/archive", "names": ["a.zip"] }),
    )
    .await;
    assert_eq!(move_outside.status, StatusCode::FORBIDDEN);

    let move_inside = post_json(
        &harness.router,
        "/api/admin/cloud/move",
        &[("authorization", bearer.as_str())],
        json!({ "srcDir": "/SongPackages", "dstDir": "/SongPackages/sub", "names": ["a.zip"] }),
    )
    .await;
    assert_eq!(
        move_inside.status,
        StatusCode::OK,
        "{}",
        move_inside.raw_body
    );
    assert_eq!(
        openlist.last_request("/api/fs/move").body,
        json!({
            "src_dir": "/data/SongPackages",
            "dst_dir": "/data/SongPackages/sub",
            "names": ["a.zip"],
            "overwrite": false,
            "skip_existing": false,
            "merge": false,
        })
    );

    let remove_directory = post_json(
        &harness.router,
        "/api/admin/cloud/remove",
        &[("authorization", bearer.as_str())],
        json!({ "dir": "/SongPackages", "names": ["sub"] }),
    )
    .await;
    assert_eq!(remove_directory.status, StatusCode::FORBIDDEN);

    let remove_file = post_json(
        &harness.router,
        "/api/admin/cloud/remove",
        &[("authorization", bearer.as_str())],
        json!({ "dir": "/SongPackages", "names": ["a.zip"] }),
    )
    .await;
    assert_eq!(
        remove_file.status,
        StatusCode::OK,
        "{}",
        remove_file.raw_body
    );

    let super_admin_list = get(
        &harness.router,
        "/api/admin/cloud/list?path=/music",
        &[("authorization", &auth(&root_token))],
    )
    .await;
    assert_eq!(super_admin_list.status, StatusCode::OK);
}

#[tokio::test]
async fn openlist_errors_keep_their_upstream_status() {
    let openlist = FakeOpenList::default();
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url, &["admin@example.com"], &[]);
    let token = session(&harness, "adminuser", "admin@example.com").await;
    let bearer = auth(&token);

    openlist.fail("/api/fs/mkdir", 403, "no permission");
    let forbidden = post_json(
        &harness.router,
        "/api/admin/cloud/mkdir",
        &[("authorization", bearer.as_str())],
        json!({ "parent": "/music", "name": "new" }),
    )
    .await;
    assert_eq!(forbidden.status, StatusCode::FORBIDDEN);
    assert_eq!(forbidden.body["error"], "openlist_error");

    openlist.clear_failure("/api/fs/mkdir");
    let missing = get(
        &harness.router,
        "/api/admin/cloud/info?path=/music/missing.zip",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
    assert_eq!(missing.body["error"], "not_found");
}
