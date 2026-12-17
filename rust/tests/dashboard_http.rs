mod common;

use std::sync::{Arc, Mutex};

use axum::http::{header, StatusCode};
use serde_json::json;

use lpservice::time::{parse_iso, Clock};

use common::{
    auth, delete, get, patch, post as post_json, register, Harness, HarnessOptions, API_KEY,
    PASSWORD,
};

fn clock_at(initial: &str) -> (Arc<Mutex<chrono::DateTime<chrono::Utc>>>, Clock) {
    let current = Arc::new(Mutex::new(parse_iso(initial).unwrap()));
    let handle = Arc::clone(&current);
    let clock: Clock = Arc::new(move || *handle.lock().unwrap());
    (current, clock)
}

#[tokio::test]
async fn dashboard_assets_are_public_and_protected_by_a_strict_csp() {
    let harness = Harness::new(HarnessOptions::default());

    let page = get(&harness.router, "/dashboard", &[]).await;
    assert_eq!(page.status, StatusCode::OK);
    assert!(page
        .headers
        .get(header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("text/html"));
    assert!(page
        .headers
        .get(header::CONTENT_SECURITY_POLICY)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("script-src 'self'"));
    assert!(page.raw_body.contains("LuoPulse Adornment Console"));

    let slash = get(&harness.router, "/dashboard/", &[]).await;
    assert_eq!(slash.status, StatusCode::OK);
    assert!(slash.raw_body.contains("LuoPulse Adornment Console"));

    let script = get(&harness.router, "/dashboard/app.js", &[]).await;
    assert_eq!(script.status, StatusCode::OK);
    assert!(script
        .headers
        .get(header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("text/javascript"));

    for icon in ["/dashboard/favicon-32.png", "/dashboard/favicon-192.png"] {
        let response = get(&harness.router, icon, &[]).await;
        assert_eq!(response.status, StatusCode::OK, "{icon}");
        assert_eq!(
            response.headers.get(header::CONTENT_TYPE).unwrap(),
            "image/png"
        );
    }

    let traversal = get(
        &harness.router,
        "/dashboard/%2e%2e/%2e%2e/src/index.ts",
        &[],
    )
    .await;
    assert_eq!(traversal.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn manager_sessions_work_without_the_api_key() {
    let harness = Harness::new(HarnessOptions {
        super_admin_emails: vec!["root@example.com".to_string()],
        ..HarnessOptions::default()
    });
    let root = register(&harness, "root", "root@example.com").await;
    let user = register(&harness, "user1", "user1@example.com").await;
    let root_token = root.body["token"].as_str().unwrap().to_string();
    let user_token = user.body["token"].as_str().unwrap().to_string();

    let manager = get(
        &harness.router,
        "/api/dashboard/overview",
        &[("authorization", &auth(&root_token))],
    )
    .await;
    assert_eq!(manager.status, StatusCode::OK, "{}", manager.raw_body);

    let ordinary = get(
        &harness.router,
        "/api/dashboard/overview",
        &[("authorization", &auth(&user_token))],
    )
    .await;
    assert_eq!(ordinary.status, StatusCode::UNAUTHORIZED);
    assert_eq!(ordinary.body["error"], "unauthorized");
}

#[tokio::test]
async fn admins_can_list_users_but_cannot_change_roles() {
    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["admin@example.com".to_string()],
        super_admin_emails: vec!["root@example.com".to_string()],
        ..HarnessOptions::default()
    });
    let root = register(&harness, "root", "root@example.com").await;
    let admin = register(&harness, "admin", "admin@example.com").await;
    let user = register(&harness, "user1", "user1@example.com").await;
    let admin_token = admin.body["token"].as_str().unwrap().to_string();
    let user_token = user.body["token"].as_str().unwrap().to_string();
    let user_id = user.body["user"]["id"].as_str().unwrap().to_string();

    let listed = get(
        &harness.router,
        "/api/admin/users?search=user&perPage=10",
        &[("authorization", &auth(&admin_token))],
    )
    .await;
    assert_eq!(listed.status, StatusCode::OK, "{}", listed.raw_body);
    assert_eq!(listed.body["total"], 1);
    assert_eq!(listed.body["users"][0]["username"], "user1");

    let forbidden = patch(
        &harness.router,
        &format!("/api/superadmin/users/{user_id}/role"),
        &[
            ("authorization", &auth(&admin_token)),
            ("x-api-key", API_KEY),
        ],
        json!({ "role": "reviewer" }),
    )
    .await;
    assert_eq!(forbidden.status, StatusCode::FORBIDDEN);

    let reviewer_list = get(
        &harness.router,
        "/api/admin/users",
        &[
            ("authorization", &auth(&user_token)),
            ("x-api-key", API_KEY),
        ],
    )
    .await;
    assert_eq!(reviewer_list.status, StatusCode::FORBIDDEN);
    assert_eq!(root.body["user"]["role"], "superadmin");
}

#[tokio::test]
async fn admins_can_ban_unban_edit_or_delete_user_accounts() {
    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["admin@example.com".to_string()],
        super_admin_emails: vec!["root@example.com".to_string()],
        ..HarnessOptions::default()
    });
    let root = register(&harness, "root", "root@example.com").await;
    let admin = register(&harness, "admin", "admin@example.com").await;
    let reviewer = register(&harness, "review", "review@example.com").await;
    harness.promote("review@example.com", "reviewer");
    let user_one = register(&harness, "user1", "user1@example.com").await;
    let user_two = register(&harness, "user2", "user2@example.com").await;
    let another_admin = register(&harness, "admin2", "admin2@example.com").await;
    harness.promote("admin2@example.com", "admin");

    let admin_token = admin.body["token"].as_str().unwrap().to_string();
    let admin_id = admin.body["user"]["id"].as_str().unwrap().to_string();
    let admin_bearer = auth(&admin_token);
    let root_id = root.body["user"]["id"].as_str().unwrap().to_string();
    let reviewer_id = reviewer.body["user"]["id"].as_str().unwrap().to_string();
    let user_one_id = user_one.body["user"]["id"].as_str().unwrap().to_string();
    let user_one_token = user_one.body["token"].as_str().unwrap().to_string();
    let user_two_id = user_two.body["user"]["id"].as_str().unwrap().to_string();
    let another_admin_id = another_admin.body["user"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let banned = patch(
        &harness.router,
        &format!("/api/admin/users/{user_one_id}/ban"),
        &[("authorization", admin_bearer.as_str())],
        json!({ "durationDays": 7 }),
    )
    .await;
    assert_eq!(banned.status, StatusCode::OK, "{}", banned.raw_body);
    assert_eq!(banned.body["user"]["status"], "disabled");
    assert!(banned.body["user"]["bannedUntil"].is_string());

    let blocked_login = post_json(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "user1@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(blocked_login.status, StatusCode::FORBIDDEN);
    assert_eq!(blocked_login.body["error"], "account_banned");

    let blocked_session = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", &auth(&user_one_token))],
    )
    .await;
    assert_eq!(blocked_session.status, StatusCode::UNAUTHORIZED);

    let invalid_duration = patch(
        &harness.router,
        &format!("/api/admin/users/{user_one_id}/ban"),
        &[("authorization", admin_bearer.as_str())],
        json!({ "durationDays": 0 }),
    )
    .await;
    assert_eq!(invalid_duration.status, StatusCode::BAD_REQUEST);
    assert_eq!(invalid_duration.body["error"], "invalid_duration");

    let unbanned = patch(
        &harness.router,
        &format!("/api/admin/users/{user_one_id}/unban"),
        &[("authorization", admin_bearer.as_str())],
        json!({}),
    )
    .await;
    assert_eq!(unbanned.status, StatusCode::OK, "{}", unbanned.raw_body);
    assert_eq!(unbanned.body["user"]["status"], "active");
    assert_eq!(
        unbanned.body["user"]["bannedUntil"],
        serde_json::Value::Null
    );

    let login_after_unban = post_json(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "user1@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(
        login_after_unban.status,
        StatusCode::OK,
        "{}",
        login_after_unban.raw_body
    );

    for protected in [
        reviewer_id.as_str(),
        another_admin_id.as_str(),
        root_id.as_str(),
        admin_id.as_str(),
    ] {
        let ban = patch(
            &harness.router,
            &format!("/api/admin/users/{protected}/ban"),
            &[("authorization", admin_bearer.as_str())],
            json!({ "durationDays": null }),
        )
        .await;
        assert_eq!(
            ban.status,
            StatusCode::FORBIDDEN,
            "{protected} should be protected"
        );

        let edit = patch(
            &harness.router,
            &format!("/api/admin/users/{protected}/profile"),
            &[("authorization", admin_bearer.as_str())],
            json!({ "username": "renamed-protected" }),
        )
        .await;
        assert_eq!(
            edit.status,
            StatusCode::FORBIDDEN,
            "{protected} should be protected from edits"
        );
    }

    let deleted = delete(
        &harness.router,
        &format!("/api/admin/users/{user_two_id}"),
        &[("authorization", admin_bearer.as_str())],
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.raw_body);

    let login_after_delete = post_json(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "user2@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(login_after_delete.status, StatusCode::UNAUTHORIZED);

    let delete_reviewer = delete(
        &harness.router,
        &format!("/api/admin/users/{reviewer_id}"),
        &[("authorization", admin_bearer.as_str())],
    )
    .await;
    assert_eq!(delete_reviewer.status, StatusCode::FORBIDDEN);

    let delete_self = delete(
        &harness.router,
        &format!("/api/admin/users/{admin_id}"),
        &[("authorization", admin_bearer.as_str())],
    )
    .await;
    assert_eq!(delete_self.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn temporary_bans_expire_automatically() {
    let (current, clock) = clock_at("2026-01-01T00:00:00.000Z");
    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["admin@example.com".to_string()],
        clock: Some(clock),
        ..HarnessOptions::default()
    });
    let admin = register(&harness, "admin", "admin@example.com").await;
    let user = register(&harness, "user1", "user1@example.com").await;
    let admin_token = admin.body["token"].as_str().unwrap().to_string();
    let user_id = user.body["user"]["id"].as_str().unwrap().to_string();

    let banned = patch(
        &harness.router,
        &format!("/api/admin/users/{user_id}/ban"),
        &[("authorization", &auth(&admin_token))],
        json!({ "durationDays": 1 }),
    )
    .await;
    assert_eq!(banned.status, StatusCode::OK, "{}", banned.raw_body);
    assert_eq!(
        banned.body["user"]["bannedUntil"],
        "2026-01-02T00:00:00.000Z"
    );

    *current.lock().unwrap() = parse_iso("2026-01-01T12:00:00.000Z").unwrap();
    let still_banned = post_json(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "user1@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(still_banned.status, StatusCode::FORBIDDEN);

    *current.lock().unwrap() = parse_iso("2026-01-02T00:00:01.000Z").unwrap();
    let login_after_expiry = post_json(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "user1@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(
        login_after_expiry.status,
        StatusCode::OK,
        "{}",
        login_after_expiry.raw_body
    );

    let listed = get(
        &harness.router,
        "/api/admin/users?search=user1",
        &[("authorization", &auth(&admin_token))],
    )
    .await;
    assert_eq!(listed.status, StatusCode::OK, "{}", listed.raw_body);
    assert_eq!(listed.body["users"][0]["status"], "active");
    assert_eq!(
        listed.body["users"][0]["bannedUntil"],
        serde_json::Value::Null
    );
}

#[tokio::test]
async fn admins_can_edit_user_profile_and_password() {
    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["admin@example.com".to_string()],
        super_admin_emails: vec!["root@example.com".to_string()],
        ..HarnessOptions::default()
    });
    let root = register(&harness, "root", "root@example.com").await;
    let admin = register(&harness, "admin", "admin@example.com").await;
    let user = register(&harness, "user1", "user1@example.com").await;
    let admin_token = admin.body["token"].as_str().unwrap().to_string();
    let admin_id = admin.body["user"]["id"].as_str().unwrap().to_string();
    let root_id = root.body["user"]["id"].as_str().unwrap().to_string();
    let user_id = user.body["user"]["id"].as_str().unwrap().to_string();
    let user_token = user.body["token"].as_str().unwrap().to_string();
    let bearer = auth(&admin_token);

    let blocked_email = patch(
        &harness.router,
        &format!("/api/admin/users/{user_id}/profile"),
        &[("authorization", bearer.as_str())],
        json!({ "email": "renamed@example.org" }),
    )
    .await;
    assert_eq!(blocked_email.status, StatusCode::BAD_REQUEST);
    assert_eq!(blocked_email.body["error"], "email_not_allowed");

    let updated = patch(
        &harness.router,
        &format!("/api/admin/users/{user_id}/profile"),
        &[("authorization", bearer.as_str())],
        json!({
            "username": "renamed",
            "email": "renamed@example.com",
            "password": "newpassword123",
        }),
    )
    .await;
    assert_eq!(updated.status, StatusCode::OK, "{}", updated.raw_body);
    assert_eq!(updated.body["user"]["username"], "renamed");
    assert_eq!(updated.body["user"]["email"], "renamed@example.com");

    let revoked = get(
        &harness.router,
        "/api/account/me",
        &[("authorization", &auth(&user_token))],
    )
    .await;
    assert_eq!(revoked.status, StatusCode::UNAUTHORIZED);

    let old_credentials = post_json(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "user1@example.com", "password": PASSWORD }),
    )
    .await;
    assert_eq!(old_credentials.status, StatusCode::UNAUTHORIZED);

    let new_credentials = post_json(
        &harness.router,
        "/api/account/login",
        &[],
        json!({ "email": "renamed@example.com", "password": "newpassword123" }),
    )
    .await;
    assert_eq!(
        new_credentials.status,
        StatusCode::OK,
        "{}",
        new_credentials.raw_body
    );

    let duplicate = patch(
        &harness.router,
        &format!("/api/admin/users/{user_id}/profile"),
        &[("authorization", bearer.as_str())],
        json!({ "username": "root" }),
    )
    .await;
    assert_eq!(duplicate.status, StatusCode::CONFLICT);

    let self_edit = patch(
        &harness.router,
        &format!("/api/admin/users/{admin_id}/profile"),
        &[("authorization", bearer.as_str())],
        json!({ "username": "adminx" }),
    )
    .await;
    assert_eq!(self_edit.status, StatusCode::FORBIDDEN);

    let superadmin_target = patch(
        &harness.router,
        &format!("/api/admin/users/{root_id}/profile"),
        &[("authorization", bearer.as_str())],
        json!({ "username": "rootx" }),
    )
    .await;
    assert_eq!(superadmin_target.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn superadmins_manage_non_superadmin_accounts_but_not_superadmins() {
    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["admin@example.com".to_string()],
        super_admin_emails: vec![
            "root@example.com".to_string(),
            "root2@example.com".to_string(),
        ],
        ..HarnessOptions::default()
    });
    let root = register(&harness, "root", "root@example.com").await;
    let root_two = register(&harness, "root2", "root2@example.com").await;
    let admin = register(&harness, "admin", "admin@example.com").await;
    let root_token = root.body["token"].as_str().unwrap().to_string();
    let root_id = root.body["user"]["id"].as_str().unwrap().to_string();
    let root_two_id = root_two.body["user"]["id"].as_str().unwrap().to_string();
    let admin_id = admin.body["user"]["id"].as_str().unwrap().to_string();
    let bearer = auth(&root_token);

    let banned = patch(
        &harness.router,
        &format!("/api/admin/users/{admin_id}/ban"),
        &[("authorization", bearer.as_str())],
        json!({ "durationDays": 30 }),
    )
    .await;
    assert_eq!(banned.status, StatusCode::OK, "{}", banned.raw_body);
    assert_eq!(banned.body["user"]["status"], "disabled");

    let unbanned = patch(
        &harness.router,
        &format!("/api/admin/users/{admin_id}/unban"),
        &[("authorization", bearer.as_str())],
        json!({}),
    )
    .await;
    assert_eq!(unbanned.status, StatusCode::OK, "{}", unbanned.raw_body);
    assert_eq!(unbanned.body["user"]["status"], "active");

    let deleted = delete(
        &harness.router,
        &format!("/api/admin/users/{admin_id}"),
        &[("authorization", bearer.as_str())],
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.raw_body);

    for protected in [root_id.as_str(), root_two_id.as_str()] {
        let response = patch(
            &harness.router,
            &format!("/api/admin/users/{protected}/ban"),
            &[("authorization", bearer.as_str())],
            json!({ "durationDays": 7 }),
        )
        .await;
        assert_eq!(response.status, StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn superadmins_can_grant_and_revoke_the_superadmin_role() {
    let harness = Harness::new(HarnessOptions {
        admin_emails: vec!["admin@example.com".to_string()],
        super_admin_emails: vec!["root@example.com".to_string()],
        ..HarnessOptions::default()
    });
    let root = register(&harness, "root", "root@example.com").await;
    let admin = register(&harness, "admin", "admin@example.com").await;
    let user = register(&harness, "user1", "user1@example.com").await;
    let root_token = root.body["token"].as_str().unwrap().to_string();
    let root_id = root.body["user"]["id"].as_str().unwrap().to_string();
    let admin_token = admin.body["token"].as_str().unwrap().to_string();
    let admin_id = admin.body["user"]["id"].as_str().unwrap().to_string();
    let user_id = user.body["user"]["id"].as_str().unwrap().to_string();

    let admin_promote = patch(
        &harness.router,
        &format!("/api/superadmin/users/{user_id}/role"),
        &[
            ("authorization", &auth(&admin_token)),
            ("x-api-key", API_KEY),
        ],
        json!({ "role": "superadmin" }),
    )
    .await;
    assert_eq!(admin_promote.status, StatusCode::FORBIDDEN);

    let promoted = patch(
        &harness.router,
        &format!("/api/superadmin/users/{admin_id}/role"),
        &[("authorization", &auth(&root_token))],
        json!({ "role": "superadmin" }),
    )
    .await;
    assert_eq!(promoted.status, StatusCode::OK, "{}", promoted.raw_body);
    assert_eq!(promoted.body["user"]["role"], "superadmin");

    let second_promote = patch(
        &harness.router,
        &format!("/api/superadmin/users/{user_id}/role"),
        &[("authorization", &auth(&admin_token))],
        json!({ "role": "superadmin" }),
    )
    .await;
    assert_eq!(
        second_promote.status,
        StatusCode::OK,
        "{}",
        second_promote.raw_body
    );
    assert_eq!(second_promote.body["user"]["role"], "superadmin");

    let demoted = patch(
        &harness.router,
        &format!("/api/superadmin/users/{admin_id}/role"),
        &[("authorization", &auth(&root_token))],
        json!({ "role": "admin" }),
    )
    .await;
    assert_eq!(demoted.status, StatusCode::OK, "{}", demoted.raw_body);
    assert_eq!(demoted.body["user"]["role"], "admin");

    let demoted_access = get(
        &harness.router,
        "/api/superadmin/users",
        &[
            ("authorization", &auth(&admin_token)),
            ("x-api-key", API_KEY),
        ],
    )
    .await;
    assert_eq!(demoted_access.status, StatusCode::FORBIDDEN);

    let self_demote = patch(
        &harness.router,
        &format!("/api/superadmin/users/{root_id}/role"),
        &[("authorization", &auth(&root_token))],
        json!({ "role": "user" }),
    )
    .await;
    assert_eq!(self_demote.status, StatusCode::FORBIDDEN);
}
