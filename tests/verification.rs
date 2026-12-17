mod common;

use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use serde_json::json;

use lpservice::db::open_database;
use lpservice::time::{parse_iso, Clock};
use lpservice::verification::{
    VerificationError, VerificationService, VerificationServiceOptions, MAX_ATTEMPTS,
    RESEND_INTERVAL_SECONDS,
};

use common::{allowed_domains, FakeMail};

struct Harness {
    verification: Arc<VerificationService>,
    mail: Arc<FakeMail>,
    clock: Arc<Mutex<DateTime<Utc>>>,
}

impl Harness {
    fn new(existing: Vec<&str>) -> Self {
        let pool = open_database(std::path::Path::new(":memory:")).unwrap();
        let mail = Arc::new(FakeMail::default());
        let clock = Arc::new(Mutex::new(parse_iso("2026-01-01T00:00:00.000Z").unwrap()));
        let clock_for_service: Clock = {
            let clock = Arc::clone(&clock);
            Arc::new(move || *clock.lock().unwrap())
        };
        let registered: Vec<String> = existing
            .into_iter()
            .map(|email| email.to_lowercase())
            .collect();
        let verification = Arc::new(VerificationService::new(VerificationServiceOptions {
            pool,
            mail: Some(mail.clone()),
            email_exists: Arc::new(move |email: &str| registered.contains(&email.to_string())),
            allowed_domains: Some(allowed_domains()),
            clock: Some(clock_for_service),
        }));
        Self {
            verification,
            mail,
            clock,
        }
    }

    fn advance(&self, milliseconds: i64) {
        let mut clock = self.clock.lock().unwrap();
        *clock = *clock + chrono::Duration::milliseconds(milliseconds);
    }
}

fn code_error(result: Result<String, VerificationError>) -> VerificationError {
    result.expect_err("expected verification error")
}

#[tokio::test]
async fn registration_codes_reject_providers_outside_the_whitelist() {
    let harness = Harness::new(Vec::new());
    let error = harness
        .verification
        .request_registration_code(&json!({ "email": "alice@example.org" }))
        .await
        .unwrap_err();
    assert_eq!(error.code, "email_not_allowed");
    assert!(harness.mail.sent().is_empty());
}

#[tokio::test]
async fn a_code_is_delivered_once_verified_and_throttled() {
    let harness = Harness::new(Vec::new());

    let result = harness
        .verification
        .request_registration_code(&json!({ "email": "Alice@QQ.com" }))
        .await
        .unwrap();
    assert!(result.ok);
    assert_eq!(result.retry_after_seconds, RESEND_INTERVAL_SECONDS);

    let code = harness.mail.last_code("alice@qq.com");
    assert_eq!(code.len(), 6);
    assert!(code.bytes().all(|byte| byte.is_ascii_digit()));
    assert_eq!(
        harness
            .verification
            .assert_code(
                lpservice::verification::VerificationPurpose::Register,
                "ALICE@qq.com",
                Some(&json!(code))
            )
            .unwrap(),
        "alice@qq.com"
    );

    let throttled = harness
        .verification
        .request_registration_code(&json!({ "email": "alice@qq.com" }))
        .await
        .unwrap_err();
    assert_eq!(throttled.code, "code_throttled");
    assert!(throttled.message.contains(
        &throttled.details.as_ref().unwrap()["retryAfterSeconds"]
            .as_u64()
            .unwrap()
            .to_string()
    ));
}

#[tokio::test]
async fn codes_expire_and_wrong_attempts_are_limited() {
    let harness = Harness::new(Vec::new());
    harness
        .verification
        .request_registration_code(&json!({ "email": "bob@163.com" }))
        .await
        .unwrap();
    let code = harness.mail.last_code("bob@163.com");
    let wrong = if code == "000000" { "000001" } else { "000000" };

    for attempt in 1..MAX_ATTEMPTS {
        let error = code_error(harness.verification.assert_code(
            lpservice::verification::VerificationPurpose::Register,
            "bob@163.com",
            Some(&json!(wrong)),
        ));
        assert_eq!(error.code, "invalid_code", "attempt {attempt}");
    }

    let exhausted = code_error(harness.verification.assert_code(
        lpservice::verification::VerificationPurpose::Register,
        "bob@163.com",
        Some(&json!(wrong)),
    ));
    assert_eq!(exhausted.code, "too_many_attempts");

    let gone = code_error(harness.verification.assert_code(
        lpservice::verification::VerificationPurpose::Register,
        "bob@163.com",
        Some(&json!(code)),
    ));
    assert_eq!(gone.code, "code_not_found");

    harness
        .verification
        .request_registration_code(&json!({ "email": "carol@163.com" }))
        .await
        .unwrap();
    let carol_code = harness.mail.last_code("carol@163.com");
    harness.advance(11 * 60 * 1000);
    let expired = code_error(harness.verification.assert_code(
        lpservice::verification::VerificationPurpose::Register,
        "carol@163.com",
        Some(&json!(carol_code)),
    ));
    assert_eq!(expired.code, "code_expired");
}

#[tokio::test]
async fn password_reset_codes_stay_silent_for_unknown_addresses() {
    let harness = Harness::new(vec!["known@qq.com"]);

    let unknown = harness
        .verification
        .request_password_reset_code(&json!({ "email": "missing@qq.com" }))
        .await
        .unwrap();
    assert!(unknown.ok);
    assert!(harness.mail.sent().is_empty());

    harness
        .verification
        .request_password_reset_code(&json!({ "email": "known@qq.com" }))
        .await
        .unwrap();
    let sent = harness.mail.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0].purpose,
        lpservice::verification::VerificationPurpose::Reset
    );
    assert_eq!(sent[0].site_name, "LuoPulse Adornment Console");
    assert_eq!(sent[0].minutes, 10);
}

#[tokio::test]
async fn malformed_codes_are_rejected_before_lookup() {
    let harness = Harness::new(Vec::new());
    for invalid in [json!("12345"), json!("abcdef"), json!(123456), json!("")] {
        let error = code_error(harness.verification.assert_code(
            lpservice::verification::VerificationPurpose::Register,
            "alice@qq.com",
            Some(&invalid),
        ));
        assert_eq!(error.code, "invalid_code");
    }
}

#[tokio::test]
async fn missing_smtp_configuration_returns_503() {
    let pool = open_database(std::path::Path::new(":memory:")).unwrap();
    let verification = Arc::new(VerificationService::new(VerificationServiceOptions {
        pool,
        mail: None,
        email_exists: Arc::new(|_| false),
        allowed_domains: Some(allowed_domains()),
        clock: None,
    }));

    let error = verification
        .request_registration_code(&json!({ "email": "alice@qq.com" }))
        .await
        .unwrap_err();
    assert_eq!(error.status, 503);
    assert_eq!(error.code, "mail_not_configured");
}
