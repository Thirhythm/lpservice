mod common;

use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use serde_json::json;

use lpservice::accounts::{AccountService, AccountServiceOptions};
use lpservice::db::open_database;
use lpservice::time::{parse_iso, Clock};

use common::*;

#[tokio::test]
async fn register_login_me_and_logout() {
    let harness = Harness::new(HarnessOptions::default());

    let registered = register(&harness, "Alice", "alice@example.com").await;
    assert_eq!(
        registered.status,
        StatusCode::CREATED,
        "{}",
        registered.raw_body
    );
    assert_eq!(registered.body["user"]["username"], "Alice");
    assert_eq!(registered.body["user"]["email"], "alice@example.com");
    assert_eq!(registered.body["user"]["role"], "user");
    assert_eq!(registered.body["user"]["status"], "active");
    assert!(registered.body["token"].as_str().unwrap().len() > 20);
    assert_eq!(registered.headers.get("cache-control").unwrap(), "no-store");
    let token = registered.body["token"].as_str().unwrap().to_string();

    for email in ["alice@example.com", "ALICE@EXAMPLE.COM"] {
        let login = post(
            &harness.router,
            "/api/account/login",
            &[],
            json!({ "email": email, "password": PASSWORD }),
        )
        .await;
        assert_eq!(login.status, StatusCode::OK, "{}", login.raw_body);
        assert_eq!(login.body["user"]["username"], "Alice");
    }

    let by_username = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "identifier": "alice", "password": PASSWORD }),
    )
    .await;
    assert_eq!(by_username.status, StatusCode::BAD_REQUEST);

    let wrong = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "alice@example.com", "password": "wrong-password" }),
    )
    .await;
    assert_eq!(wrong.status, StatusCode::UNAUTHORIZED);
    assert_eq!(wrong.body["error"], "invalid_credentials");

    let unknown = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "nobody@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(unknown.status, StatusCode::UNAUTHORIZED);

    let bearer = auth(&token);
    let me = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(me.status, StatusCode::OK);
    assert_eq!(me.body["user"]["username"], "Alice");

    let logout = post(
        &harness.router,
        "/api/account/logout",
        &[("authorization", bearer.as_str())],
        json!({}),
    )
    .await;
    assert_eq!(logout.status, StatusCode::OK);
    assert_eq!(logout.body["ok"], true);

    let after_logout = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(after_logout.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn register_rejects_duplicates_and_invalid_fields() {
    let harness = Harness::new(HarnessOptions::default());
    register(&harness, "Alice", "alice@example.com").await;

    let duplicate_username = register(&harness, "ALICE", "other1@example.com").await;
    assert_eq!(duplicate_username.status, StatusCode::CONFLICT);
    assert_eq!(duplicate_username.body["error"], "account_exists");

    let duplicate_email = post(
        &harness.router,
        "/api/account/register/code",
        &[],
        json!({ "email": "ALICE@example.com" }),
    )
    .await;
    assert_eq!(duplicate_email.status, StatusCode::CONFLICT);

    let invalid_username = register(&harness, "a", "bob1@example.com").await;
    assert_eq!(invalid_username.status, StatusCode::BAD_REQUEST);

    let invalid_email = post(
        &harness.router,
        "/api/account/register/code",
        &[],
        json!({ "email": "not-an-email" }),
    )
    .await;
    assert_eq!(invalid_email.status, StatusCode::BAD_REQUEST);

    let code = request_code(&harness, "bob2@example.com").await;
    let short_password = post(
        &harness.router,
        "/api/account/register",
        &[],
        json!({
            "username": "bob",
            "email": "bob2@example.com",
            "password": "short",
            "code": code,
        }),
    )
    .await;
    assert_eq!(short_password.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn registration_without_a_code_is_rejected() {
    let harness = Harness::new(HarnessOptions::default());
    let response = post(
        &harness.router,
        "/api/account/register",
        &[],
        json!({
            "username": "alice",
            "email": "alice@example.com",
            "password": PASSWORD,
        }),
    )
    .await;
    assert_eq!(response.status, StatusCode::BAD_REQUEST);
    assert_eq!(response.body["error"], "invalid_code");
}

#[tokio::test]
async fn chinese_usernames_are_supported_and_nfkc_normalized() {
    let harness = Harness::new(HarnessOptions::default());

    let zhangsan = register(&harness, "张三", "zhangsan@example.com").await;
    assert_eq!(
        zhangsan.status,
        StatusCode::CREATED,
        "{}",
        zhangsan.raw_body
    );
    assert_eq!(zhangsan.body["user"]["username"], "张三");

    let login = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "zhangsan@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(login.status, StatusCode::OK, "{}", login.raw_body);
    assert_eq!(login.body["user"]["username"], "张三");

    let duplicate_chinese = register(&harness, " 张三 ", "zhangsan2@example.com").await;
    assert_eq!(duplicate_chinese.status, StatusCode::CONFLICT);

    register(&harness, "Alice", "alice@example.com").await;
    let full_width = register(&harness, "ＡＬＩＣＥ", "alice2@example.com").await;
    assert_eq!(full_width.status, StatusCode::CONFLICT);
    assert_eq!(full_width.body["error"], "account_exists");
}

#[tokio::test]
async fn admin_and_superadmin_roles_come_from_environment_lists() {
    let harness = Harness::new(HarnessOptions {
        admin_emails: vec![
            "boss@example.com".to_string(),
            "both@example.com".to_string(),
        ],
        super_admin_emails: vec![
            "root@example.com".to_string(),
            "both@example.com".to_string(),
        ],
        ..HarnessOptions::default()
    });

    let root = register(&harness, "root", "root@example.com").await;
    assert_eq!(root.body["user"]["role"], "superadmin");

    let both = register(&harness, "both", "both@example.com").await;
    assert_eq!(both.body["user"]["role"], "superadmin");

    let boss = register(&harness, "boss", "boss@example.com").await;
    assert_eq!(boss.body["user"]["role"], "admin");

    let regular = register(&harness, "regular", "regular@example.com").await;
    assert_eq!(regular.body["user"]["role"], "user");
}

#[tokio::test]
async fn email_changes_require_a_verified_address() {
    let harness = Harness::new(HarnessOptions::default());
    let alice = register(&harness, "Alice", "alice@example.com").await;
    register(&harness, "bob", "bob@example.com").await;
    let token = alice.body["token"].as_str().unwrap().to_string();
    let bearer = auth(&token);

    let same_email = request(
        &harness.router,
        axum::http::Method::PATCH,
        "/api/account/me",
        &[("authorization", bearer.as_str())],
        Some(json!({ "email": "alice@example.com" })),
    )
    .await;
    assert_eq!(same_email.status, StatusCode::OK, "{}", same_email.raw_body);

    let unsupported = post(
        &harness.router,
        "/api/account/email-change/code",
        &[("authorization", bearer.as_str())],
        json!({ "email": "alice@example.org" }),
    )
    .await;
    assert_eq!(unsupported.status, StatusCode::BAD_REQUEST);
    assert_eq!(unsupported.body["error"], "email_not_allowed");

    let taken = post(
        &harness.router,
        "/api/account/email-change/code",
        &[("authorization", bearer.as_str())],
        json!({ "email": "bob@example.com" }),
    )
    .await;
    assert_eq!(taken.status, StatusCode::CONFLICT);
    assert_eq!(taken.body["error"], "account_exists");

    let code_response = post(
        &harness.router,
        "/api/account/email-change/code",
        &[("authorization", bearer.as_str())],
        json!({ "email": "alice2@example.com" }),
    )
    .await;
    assert_eq!(
        code_response.status,
        StatusCode::OK,
        "{}",
        code_response.raw_body
    );
    let code = harness.mail.last_code("alice2@example.com");
    let wrong = if code == "000000" { "000001" } else { "000000" };

    let missing_code = request(
        &harness.router,
        axum::http::Method::PATCH,
        "/api/account/me",
        &[("authorization", bearer.as_str())],
        Some(json!({ "email": "alice2@example.com" })),
    )
    .await;
    assert_eq!(missing_code.status, StatusCode::BAD_REQUEST);

    let wrong_code = request(
        &harness.router,
        axum::http::Method::PATCH,
        "/api/account/me",
        &[("authorization", bearer.as_str())],
        Some(json!({ "email": "alice2@example.com", "code": wrong })),
    )
    .await;
    assert_eq!(wrong_code.status, StatusCode::BAD_REQUEST);
    assert_eq!(wrong_code.body["error"], "invalid_code");

    let updated = request(
        &harness.router,
        axum::http::Method::PATCH,
        "/api/account/me",
        &[("authorization", bearer.as_str())],
        Some(json!({ "email": "alice2@example.com", "code": code })),
    )
    .await;
    assert_eq!(updated.status, StatusCode::OK, "{}", updated.raw_body);
    assert_eq!(updated.body["user"]["email"], "alice2@example.com");

    let relogin = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "alice2@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(relogin.status, StatusCode::OK, "{}", relogin.raw_body);
}

#[tokio::test]
async fn profile_and_password_updates_revoke_other_sessions() {
    let harness = Harness::new(HarnessOptions::default());
    let registered = register(&harness, "alice", "alice@example.com").await;
    let token = registered.body["token"].as_str().unwrap().to_string();
    let bearer = auth(&token);

    let second_login = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "alice@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(second_login.status, StatusCode::OK);
    let second_token = second_login.body["token"].as_str().unwrap().to_string();

    let code_response = post(
        &harness.router,
        "/api/account/email-change/code",
        &[("authorization", bearer.as_str())],
        json!({ "email": "alice_new@example.com" }),
    )
    .await;
    assert_eq!(
        code_response.status,
        StatusCode::OK,
        "{}",
        code_response.raw_body
    );
    let code = harness.mail.last_code("alice_new@example.com");

    let profile = request(
        &harness.router,
        axum::http::Method::PATCH,
        "/api/account/me",
        &[("authorization", bearer.as_str())],
        Some(json!({
            "username": "alice_new",
            "email": "alice_new@example.com",
            "code": code,
        })),
    )
    .await;
    assert_eq!(profile.status, StatusCode::OK, "{}", profile.raw_body);
    assert_eq!(profile.body["user"]["username"], "alice_new");
    assert_eq!(profile.body["user"]["email"], "alice_new@example.com");

    let wrong_current = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/account/password",
        &[("authorization", bearer.as_str())],
        Some(json!({
            "currentPassword": "wrong-password",
            "newPassword": "newpassword123",
        })),
    )
    .await;
    assert_eq!(wrong_current.status, StatusCode::BAD_REQUEST);
    assert_eq!(wrong_current.body["error"], "invalid_current_password");

    let changed = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/account/password",
        &[("authorization", bearer.as_str())],
        Some(json!({
            "currentPassword": PASSWORD,
            "newPassword": "newpassword123",
        })),
    )
    .await;
    assert_eq!(changed.status, StatusCode::OK, "{}", changed.raw_body);

    let second_bearer = auth(&second_token);
    let revoked = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", second_bearer.as_str())],
    )
    .await;
    assert_eq!(revoked.status, StatusCode::UNAUTHORIZED);

    let kept = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(kept.status, StatusCode::OK);

    let old_password = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "alice_new@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(old_password.status, StatusCode::UNAUTHORIZED);

    let new_password = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "alice_new@example.com", "password": "newpassword123" }),
    )
    .await;
    assert_eq!(new_password.status, StatusCode::OK);
}

#[tokio::test]
async fn config_sync_uses_version_optimistic_locking_and_size_limits() {
    let harness = Harness::new(HarnessOptions::default());
    let registered = register(&harness, "alice", "alice@example.com").await;
    let token = registered.body["token"].as_str().unwrap().to_string();
    let bearer = auth(&token);
    let headers = [("authorization", bearer.as_str())];

    let empty = get(&harness.router, "/api/account/config", &headers).await;
    assert_eq!(empty.status, StatusCode::OK);
    assert_eq!(
        empty.body,
        json!({ "version": 0, "config": null, "updatedAt": null })
    );

    let first = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/account/config",
        &headers,
        Some(json!({ "version": 0, "config": { "theme": "dark", "modules": ["sympathy"] } })),
    )
    .await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.raw_body);
    assert_eq!(first.body["version"], 1);
    assert_eq!(
        first.body["config"],
        json!({ "theme": "dark", "modules": ["sympathy"] })
    );
    assert!(first.body["updatedAt"].is_string());

    let stale = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/account/config",
        &headers,
        Some(json!({ "version": 0, "config": { "theme": "light" } })),
    )
    .await;
    assert_eq!(stale.status, StatusCode::CONFLICT);
    assert_eq!(stale.body["error"], "version_conflict");
    assert_eq!(stale.body["version"], 1);

    let second = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/account/config",
        &headers,
        Some(json!({ "version": 1, "config": [1, 2, 3] })),
    )
    .await;
    assert_eq!(second.status, StatusCode::OK);
    assert_eq!(second.body["version"], 2);

    let fetched = get(&harness.router, "/api/account/config", &headers).await;
    assert_eq!(fetched.body["config"], json!([1, 2, 3]));

    let missing_config = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/account/config",
        &headers,
        Some(json!({ "version": 2 })),
    )
    .await;
    assert_eq!(missing_config.status, StatusCode::BAD_REQUEST);

    let huge = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/account/config",
        &headers,
        Some(json!({ "version": 2, "config": { "blob": "x".repeat(1024 * 1024 + 1) } })),
    )
    .await;
    assert_eq!(huge.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(huge.body["error"], "config_too_large");

    let anonymous = get(&harness.router, "/api/account/config", &[]).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn account_tokens_do_not_replace_the_api_key_on_download_endpoints() {
    let harness = Harness::new(HarnessOptions::default());
    let registered = register(&harness, "alice", "alice@example.com").await;
    let token = registered.body["token"].as_str().unwrap().to_string();

    let with_token = get(
        &harness.router,
        "/api/download?module=sympathy",
        &[("authorization", &auth(&token))],
    )
    .await;
    assert_eq!(with_token.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn dashboard_overview_requires_manager_roles() {
    let harness = Harness::new(HarnessOptions {
        super_admin_emails: vec!["root@example.com".to_string()],
        ..HarnessOptions::default()
    });
    let root = register(&harness, "root", "root@example.com").await;
    let admin = register(&harness, "admin", "admin@example.com").await;
    let reviewer = register(&harness, "review", "review@example.com").await;
    harness.promote("review@example.com", "reviewer");
    harness.promote("admin@example.com", "admin");
    let user = register(&harness, "user1", "user1@example.com").await;

    let root_token = root.body["token"].as_str().unwrap().to_string();
    let admin_token = admin.body["token"].as_str().unwrap().to_string();
    let reviewer_token = reviewer.body["token"].as_str().unwrap().to_string();
    let user_token = user.body["token"].as_str().unwrap().to_string();
    let api_key_header = ("x-api-key", API_KEY);

    let denied = get(
        &harness.router,
        "/api/dashboard/overview",
        &[("authorization", &auth(&user_token)), api_key_header],
    )
    .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);
    assert_eq!(denied.body["message"], "reviewer role or higher required");

    let reviewer_overview = get(
        &harness.router,
        "/api/dashboard/overview",
        &[("authorization", &auth(&reviewer_token)), api_key_header],
    )
    .await;
    assert_eq!(
        reviewer_overview.status,
        StatusCode::OK,
        "{}",
        reviewer_overview.raw_body
    );
    assert_eq!(reviewer_overview.body["totalUsers"], 4);
    assert!(reviewer_overview.body.get("system").is_none());
    assert_eq!(reviewer_overview.body["service"]["mode"], "running");
    assert!(reviewer_overview.body["generatedAt"].is_string());

    let admin_overview = get(
        &harness.router,
        "/api/dashboard/overview",
        &[("authorization", &auth(&admin_token)), api_key_header],
    )
    .await;
    assert_eq!(admin_overview.status, StatusCode::OK);
    assert!(admin_overview.body.get("system").is_none());

    let root_overview = get(
        &harness.router,
        "/api/dashboard/overview",
        &[("authorization", &auth(&root_token)), api_key_header],
    )
    .await;
    assert_eq!(
        root_overview.status,
        StatusCode::OK,
        "{}",
        root_overview.raw_body
    );
    assert_eq!(root_overview.body["totalUsers"], 4);
    assert!(
        root_overview.body["system"]["cpu"]["cores"]
            .as_u64()
            .unwrap()
            > 0
    );
}

#[tokio::test]
async fn mail_client_lists_marks_and_hides_mails() {
    let harness = Harness::new(HarnessOptions::default());
    let registered = register(&harness, "alice", "alice@example.com").await;
    let token = registered.body["token"].as_str().unwrap().to_string();
    let bearer = auth(&token);
    let headers = [("authorization", bearer.as_str()), ("x-api-key", API_KEY)];

    harness.insert_mail(
        "welcome",
        "hello",
        "2026-01-01T00:00:00.000Z",
        "2999-01-01T00:00:00.000Z",
    );
    harness.insert_mail(
        "expired",
        "gone",
        "2026-01-01T00:00:00.000Z",
        "2000-01-01T00:00:00.000Z",
    );

    let listed = get(&harness.router, "/api/mails", &headers).await;
    assert_eq!(listed.status, StatusCode::OK);
    let mails = listed.body["mails"].as_array().unwrap();
    assert_eq!(mails.len(), 1);
    assert_eq!(mails[0]["title"], "welcome");
    assert_eq!(mails[0]["read"], false);
    assert_eq!(mails[0]["readAt"], serde_json::Value::Null);
    let mail_id = mails[0]["id"].as_str().unwrap().to_string();

    let read = post(
        &harness.router,
        &format!("/api/mails/{mail_id}/read"),
        &headers,
        json!({}),
    )
    .await;
    assert_eq!(read.status, StatusCode::OK);
    assert_eq!(read.body["ok"], true);
    assert!(read.body["readAt"].is_string());

    let listed_again = get(&harness.router, "/api/mails", &headers).await;
    assert_eq!(listed_again.body["mails"][0]["read"], true);

    let deleted = request(
        &harness.router,
        axum::http::Method::DELETE,
        &format!("/api/mails/{mail_id}"),
        &headers,
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK);

    let after_delete = get(&harness.router, "/api/mails", &headers).await;
    assert_eq!(after_delete.body["mails"].as_array().unwrap().len(), 0);

    let missing = post(
        &harness.router,
        "/api/mails/unknown/read",
        &headers,
        json!({}),
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
    assert_eq!(missing.body["error"], "mail_not_found");
}

#[tokio::test]
async fn session_tokens_expire_and_slide_with_use() {
    let now = Arc::new(Mutex::new(parse_iso("2026-01-01T00:00:00.000Z").unwrap()));
    let clock_now = Arc::clone(&now);
    let clock: Clock = Arc::new(move || *clock_now.lock().unwrap());

    let pool = open_database(std::path::Path::new(":memory:")).unwrap();
    let service = AccountService::new(AccountServiceOptions {
        pool,
        admin_emails: Default::default(),
        super_admin_emails: Default::default(),
        token_ttl_days: 1,
        allowed_email_domains: Some(allowed_domains()),
        clock: Some(clock),
    });

    let session = service
        .register(&json!({
            "username": "timeuser",
            "email": "time@example.com",
            "password": PASSWORD,
        }))
        .unwrap();
    assert_eq!(
        service
            .authenticate(&session.token)
            .unwrap()
            .unwrap()
            .username,
        "timeuser"
    );

    *now.lock().unwrap() = parse_iso("2026-01-01T12:00:00.000Z").unwrap();
    assert!(service.authenticate(&session.token).unwrap().is_some());

    *now.lock().unwrap() = parse_iso("2026-01-02T13:00:00.000Z").unwrap();
    assert!(service.authenticate(&session.token).unwrap().is_none());
}

#[tokio::test]
async fn legacy_password_hashes_remain_valid() {
    let directory = tempfile::tempdir().unwrap();
    let db_path = directory.path().join("accounts.db");
    let pool = open_database(&db_path).unwrap();
    {
        let connection = pool.get().unwrap();
        // RFC 7914 vector 3 scrypt hash in the NodeJS `scrypt$N$r$p$salt$key`
        // format for the password "pleaseletmein".
        connection
            .execute(
                "INSERT INTO users
                   (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
                 VALUES ('legacy-1', 'Legacy', 'legacy', 'legacy@qq.com', 'legacy@qq.com', ?1, 'user', 'active',
                         '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')",
                rusqlite::params![
                    "scrypt$16384$8$1$U29kaXVtQ2hsb3JpZGU=$cCO9yzr9c0hGHAbNgf046/2o+7qQT44+qbVD9lRdofLVQylVYT8Pz2LUlwUkKpr55h6F3A1lHkDfzwF7RVdYhw=="
                ],
            )
            .unwrap();
    }

    let service = AccountService::new(AccountServiceOptions {
        pool,
        admin_emails: Default::default(),
        super_admin_emails: Default::default(),
        token_ttl_days: 30,
        allowed_email_domains: Some(allowed_domains()),
        clock: None,
    });

    let session = service
        .login(&json!({ "email": "legacy@qq.com", "password": "pleaseletmein" }))
        .unwrap();
    assert_eq!(session.user.username, "Legacy");
}

#[tokio::test]
async fn stored_configs_survive_reopening_the_database() {
    let directory = tempfile::tempdir().unwrap();
    let db_path = directory.path().join("accounts.db");

    let pool = open_database(&db_path).unwrap();
    let service = AccountService::new(AccountServiceOptions {
        pool: pool.clone(),
        admin_emails: Default::default(),
        super_admin_emails: Default::default(),
        token_ttl_days: 30,
        allowed_email_domains: Some(allowed_domains()),
        clock: None,
    });
    let session = service
        .register(&json!({
            "username": "alice",
            "email": "alice@example.com",
            "password": PASSWORD,
        }))
        .unwrap();
    let saved = service
        .save_config(
            &session.user.id,
            &json!({ "version": 0, "config": { "theme": "dark" } }),
        )
        .unwrap();
    assert_eq!(saved.version, 1);
    drop(service);
    drop(pool);

    let reopened = open_database(&db_path).unwrap();
    let service = AccountService::new(AccountServiceOptions {
        pool: reopened,
        admin_emails: Default::default(),
        super_admin_emails: Default::default(),
        token_ttl_days: 30,
        allowed_email_domains: Some(allowed_domains()),
        clock: None,
    });
    let document = service.get_config(&session.user.id).unwrap();
    assert_eq!(document.version, 1);
    assert_eq!(document.config, json!({ "theme": "dark" }));
}

#[tokio::test]
async fn superadmin_list_filters_and_role_assignments() {
    let harness = Harness::new(HarnessOptions {
        super_admin_emails: vec!["root@example.com".to_string()],
        ..HarnessOptions::default()
    });
    let root = register(&harness, "root", "root@example.com").await;
    let alice = register(&harness, "alice", "alice@example.com").await;
    let root_token = root.body["token"].as_str().unwrap().to_string();
    let alice_token = alice.body["token"].as_str().unwrap().to_string();
    let alice_id = alice.body["user"]["id"].as_str().unwrap().to_string();
    let root_id = root.body["user"]["id"].as_str().unwrap().to_string();
    let bearer = auth(&root_token);

    let list = get(
        &harness.router,
        "/api/superadmin/users?q=ali&role=user",
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(list.status, StatusCode::OK, "{}", list.raw_body);
    assert_eq!(list.body["total"], 1);
    assert_eq!(list.body["users"][0]["id"], alice_id);

    let promoted = request(
        &harness.router,
        axum::http::Method::PATCH,
        &format!("/api/superadmin/users/{alice_id}/role"),
        &[("authorization", bearer.as_str())],
        Some(json!({ "role": "reviewer" })),
    )
    .await;
    assert_eq!(promoted.status, StatusCode::OK, "{}", promoted.raw_body);
    assert_eq!(promoted.body["user"]["role"], "reviewer");

    let me = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", &auth(&alice_token))],
    )
    .await;
    assert_eq!(me.body["user"]["role"], "reviewer");

    let invalid = request(
        &harness.router,
        axum::http::Method::PATCH,
        &format!("/api/superadmin/users/{alice_id}/role"),
        &[("authorization", bearer.as_str())],
        Some(json!({ "role": "owner" })),
    )
    .await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid.body["error"], "invalid_role");

    let protected_root = request(
        &harness.router,
        axum::http::Method::PATCH,
        &format!("/api/superadmin/users/{root_id}/role"),
        &[("authorization", bearer.as_str())],
        Some(json!({ "role": "admin" })),
    )
    .await;
    assert_eq!(protected_root.status, StatusCode::FORBIDDEN);

    let missing = request(
        &harness.router,
        axum::http::Method::PATCH,
        "/api/superadmin/users/does-not-exist/role",
        &[("authorization", bearer.as_str())],
        Some(json!({ "role": "admin" })),
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);

    let not_super = get(
        &harness.router,
        "/api/superadmin/users",
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&alice_token)),
        ],
    )
    .await;
    assert_eq!(not_super.status, StatusCode::FORBIDDEN);

    let promoted_to_super = request(
        &harness.router,
        axum::http::Method::PATCH,
        &format!("/api/superadmin/users/{alice_id}/role"),
        &[("authorization", bearer.as_str())],
        Some(json!({ "role": "superadmin" })),
    )
    .await;
    assert_eq!(
        promoted_to_super.status,
        StatusCode::OK,
        "{}",
        promoted_to_super.raw_body
    );
    assert_eq!(promoted_to_super.body["user"]["role"], "superadmin");

    let super_list = get(
        &harness.router,
        "/api/superadmin/users",
        &[("authorization", &auth(&alice_token))],
    )
    .await;
    assert_eq!(super_list.status, StatusCode::OK, "{}", super_list.raw_body);

    let demoted = request(
        &harness.router,
        axum::http::Method::PATCH,
        &format!("/api/superadmin/users/{alice_id}/role"),
        &[("authorization", bearer.as_str())],
        Some(json!({ "role": "user" })),
    )
    .await;
    assert_eq!(demoted.status, StatusCode::OK, "{}", demoted.raw_body);
    assert_eq!(demoted.body["user"]["role"], "user");
}

#[tokio::test]
async fn maintenance_mode_blocks_clients_and_ordinary_users_but_not_admins() {
    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["boss@example.com".to_string()],
        super_admin_emails: vec!["root@example.com".to_string()],
        ..HarnessOptions::default()
    });
    let root = register(&harness, "root", "root@example.com").await;
    let boss = register(&harness, "boss", "boss@example.com").await;
    let alice = register(&harness, "alice", "alice@example.com").await;
    let root_token = root.body["token"].as_str().unwrap().to_string();
    let boss_token = boss.body["token"].as_str().unwrap().to_string();
    let alice_token = alice.body["token"].as_str().unwrap().to_string();

    let initial = get(
        &harness.router,
        "/api/superadmin/service-state",
        &[("authorization", &auth(&root_token))],
    )
    .await;
    assert_eq!(initial.status, StatusCode::OK);
    assert_eq!(
        initial.body,
        json!({ "mode": "running", "updatedAt": null })
    );

    let forbidden = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/superadmin/service-state",
        &[("authorization", &auth(&boss_token))],
        Some(json!({ "mode": "maintenance" })),
    )
    .await;
    assert_eq!(forbidden.status, StatusCode::FORBIDDEN);

    let enabled = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/superadmin/service-state",
        &[("authorization", &auth(&root_token))],
        Some(json!({ "mode": "maintenance" })),
    )
    .await;
    assert_eq!(enabled.status, StatusCode::OK, "{}", enabled.raw_body);
    assert_eq!(enabled.body["mode"], "maintenance");

    let still_registers = register(&harness, "carol", "carol@example.com").await;
    assert_eq!(still_registers.body["user"]["role"], "user");
    let still_logs_in = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "alice@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(still_logs_in.status, StatusCode::OK);

    let user_mails = get(
        &harness.router,
        "/api/mails",
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&alice_token)),
        ],
    )
    .await;
    assert_eq!(user_mails.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(user_mails.body["error"], "service_maintenance");

    let user_me = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", &auth(&alice_token))],
    )
    .await;
    assert_eq!(user_me.status, StatusCode::SERVICE_UNAVAILABLE);

    let admin_me = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", &auth(&boss_token))],
    )
    .await;
    assert_eq!(admin_me.status, StatusCode::OK);

    let admin_mails = get(
        &harness.router,
        "/api/admin/mails",
        &[("authorization", &auth(&boss_token))],
    )
    .await;
    assert_eq!(admin_mails.status, StatusCode::OK);

    let download = get(
        &harness.router,
        "/api/download?module=sympathy",
        &[("x-api-key", API_KEY)],
    )
    .await;
    assert_eq!(download.status, StatusCode::SERVICE_UNAVAILABLE);

    let resumed = request(
        &harness.router,
        axum::http::Method::PUT,
        "/api/superadmin/service-state",
        &[("authorization", &auth(&root_token))],
        Some(json!({ "mode": "running" })),
    )
    .await;
    assert_eq!(resumed.status, StatusCode::OK, "{}", resumed.raw_body);

    let user_mails_again = get(
        &harness.router,
        "/api/mails",
        &[
            ("x-api-key", API_KEY),
            ("authorization", &auth(&alice_token)),
        ],
    )
    .await;
    assert_eq!(user_mails_again.status, StatusCode::OK);
}

#[tokio::test]
async fn password_reset_and_public_account_endpoints() {
    let harness = Harness::new(HarnessOptions::default());
    register(&harness, "alice", "alice@example.com").await;

    let login_without_key = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "nobody@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(login_without_key.status, StatusCode::UNAUTHORIZED);
    assert_eq!(login_without_key.body["error"], "invalid_credentials");

    let reset_code = post(
        &harness.router,
        "/api/account/password-reset/code",
        &[],
        json!({ "email": "alice@example.com" }),
    )
    .await;
    assert_eq!(reset_code.status, StatusCode::OK, "{}", reset_code.raw_body);

    let wrong_code = post(
        &harness.router,
        "/api/account/password-reset",
        &[],
        json!({
            "email": "alice@example.com",
            "code": "000000",
            "newPassword": "newpassword123",
        }),
    )
    .await;
    assert_eq!(wrong_code.status, StatusCode::BAD_REQUEST);

    let code = harness.mail.last_code("alice@example.com");
    let reset = post(
        &harness.router,
        "/api/account/password-reset",
        &[],
        json!({
            "email": "alice@example.com",
            "code": code,
            "newPassword": "newpassword123",
        }),
    )
    .await;
    assert_eq!(reset.status, StatusCode::OK, "{}", reset.raw_body);

    let relogin = post(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "alice@example.com", "password": "newpassword123" }),
    )
    .await;
    assert_eq!(relogin.status, StatusCode::OK, "{}", relogin.raw_body);
    let token = relogin.body["token"].as_str().unwrap().to_string();

    let me_without_key = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", &auth(&token))],
    )
    .await;
    assert_eq!(me_without_key.status, StatusCode::OK);

    let mails_without_key = get(
        &harness.router,
        "/api/mails",
        &[("authorization", &auth(&token))],
    )
    .await;
    assert_eq!(mails_without_key.status, StatusCode::UNAUTHORIZED);

    let mails_with_key = get(
        &harness.router,
        "/api/mails",
        &[("x-api-key", API_KEY), ("authorization", &auth(&token))],
    )
    .await;
    assert_eq!(mails_with_key.status, StatusCode::OK);
}
