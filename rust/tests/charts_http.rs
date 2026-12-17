mod common;

use axum::http::{Method, StatusCode};
use serde_json::{json, Value};

use common::{
    auth, get, post as post_json, put_binary, register, request, FakeOpenList, Harness,
    HarnessOptions,
};

fn harness_with(base_url: &str) -> Harness {
    Harness::new(HarnessOptions {
        openlist_base_url: base_url.to_string(),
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

fn chart_file(name: &str, modified: &str) -> Value {
    json!({
        "name": name,
        "size": 64,
        "is_dir": false,
        "modified": modified,
        "type": 0,
    })
}

fn directory(name: &str) -> Value {
    json!({
        "name": name,
        "size": 0,
        "is_dir": true,
        "type": 1,
    })
}

/// Builds a minimal `.lpz` archive containing a stored (uncompressed) chart.lp.
fn build_lpz(creator: &str, title: &str) -> Vec<u8> {
    const EOCD_SIGNATURE: u32 = 0x0605_4b50;
    const CENTRAL_DIRECTORY_SIGNATURE: u32 = 0x0201_4b50;
    const LOCAL_FILE_SIGNATURE: u32 = 0x0403_4b50;

    let document = format!(r#"{{"General":{{"Creator":"{creator}","Title":"{title}"}}}}"#);
    let content = document.as_bytes();
    let name = b"chart.lp";

    let mut archive = Vec::new();
    archive.extend_from_slice(&LOCAL_FILE_SIGNATURE.to_le_bytes());
    archive.extend_from_slice(&20u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u32.to_le_bytes());
    archive.extend_from_slice(&(content.len() as u32).to_le_bytes());
    archive.extend_from_slice(&(content.len() as u32).to_le_bytes());
    archive.extend_from_slice(&(name.len() as u16).to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(name);
    archive.extend_from_slice(content);

    let mut directory = Vec::new();
    directory.extend_from_slice(&CENTRAL_DIRECTORY_SIGNATURE.to_le_bytes());
    directory.extend_from_slice(&20u16.to_le_bytes());
    directory.extend_from_slice(&20u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u32.to_le_bytes());
    directory.extend_from_slice(&(content.len() as u32).to_le_bytes());
    directory.extend_from_slice(&(content.len() as u32).to_le_bytes());
    directory.extend_from_slice(&(name.len() as u16).to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u16.to_le_bytes());
    directory.extend_from_slice(&0u32.to_le_bytes());
    directory.extend_from_slice(&0u32.to_le_bytes());
    directory.extend_from_slice(name);

    let directory_size = directory.len() as u32;
    let directory_offset = archive.len() as u32;
    archive.extend_from_slice(&directory);

    archive.extend_from_slice(&EOCD_SIGNATURE.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&1u16.to_le_bytes());
    archive.extend_from_slice(&1u16.to_le_bytes());
    archive.extend_from_slice(&directory_size.to_le_bytes());
    archive.extend_from_slice(&directory_offset.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive
}

fn write_local_chart(harness: &Harness, relative: &str, creator: &str, title: &str) {
    let path = harness.local_root.join(relative);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, build_lpz(creator, title)).unwrap();
}

#[tokio::test]
async fn lists_only_charts_whose_creator_matches_the_signed_in_user() {
    let openlist = FakeOpenList::default();
    openlist.set_files(
        "/SongPackages/Pending",
        vec![
            chart_file("a.lpz", "2026-03-01T00:00:00Z"),
            chart_file("other.lpz", "2026-03-02T00:00:00Z"),
            chart_file("broken.lpz", "2026-03-03T00:00:00Z"),
        ],
    );
    openlist.set_files(
        "/SongPackages/Sympathy",
        vec![chart_file("b.lpz", "2026-02-01T00:00:00Z")],
    );
    openlist.set_files("/SongPackages/Album", vec![directory("2026")]);
    openlist.set_files(
        "/SongPackages/Album/2026",
        vec![chart_file("c.lpz", "2026-04-01T00:00:00Z")],
    );
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url);
    write_local_chart(&harness, "SongPackages/Pending/a.lpz", "alice", "Song A");
    write_local_chart(&harness, "SongPackages/Pending/other.lpz", "bob", "Other");
    let broken = harness
        .local_root
        .join("SongPackages")
        .join("Pending")
        .join("broken.lpz");
    std::fs::write(broken, b"not a zip").unwrap();
    write_local_chart(&harness, "SongPackages/Sympathy/b.lpz", " ALICE ", "Song B");
    write_local_chart(&harness, "SongPackages/Album/2026/c.lpz", "alice", "Song C");

    let token = session(&harness, "alice", "alice@example.com").await;
    let response = get(
        &harness.router,
        "/api/charts/mine",
        &[
            ("authorization", &auth(&token)),
            ("host", "api.example.com"),
            ("x-forwarded-proto", "https"),
        ],
    )
    .await;

    assert_eq!(response.status, StatusCode::OK, "{}", response.raw_body);
    assert_eq!(response.body["skipped"], 1);
    let charts = response.body["charts"].as_array().unwrap();
    let summary: Vec<(String, String)> = charts
        .iter()
        .map(|chart| {
            (
                chart["title"].as_str().unwrap().to_string(),
                chart["status"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            ("Song C".to_string(), "published".to_string()),
            ("Song A".to_string(), "pending".to_string()),
            ("Song B".to_string(), "published".to_string()),
        ]
    );
    let paths: Vec<&str> = charts
        .iter()
        .map(|chart| chart["path"].as_str().unwrap())
        .collect();
    assert_eq!(
        paths,
        vec![
            "/SongPackages/Album/2026/c.lpz",
            "/SongPackages/Pending/a.lpz",
            "/SongPackages/Sympathy/b.lpz",
        ]
    );
    assert!(charts.iter().all(|chart| chart["url"]
        .as_str()
        .unwrap()
        .starts_with("https://api.example.com/d/")));
}

#[tokio::test]
async fn upload_validates_chart_lp_creator_and_renames_name_conflicts() {
    let openlist = FakeOpenList::default();
    openlist.set_files(
        "/SongPackages/Pending",
        vec![chart_file("a.lpz", "2026-03-01T00:00:00Z")],
    );
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url);
    let token = session(&harness, "alice", "alice@example.com").await;
    let bearer = auth(&token);

    let package = build_lpz("alice", "Song A");
    let renamed = put_binary(
        &harness.router,
        "/api/charts/upload?name=a.lpz",
        &[
            ("authorization", bearer.as_str()),
            ("content-length", &package.len().to_string()),
        ],
        package,
    )
    .await;
    assert_eq!(renamed.status, StatusCode::OK, "{}", renamed.raw_body);
    assert_eq!(
        renamed.body,
        json!({
            "ok": true,
            "name": "a (1).lpz",
            "path": "/SongPackages/Pending/a (1).lpz",
            "title": "Song A",
            "renamed": true,
        })
    );
    assert_eq!(openlist.uploads().len(), 1);
    assert_eq!(
        openlist.uploads()[0].path,
        "/SongPackages/Pending/a%20(1).lpz"
    );

    let mismatch_package = build_lpz("bob", "Song B");
    let mismatch = put_binary(
        &harness.router,
        "/api/charts/upload?name=b.lpz",
        &[
            ("authorization", bearer.as_str()),
            ("content-length", &mismatch_package.len().to_string()),
        ],
        mismatch_package,
    )
    .await;
    assert_eq!(mismatch.status, StatusCode::FORBIDDEN);
    assert_eq!(mismatch.body["error"], "creator_mismatch");
    assert_eq!(openlist.uploads().len(), 1);

    let invalid = put_binary(
        &harness.router,
        "/api/charts/upload?name=c.lpz",
        &[("authorization", bearer.as_str()), ("content-length", "9")],
        b"not a zip".to_vec(),
    )
    .await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid.body["error"], "invalid_chart_package");

    let wrong_extension = build_lpz("alice", "Song D");
    let wrong_extension = put_binary(
        &harness.router,
        "/api/charts/upload?name=d.zip",
        &[
            ("authorization", bearer.as_str()),
            ("content-length", &wrong_extension.len().to_string()),
        ],
        wrong_extension,
    )
    .await;
    assert_eq!(wrong_extension.status, StatusCode::BAD_REQUEST);
    assert_eq!(wrong_extension.body["error"], "invalid_name");
}

#[tokio::test]
async fn upload_creates_the_pending_directory_when_it_is_missing() {
    let openlist = FakeOpenList::default();
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url);
    let token = session(&harness, "alice", "alice@example.com").await;
    let package = build_lpz("alice", "Fresh");
    let response = put_binary(
        &harness.router,
        "/api/charts/upload?name=fresh.lpz",
        &[
            ("authorization", &auth(&token)),
            ("content-length", &package.len().to_string()),
        ],
        package,
    )
    .await;

    assert_eq!(response.status, StatusCode::OK, "{}", response.raw_body);
    assert_eq!(
        response.body,
        json!({
            "ok": true,
            "name": "fresh.lpz",
            "path": "/SongPackages/Pending/fresh.lpz",
            "title": "Fresh",
            "renamed": false,
        })
    );
    assert!(
        openlist
            .calls()
            .iter()
            .any(|call| call == "mkdir /SongPackages/Pending"),
        "{:?}",
        openlist.calls()
    );
}

#[tokio::test]
async fn remove_deletes_only_charts_owned_by_the_signed_in_user() {
    let openlist = FakeOpenList::default();
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url);
    write_local_chart(&harness, "SongPackages/Pending/mine.lpz", "alice", "Mine");
    write_local_chart(
        &harness,
        "SongPackages/Sympathy/theirs.lpz",
        "bob",
        "Theirs",
    );
    let token = session(&harness, "alice", "alice@example.com").await;
    let bearer = auth(&token);

    let removed = post_json(
        &harness.router,
        "/api/charts/remove",
        &[("authorization", bearer.as_str())],
        json!({ "path": "/SongPackages/Pending/mine.lpz" }),
    )
    .await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.raw_body);
    let request = openlist.last_request("/api/fs/remove");
    assert_eq!(request.body["dir"], "/SongPackages/Pending");
    assert_eq!(request.body["names"], json!(["mine.lpz"]));

    let foreign = post_json(
        &harness.router,
        "/api/charts/remove",
        &[("authorization", bearer.as_str())],
        json!({ "path": "/SongPackages/Sympathy/theirs.lpz" }),
    )
    .await;
    assert_eq!(foreign.status, StatusCode::FORBIDDEN);

    let outside = post_json(
        &harness.router,
        "/api/charts/remove",
        &[("authorization", bearer.as_str())],
        json!({ "path": "/Other/mine.lpz" }),
    )
    .await;
    assert_eq!(outside.status, StatusCode::FORBIDDEN);

    let invalid_path = post_json(
        &harness.router,
        "/api/charts/remove",
        &[("authorization", bearer.as_str())],
        json!({ "path": "/SongPackages/../mine.lpz" }),
    )
    .await;
    assert_eq!(invalid_path.status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid_path.body["error"], "invalid_input");

    let missing = post_json(
        &harness.router,
        "/api/charts/remove",
        &[("authorization", bearer.as_str())],
        json!({ "path": "/SongPackages/Album/gone.lpz" }),
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn reviewers_can_upload_their_own_charts() {
    let openlist = FakeOpenList::default();
    openlist.set_files("/SongPackages/Pending", Vec::new());
    let base_url = openlist.spawn().await;

    let harness = harness_with(&base_url);
    let token = session(&harness, "rev", "rev@example.com").await;
    harness.promote("rev@example.com", "reviewer");

    let package = build_lpz("rev", "Reviewer Chart");
    let response = put_binary(
        &harness.router,
        "/api/charts/upload?name=rev.lpz",
        &[
            ("authorization", &auth(&token)),
            ("content-length", &package.len().to_string()),
        ],
        package,
    )
    .await;

    assert_eq!(response.status, StatusCode::OK, "{}", response.raw_body);
    assert_eq!(openlist.uploads()[0].path, "/SongPackages/Pending/rev.lpz");
}

#[tokio::test]
async fn chart_endpoints_require_a_signed_in_account() {
    let harness = Harness::new(HarnessOptions::default());

    let mine = get(&harness.router, "/api/charts/mine", &[]).await;
    assert_eq!(mine.status, StatusCode::UNAUTHORIZED);

    let upload = request(
        &harness.router,
        Method::PUT,
        "/api/charts/upload?name=a.lpz",
        &[],
        None,
    )
    .await;
    assert_eq!(upload.status, StatusCode::UNAUTHORIZED);

    let remove = request(
        &harness.router,
        Method::POST,
        "/api/charts/remove",
        &[],
        Some(json!({ "path": "/SongPackages/Pending/a.lpz" })),
    )
    .await;
    assert_eq!(remove.status, StatusCode::UNAUTHORIZED);
}
