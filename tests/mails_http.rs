mod common;

use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use serde_json::{json, Value};

use lpservice::time::{parse_iso, Clock};

use common::{
    auth, delete, get, patch, post as post_json, register, Harness, HarnessOptions, Snapshot,
    API_KEY,
};

fn harness_with(base_url: &str, admins: &[&str], super_admins: &[&str]) -> Harness {
    Harness::new(HarnessOptions {
        admin_emails: admins.iter().map(|email| email.to_string()).collect(),
        super_admin_emails: super_admins.iter().map(|email| email.to_string()).collect(),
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

async fn list_mails(harness: &Harness, token: &str) -> Vec<Value> {
    let bearer = auth(token);
    let response = get(
        &harness.router,
        "/api/mails",
        &[("x-api-key", API_KEY), ("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.raw_body);
    response.body["mails"].as_array().unwrap().clone()
}

async fn admin_titles(harness: &Harness, token: &str) -> Vec<String> {
    let response = get(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", &auth(token))],
    )
    .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.raw_body);
    let mut titles: Vec<String> = response.body["mails"]
        .as_array()
        .unwrap()
        .iter()
        .map(|mail| mail["title"].as_str().unwrap().to_string())
        .collect();
    titles.sort();
    titles
}

async fn create_mail(harness: &Harness, token: &str, body: Value) -> Snapshot {
    post_json(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", &auth(token))],
        body,
    )
    .await
}

#[tokio::test]
async fn admin_publishes_broadcast_mail_and_clients_manage_their_own_copy() {
    let harness = harness_with("http://127.0.0.1:1", &["boss@example.com"], &[]);
    let admin_token = session(&harness, "boss", "boss@example.com").await;
    let alice_token = session(&harness, "alice", "alice@example.com").await;
    let bob_token = session(&harness, "bob", "bob@example.com").await;

    let normal_create = post_json(
        &harness.router,
        "/api/admin/mails",
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&alice_token)),
        ],
        json!({ "title": "nope", "sender": "系统", "content": "nope" }),
    )
    .await;
    assert_eq!(normal_create.status, StatusCode::FORBIDDEN);
    assert_eq!(normal_create.body["error"], "forbidden");

    let normal_list = get(
        &harness.router,
        "/api/admin/mails",
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&alice_token)),
        ],
    )
    .await;
    assert_eq!(normal_list.status, StatusCode::FORBIDDEN);

    let anonymous = get(&harness.router, "/api/mails", &[]).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);

    let with_api_key = get(&harness.router, "/api/mails", &[("x-api-key", API_KEY)]).await;
    assert_eq!(with_api_key.status, StatusCode::UNAUTHORIZED);

    let normal = create_mail(
        &harness,
        &admin_token,
        json!({ "title": "普通公告", "sender": "运营组", "content": "欢迎回来" }),
    )
    .await;
    assert_eq!(normal.status, StatusCode::CREATED, "{}", normal.raw_body);

    let pinned = create_mail(
        &harness,
        &admin_token,
        json!({ "title": "重要公告", "sender": "系统", "content": "停机维护", "pinned": true }),
    )
    .await;
    assert_eq!(pinned.status, StatusCode::CREATED, "{}", pinned.raw_body);
    assert_eq!(pinned.body["mail"]["audience"], "all");
    assert_eq!(pinned.body["mail"]["recipients"], json!([]));
    assert_eq!(pinned.body["mail"]["pinned"], true);
    let mail_id = pinned.body["mail"]["id"].as_str().unwrap().to_string();

    session(&harness, "carol", "carol@example.com").await;

    let alice_mails = list_mails(&harness, &alice_token).await;
    let titles: Vec<&str> = alice_mails
        .iter()
        .map(|mail| mail["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, vec!["重要公告", "普通公告"]);
    assert_eq!(alice_mails[0]["read"], false);
    assert_eq!(alice_mails[0]["sender"], "系统");
    assert_eq!(alice_mails[1]["sender"], "运营组");
    assert_eq!(alice_mails[0]["readAt"], Value::Null);

    let late_token = session(&harness, "dave", "dave@example.com").await;
    assert_eq!(list_mails(&harness, &late_token).await.len(), 2);

    let alice_bearer = auth(&alice_token);
    let read = post_json(
        &harness.router,
        &format!("/api/mails/{mail_id}/read"),
        &[
            ("x-api-key", API_KEY),
            ("authorization", alice_bearer.as_str()),
        ],
        json!({}),
    )
    .await;
    assert_eq!(read.status, StatusCode::OK, "{}", read.raw_body);
    let read_at = read.body["readAt"].as_str().unwrap().to_string();
    assert!(!read_at.is_empty());

    let read_again = post_json(
        &harness.router,
        &format!("/api/mails/{mail_id}/read"),
        &[
            ("x-api-key", API_KEY),
            ("authorization", alice_bearer.as_str()),
        ],
        json!({}),
    )
    .await;
    assert_eq!(read_again.status, StatusCode::OK);
    assert_eq!(read_again.body["readAt"], read_at);

    assert_eq!(list_mails(&harness, &alice_token).await[0]["read"], true);
    assert_eq!(list_mails(&harness, &bob_token).await[0]["read"], false);

    let deleted = delete(
        &harness.router,
        &format!("/api/mails/{mail_id}"),
        &[
            ("x-api-key", API_KEY),
            ("authorization", alice_bearer.as_str()),
        ],
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.raw_body);
    assert_eq!(list_mails(&harness, &alice_token).await.len(), 1);
    assert_eq!(list_mails(&harness, &bob_token).await.len(), 2);

    let deleted_again = delete(
        &harness.router,
        &format!("/api/mails/{mail_id}"),
        &[
            ("x-api-key", API_KEY),
            ("authorization", alice_bearer.as_str()),
        ],
    )
    .await;
    assert_eq!(deleted_again.status, StatusCode::OK);

    let updated = patch(
        &harness.router,
        &format!("/api/admin/mails/{mail_id}"),
        &[("authorization", &auth(&admin_token))],
        json!({ "title": "重要公告（已更新）", "pinned": false }),
    )
    .await;
    assert_eq!(updated.status, StatusCode::OK, "{}", updated.raw_body);
    assert_eq!(updated.body["mail"]["title"], "重要公告（已更新）");
    assert_eq!(updated.body["mail"]["pinned"], false);

    let admin_list = get(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", &auth(&admin_token))],
    )
    .await;
    assert_eq!(admin_list.status, StatusCode::OK);
    assert_eq!(admin_list.body["mails"].as_array().unwrap().len(), 2);

    let removed = delete(
        &harness.router,
        &format!("/api/admin/mails/{mail_id}"),
        &[("authorization", &auth(&admin_token))],
    )
    .await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.raw_body);
    assert_eq!(list_mails(&harness, &bob_token).await.len(), 1);

    let missing_read = post_json(
        &harness.router,
        &format!("/api/mails/{mail_id}/read"),
        &[("x-api-key", API_KEY), ("authorization", &auth(&bob_token))],
        json!({}),
    )
    .await;
    assert_eq!(missing_read.status, StatusCode::NOT_FOUND);
    assert_eq!(missing_read.body["error"], "mail_not_found");
}

#[tokio::test]
async fn admins_manage_only_their_own_mails_while_superadmin_manages_all() {
    let harness = harness_with(
        "http://127.0.0.1:1",
        &["boss@example.com", "second@example.com"],
        &["root@example.com"],
    );
    let boss = register(&harness, "boss", "boss@example.com").await;
    let second = register(&harness, "second", "second@example.com").await;
    let root = register(&harness, "root", "root@example.com").await;
    let user = register(&harness, "alice", "alice@example.com").await;
    let boss_token = boss.body["token"].as_str().unwrap().to_string();
    let boss_id = boss.body["user"]["id"].as_str().unwrap().to_string();
    let second_token = second.body["token"].as_str().unwrap().to_string();
    let root_token = root.body["token"].as_str().unwrap().to_string();
    let user_token = user.body["token"].as_str().unwrap().to_string();
    let user_id = user.body["user"]["id"].as_str().unwrap().to_string();

    let boss_mail = create_mail(
        &harness,
        &boss_token,
        json!({ "title": "boss mail", "sender": "运营组", "content": "only boss" }),
    )
    .await;
    assert_eq!(
        boss_mail.status,
        StatusCode::CREATED,
        "{}",
        boss_mail.raw_body
    );
    assert_eq!(boss_mail.body["mail"]["createdBy"], boss_id);
    let boss_mail_id = boss_mail.body["mail"]["id"].as_str().unwrap().to_string();

    let second_mail = create_mail(
        &harness,
        &second_token,
        json!({ "title": "second mail", "sender": "运营组", "content": "only second" }),
    )
    .await;
    assert_eq!(
        second_mail.status,
        StatusCode::CREATED,
        "{}",
        second_mail.raw_body
    );
    let second_mail_id = second_mail.body["mail"]["id"].as_str().unwrap().to_string();

    let root_mail = create_mail(
        &harness,
        &root_token,
        json!({ "title": "root mail", "sender": "系统", "content": "root" }),
    )
    .await;
    assert_eq!(
        root_mail.status,
        StatusCode::CREATED,
        "{}",
        root_mail.raw_body
    );

    assert_eq!(admin_titles(&harness, &boss_token).await, vec!["boss mail"]);
    assert_eq!(
        admin_titles(&harness, &second_token).await,
        vec!["second mail"]
    );
    assert_eq!(
        admin_titles(&harness, &root_token).await,
        vec!["boss mail", "root mail", "second mail"]
    );

    let foreign_update = patch(
        &harness.router,
        &format!("/api/admin/mails/{boss_mail_id}"),
        &[("authorization", &auth(&second_token))],
        json!({ "title": "hijacked" }),
    )
    .await;
    assert_eq!(foreign_update.status, StatusCode::FORBIDDEN);
    assert_eq!(foreign_update.body["error"], "forbidden");

    let foreign_delete = delete(
        &harness.router,
        &format!("/api/admin/mails/{boss_mail_id}"),
        &[("authorization", &auth(&second_token))],
    )
    .await;
    assert_eq!(foreign_delete.status, StatusCode::FORBIDDEN);

    let root_update = patch(
        &harness.router,
        &format!("/api/admin/mails/{boss_mail_id}"),
        &[("authorization", &auth(&root_token))],
        json!({ "title": "managed by root" }),
    )
    .await;
    assert_eq!(
        root_update.status,
        StatusCode::OK,
        "{}",
        root_update.raw_body
    );

    let root_delete = delete(
        &harness.router,
        &format!("/api/admin/mails/{second_mail_id}"),
        &[("authorization", &auth(&root_token))],
    )
    .await;
    assert_eq!(
        root_delete.status,
        StatusCode::OK,
        "{}",
        root_delete.raw_body
    );

    harness
        .state
        .db
        .get()
        .unwrap()
        .execute(
            "INSERT INTO mails
               (id, title, content, sender, pinned, audience, created_by, created_at, updated_at, expires_at)
             VALUES ('legacy-mail', 'legacy mail', 'legacy', 'system', 0, 'all', NULL, ?1, ?1, ?2)",
            rusqlite::params!["2026-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z"],
        )
        .unwrap();

    assert_eq!(
        admin_titles(&harness, &boss_token).await,
        vec!["managed by root"]
    );
    let root_titles = admin_titles(&harness, &root_token).await;
    assert!(
        root_titles.contains(&"legacy mail".to_string()),
        "{root_titles:?}"
    );

    let legacy_by_admin = patch(
        &harness.router,
        "/api/admin/mails/legacy-mail",
        &[("authorization", &auth(&boss_token))],
        json!({ "title": "nope" }),
    )
    .await;
    assert_eq!(legacy_by_admin.status, StatusCode::FORBIDDEN);

    let legacy_by_root = patch(
        &harness.router,
        "/api/admin/mails/legacy-mail",
        &[("authorization", &auth(&root_token))],
        json!({ "title": "legacy managed" }),
    )
    .await;
    assert_eq!(
        legacy_by_root.status,
        StatusCode::OK,
        "{}",
        legacy_by_root.raw_body
    );

    let promoted = patch(
        &harness.router,
        &format!("/api/superadmin/users/{user_id}/role"),
        &[("authorization", &auth(&root_token))],
        json!({ "role": "reviewer" }),
    )
    .await;
    assert_eq!(promoted.status, StatusCode::OK, "{}", promoted.raw_body);

    let reviewer_mails = get(
        &harness.router,
        "/api/admin/mails",
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&user_token)),
        ],
    )
    .await;
    assert_eq!(reviewer_mails.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn targeted_mail_is_only_visible_to_the_configured_recipients() {
    let harness = harness_with("http://127.0.0.1:1", &["boss@example.com"], &[]);
    let admin_token = session(&harness, "boss", "boss@example.com").await;
    let alice_token = session(&harness, "alice", "alice@example.com").await;
    let bob_token = session(&harness, "bob", "bob@example.com").await;
    let carol_token = session(&harness, "carol", "carol@example.com").await;

    let missing_recipients = create_mail(
        &harness,
        &admin_token,
        json!({ "title": "targeted", "sender": "系统", "content": "hi", "audience": "users" }),
    )
    .await;
    assert_eq!(missing_recipients.status, StatusCode::BAD_REQUEST);
    assert_eq!(missing_recipients.body["error"], "invalid_input");

    let unknown = create_mail(
        &harness,
        &admin_token,
        json!({
            "title": "targeted",
            "sender": "系统",
            "content": "hi",
            "audience": "users",
            "recipients": ["nobody"],
        }),
    )
    .await;
    assert_eq!(unknown.status, StatusCode::BAD_REQUEST);
    assert_eq!(unknown.body["error"], "unknown_recipient");
    assert_eq!(unknown.body["recipient"], "nobody");

    let created = create_mail(
        &harness,
        &admin_token,
        json!({
            "title": "inner test",
            "sender": "系统",
            "content": "only for some",
            "audience": "users",
            "recipients": ["alice", "BOB@example.com", "alice@example.com"],
        }),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.raw_body);
    assert_eq!(created.body["mail"]["audience"], "users");
    let usernames: Vec<&str> = created.body["mail"]["recipients"]
        .as_array()
        .unwrap()
        .iter()
        .map(|recipient| recipient["username"].as_str().unwrap())
        .collect();
    assert_eq!(usernames, vec!["alice", "bob"]);

    assert_eq!(list_mails(&harness, &alice_token).await.len(), 1);
    assert_eq!(list_mails(&harness, &bob_token).await.len(), 1);
    assert_eq!(list_mails(&harness, &carol_token).await.len(), 0);

    let mail_id = created.body["mail"]["id"].as_str().unwrap().to_string();
    let forbidden_read = post_json(
        &harness.router,
        &format!("/api/mails/{mail_id}/read"),
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&carol_token)),
        ],
        json!({}),
    )
    .await;
    assert_eq!(forbidden_read.status, StatusCode::NOT_FOUND);

    let forbidden_delete = delete(
        &harness.router,
        &format!("/api/mails/{mail_id}"),
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&carol_token)),
        ],
    )
    .await;
    assert_eq!(forbidden_delete.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn mail_expires_after_thirty_days_and_is_deleted_from_the_cloud() {
    let current = Arc::new(Mutex::new(parse_iso("2026-01-01T00:00:00.000Z").unwrap()));
    let handle = Arc::clone(&current);
    let clock: Clock = Arc::new(move || *handle.lock().unwrap());

    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["boss@example.com".to_string()],
        clock: Some(clock),
        ..HarnessOptions::default()
    });
    let admin_token = session(&harness, "boss", "boss@example.com").await;
    let alice_token = session(&harness, "alice", "alice@example.com").await;

    let default_ttl = create_mail(
        &harness,
        &admin_token,
        json!({ "title": "default retention", "sender": "系统", "content": "30 days" }),
    )
    .await;
    assert_eq!(
        default_ttl.status,
        StatusCode::CREATED,
        "{}",
        default_ttl.raw_body
    );
    assert_eq!(
        default_ttl.body["mail"]["expiresAt"],
        "2026-01-31T00:00:00.000Z"
    );

    let short_ttl = create_mail(
        &harness,
        &admin_token,
        json!({
            "title": "one day",
            "sender": "系统",
            "content": "shorter",
            "ttlDays": 1,
        }),
    )
    .await;
    assert_eq!(
        short_ttl.status,
        StatusCode::CREATED,
        "{}",
        short_ttl.raw_body
    );

    assert_eq!(list_mails(&harness, &alice_token).await.len(), 2);

    *current.lock().unwrap() = parse_iso("2026-01-02T01:00:00.000Z").unwrap();
    let remaining: Vec<String> = list_mails(&harness, &alice_token)
        .await
        .iter()
        .map(|mail| mail["title"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(remaining, vec!["default retention"]);

    let admin_after_day = get(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", &auth(&admin_token))],
    )
    .await;
    assert_eq!(admin_after_day.body["mails"].as_array().unwrap().len(), 1);

    *current.lock().unwrap() = parse_iso("2026-01-31T00:00:00.000Z").unwrap();
    assert_eq!(list_mails(&harness, &alice_token).await.len(), 0);

    let rows: i64 = harness
        .state
        .db
        .get()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM mails", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 0);

    let invalid_ttl = create_mail(
        &harness,
        &admin_token,
        json!({
            "title": "too long",
            "sender": "系统",
            "content": "nope",
            "ttlDays": 31,
        }),
    )
    .await;
    assert_eq!(invalid_ttl.status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid_ttl.body["error"], "invalid_input");
}

#[tokio::test]
async fn mail_payloads_are_validated_and_missing_records_return_404() {
    let harness = harness_with("http://127.0.0.1:1", &["boss@example.com"], &[]);
    let admin_token = session(&harness, "boss", "boss@example.com").await;
    let alice_token = session(&harness, "alice", "alice@example.com").await;

    for body in [
        json!({ "sender": "系统", "content": "hi" }),
        json!({ "title": "hi", "content": "hi" }),
        json!({ "title": "hi", "sender": "系统" }),
        json!({ "title": "hi", "sender": "系统", "content": "hi", "pinned": "yes" }),
        json!({
            "title": "hi",
            "sender": "系统",
            "content": "x".repeat(64 * 1024 + 1),
        }),
    ] {
        let response = create_mail(&harness, &admin_token, body).await;
        assert_eq!(
            response.status,
            StatusCode::BAD_REQUEST,
            "{}",
            response.raw_body
        );
    }

    let empty_update = patch(
        &harness.router,
        "/api/admin/mails/does-not-exist",
        &[("authorization", &auth(&admin_token))],
        json!({}),
    )
    .await;
    assert_eq!(empty_update.status, StatusCode::BAD_REQUEST);

    let missing_update = patch(
        &harness.router,
        "/api/admin/mails/does-not-exist",
        &[("authorization", &auth(&admin_token))],
        json!({ "title": "x" }),
    )
    .await;
    assert_eq!(missing_update.status, StatusCode::NOT_FOUND);

    let missing_admin_delete = delete(
        &harness.router,
        "/api/admin/mails/does-not-exist",
        &[("authorization", &auth(&admin_token))],
    )
    .await;
    assert_eq!(missing_admin_delete.status, StatusCode::NOT_FOUND);

    let missing_read = post_json(
        &harness.router,
        "/api/mails/does-not-exist/read",
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&alice_token)),
        ],
        json!({}),
    )
    .await;
    assert_eq!(missing_read.status, StatusCode::NOT_FOUND);

    let missing_delete = delete(
        &harness.router,
        "/api/mails/does-not-exist",
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&alice_token)),
        ],
    )
    .await;
    assert_eq!(missing_delete.status, StatusCode::NOT_FOUND);
}
