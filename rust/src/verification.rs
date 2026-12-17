use std::sync::Arc;

use rand::Rng;
use rusqlite::OptionalExtension;
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::blocking;
use crate::db::{DbError, DbPool};
use crate::email::{MailSender, VerificationMail};
use crate::time::{iso_at, parse_iso, Clock};
use crate::validation::{email_domain, is_valid_email, normalize_email, ALLOWED_EMAIL_DOMAINS};

pub const CODE_LENGTH: u32 = 6;
pub const CODE_TTL_MINUTES: u32 = 10;
pub const RESEND_INTERVAL_SECONDS: u64 = 60;
pub const MAX_ATTEMPTS: i64 = 5;
pub const VERIFICATION_SITE_NAME: &str = "LuoPulse Adornment Console";

const RESEND_INTERVAL_MS: i64 = RESEND_INTERVAL_SECONDS as i64 * 1000;
const CODE_TTL_MS: i64 = CODE_TTL_MINUTES as i64 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerificationPurpose {
    Register,
    Reset,
    EmailChange,
}

impl VerificationPurpose {
    pub fn as_str(self) -> &'static str {
        match self {
            VerificationPurpose::Register => "register",
            VerificationPurpose::Reset => "reset",
            VerificationPurpose::EmailChange => "email-change",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeRequestResult {
    pub ok: bool,
    pub retry_after_seconds: u64,
    pub expires_in_seconds: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerificationError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub details: Option<Map<String, Value>>,
}

impl VerificationError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    fn with_details(mut self, details: Map<String, Value>) -> Self {
        self.details = Some(details);
        self
    }

    fn internal() -> Self {
        Self::new(500, "internal_error", "internal server error")
    }
}

impl std::fmt::Display for VerificationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for VerificationError {}

impl From<DbError> for VerificationError {
    fn from(error: DbError) -> Self {
        tracing::error!(error = %error, "verification database error");
        VerificationError::internal()
    }
}

impl From<rusqlite::Error> for VerificationError {
    fn from(error: rusqlite::Error) -> Self {
        tracing::error!(error = %error, "verification database error");
        VerificationError::internal()
    }
}

impl From<r2d2::Error> for VerificationError {
    fn from(error: r2d2::Error) -> Self {
        tracing::error!(error = %error, "verification database pool error");
        VerificationError::internal()
    }
}

pub struct VerificationServiceOptions {
    pub pool: DbPool,
    pub mail: Option<Arc<dyn MailSender>>,
    pub email_exists: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    pub allowed_domains: Option<Vec<String>>,
    pub clock: Option<Clock>,
}

pub struct VerificationService {
    pool: DbPool,
    mail: Option<Arc<dyn MailSender>>,
    email_exists: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    allowed_domains: Vec<String>,
    clock: Clock,
}

struct CodeRow {
    code_hash: String,
    attempts: i64,
    expires_at: String,
}

impl VerificationService {
    pub fn new(options: VerificationServiceOptions) -> Self {
        Self {
            pool: options.pool,
            mail: options.mail,
            email_exists: options.email_exists,
            allowed_domains: options.allowed_domains.unwrap_or_else(|| {
                ALLOWED_EMAIL_DOMAINS
                    .iter()
                    .map(|d| (*d).to_string())
                    .collect()
            }),
            clock: options.clock.unwrap_or_else(crate::time::system_clock),
        }
    }

    pub fn configured(&self) -> bool {
        self.mail
            .as_ref()
            .map(|mail| mail.configured())
            .unwrap_or(false)
    }

    pub async fn request_registration_code(
        self: &Arc<Self>,
        body: &Value,
    ) -> Result<CodeRequestResult, VerificationError> {
        self.ensure_configured()?;
        let this = Arc::clone(self);
        let body = body.clone();
        let email = blocking::run(move || {
            let email = normalize_email(&require_email(&body)?);
            if !this.is_allowed_email_domain(&email) {
                return Err(VerificationError::new(
                    400,
                    "email_not_allowed",
                    "仅支持主流邮箱提供商的地址注册",
                ));
            }
            if (this.email_exists)(&email) {
                return Err(VerificationError::new(
                    409,
                    "account_exists",
                    "该邮箱已注册",
                ));
            }
            Ok(email)
        })
        .await?;

        self.issue_code(VerificationPurpose::Register, email).await
    }

    pub async fn request_email_change_code(
        self: &Arc<Self>,
        body: &Value,
    ) -> Result<CodeRequestResult, VerificationError> {
        self.ensure_configured()?;
        let this = Arc::clone(self);
        let body = body.clone();
        let email = blocking::run(move || {
            let email = normalize_email(&require_email(&body)?);
            if !this.is_allowed_email_domain(&email) {
                return Err(VerificationError::new(
                    400,
                    "email_not_allowed",
                    "仅支持主流邮箱提供商的地址",
                ));
            }
            if (this.email_exists)(&email) {
                return Err(VerificationError::new(
                    409,
                    "account_exists",
                    "该邮箱已被使用",
                ));
            }
            Ok(email)
        })
        .await?;

        self.issue_code(VerificationPurpose::EmailChange, email)
            .await
    }

    pub async fn request_password_reset_code(
        self: &Arc<Self>,
        body: &Value,
    ) -> Result<CodeRequestResult, VerificationError> {
        self.ensure_configured()?;
        let this = Arc::clone(self);
        let body = body.clone();
        let email = blocking::run(move || {
            let email = normalize_email(&require_email(&body)?);
            let exists = (this.email_exists)(&email);
            Ok::<_, VerificationError>((email, exists))
        })
        .await?;

        let (email, exists) = email;
        if !exists {
            // Do not reveal whether an address is registered.
            return Ok(CodeRequestResult {
                ok: true,
                retry_after_seconds: RESEND_INTERVAL_SECONDS,
                expires_in_seconds: u64::from(CODE_TTL_MINUTES) * 60,
            });
        }

        self.issue_code(VerificationPurpose::Reset, email).await
    }

    pub fn assert_code(
        &self,
        purpose: VerificationPurpose,
        email: &str,
        code: Option<&Value>,
    ) -> Result<String, VerificationError> {
        let code = match code {
            Some(Value::String(value)) => value.trim().to_string(),
            _ => {
                return Err(VerificationError::new(
                    400,
                    "invalid_code",
                    "验证码格式不正确",
                ))
            }
        };
        if !is_six_digit_code(&code) {
            return Err(VerificationError::new(
                400,
                "invalid_code",
                "验证码格式不正确",
            ));
        }

        let email_lower = normalize_email(email);
        let now = (self.clock)();
        let row: Option<CodeRow> = {
            let connection = self.pool.get()?;
            connection
                .query_row(
                    "SELECT code_hash, attempts, expires_at
                       FROM verification_codes
                      WHERE email_lower = ?1 AND purpose = ?2",
                    rusqlite::params![&email_lower, purpose.as_str()],
                    |row| {
                        Ok(CodeRow {
                            code_hash: row.get(0)?,
                            attempts: row.get(1)?,
                            expires_at: row.get(2)?,
                        })
                    },
                )
                .optional()?
        };

        let Some(row) = row else {
            return Err(VerificationError::new(
                400,
                "code_not_found",
                "验证码不存在或已过期",
            ));
        };
        if row.expires_at <= iso_at(now) {
            self.clear(purpose, &email_lower)?;
            return Err(VerificationError::new(
                400,
                "code_expired",
                "验证码已过期，请重新获取",
            ));
        }
        if row.attempts >= MAX_ATTEMPTS {
            self.clear(purpose, &email_lower)?;
            return Err(too_many_attempts());
        }

        if !hashes_equal(&hash_code(&email_lower, purpose, &code), &row.code_hash) {
            let attempts = row.attempts + 1;
            if attempts >= MAX_ATTEMPTS {
                self.clear(purpose, &email_lower)?;
                return Err(too_many_attempts());
            }
            {
                let connection = self.pool.get()?;
                connection.execute(
                    "UPDATE verification_codes SET attempts = ?1
                      WHERE email_lower = ?2 AND purpose = ?3",
                    rusqlite::params![attempts, &email_lower, purpose.as_str()],
                )?;
            }
            let mut details = Map::new();
            details.insert(
                "remainingAttempts".to_string(),
                Value::from(MAX_ATTEMPTS - attempts),
            );
            return Err(
                VerificationError::new(400, "invalid_code", "验证码不正确").with_details(details)
            );
        }

        Ok(email_lower)
    }

    pub fn clear(
        &self,
        purpose: VerificationPurpose,
        email: &str,
    ) -> Result<(), VerificationError> {
        let connection = self.pool.get()?;
        connection.execute(
            "DELETE FROM verification_codes WHERE email_lower = ?1 AND purpose = ?2",
            rusqlite::params![normalize_email(email), purpose.as_str()],
        )?;
        Ok(())
    }

    async fn issue_code(
        self: &Arc<Self>,
        purpose: VerificationPurpose,
        email_lower: String,
    ) -> Result<CodeRequestResult, VerificationError> {
        let this = Arc::clone(self);
        let prepare_email = email_lower.clone();
        let (code, result) =
            blocking::run(move || this.prepare_code(purpose, &prepare_email)).await?;

        let Some(mail) = self.mail.clone() else {
            return Err(mail_not_configured());
        };
        let message = VerificationMail {
            to: email_lower.clone(),
            code,
            purpose,
            minutes: CODE_TTL_MINUTES,
            site_name: VERIFICATION_SITE_NAME.to_string(),
        };
        if let Err(error) = mail.send_verification_code(&message).await {
            tracing::error!(error = %error, "failed to send verification code");
            let this = Arc::clone(self);
            let email = email_lower.clone();
            let cleared = blocking::run(move || this.clear(purpose, &email)).await;
            if let Err(error) = cleared {
                tracing::error!(error = %error, "failed to clear verification code");
            }
            return Err(VerificationError::new(
                502,
                "mail_send_failed",
                "验证码发送失败，请稍后重试",
            ));
        }

        Ok(result)
    }

    fn prepare_code(
        &self,
        purpose: VerificationPurpose,
        email_lower: &str,
    ) -> Result<(String, CodeRequestResult), VerificationError> {
        let now = (self.clock)();
        let timestamp = iso_at(now);
        self.purge_expired(&timestamp)?;

        let existing: Option<String> = {
            let connection = self.pool.get()?;
            connection
                .query_row(
                    "SELECT sent_at FROM verification_codes
                      WHERE email_lower = ?1 AND purpose = ?2",
                    rusqlite::params![email_lower, purpose.as_str()],
                    |row| row.get(0),
                )
                .optional()?
        };

        if let Some(sent_at) = existing {
            if let Some(sent_at) = parse_iso(&sent_at) {
                let elapsed = now.signed_duration_since(sent_at).num_milliseconds();
                if elapsed < RESEND_INTERVAL_MS {
                    let retry_after_seconds =
                        (((RESEND_INTERVAL_MS - elapsed) as f64) / 1000.0).ceil() as u64;
                    let retry_after_seconds = retry_after_seconds.max(1);
                    let mut details = Map::new();
                    details.insert(
                        "retryAfterSeconds".to_string(),
                        Value::from(retry_after_seconds),
                    );
                    return Err(VerificationError::new(
                        429,
                        "code_throttled",
                        format!("请 {retry_after_seconds} 秒后再获取验证码"),
                    )
                    .with_details(details));
                }
            }
        }

        let code = generate_code();
        let expires_at = iso_at(now + chrono::Duration::milliseconds(CODE_TTL_MS));

        {
            let connection = self.pool.get()?;
            connection.execute(
                "INSERT INTO verification_codes
                   (email_lower, purpose, code_hash, attempts, sent_at, expires_at)
                 VALUES (?1, ?2, ?3, 0, ?4, ?5)
                 ON CONFLICT(email_lower, purpose)
                 DO UPDATE SET code_hash = excluded.code_hash, attempts = 0,
                               sent_at = excluded.sent_at, expires_at = excluded.expires_at",
                rusqlite::params![
                    email_lower,
                    purpose.as_str(),
                    hash_code(email_lower, purpose, &code),
                    timestamp,
                    expires_at
                ],
            )?;
        }

        Ok((
            code,
            CodeRequestResult {
                ok: true,
                retry_after_seconds: RESEND_INTERVAL_SECONDS,
                expires_in_seconds: u64::from(CODE_TTL_MINUTES) * 60,
            },
        ))
    }

    fn purge_expired(&self, timestamp: &str) -> Result<(), VerificationError> {
        let connection = self.pool.get()?;
        connection.execute(
            "DELETE FROM verification_codes WHERE expires_at <= ?1",
            rusqlite::params![timestamp],
        )?;
        Ok(())
    }

    fn ensure_configured(&self) -> Result<(), VerificationError> {
        if !self.configured() {
            return Err(mail_not_configured());
        }
        Ok(())
    }

    fn is_allowed_email_domain(&self, email: &str) -> bool {
        let domain = email_domain(email);
        self.allowed_domains
            .iter()
            .any(|allowed| *allowed == domain)
    }
}

fn mail_not_configured() -> VerificationError {
    VerificationError::new(503, "mail_not_configured", "邮件服务未配置")
}

fn too_many_attempts() -> VerificationError {
    VerificationError::new(429, "too_many_attempts", "尝试次数过多，请重新获取验证码")
}

fn is_six_digit_code(code: &str) -> bool {
    code.len() == CODE_LENGTH as usize && code.bytes().all(|byte| byte.is_ascii_digit())
}

fn generate_code() -> String {
    let value: u32 = rand::thread_rng().gen_range(0..10u32.pow(CODE_LENGTH));
    format!("{value:0width$}", width = CODE_LENGTH as usize)
}

fn hash_code(email_lower: &str, purpose: VerificationPurpose, code: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{email_lower}:{}:{code}", purpose.as_str()).as_bytes());
    hex::encode(hasher.finalize())
}

fn hashes_equal(actual: &str, expected: &str) -> bool {
    let (Ok(left), Ok(right)) = (hex::decode(actual), hex::decode(expected)) else {
        return false;
    };
    if left.len() != right.len() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in left.iter().zip(right.iter()) {
        difference |= left ^ right;
    }
    difference == 0
}

fn require_email(body: &Value) -> Result<String, VerificationError> {
    let Value::Object(input) = body else {
        return Err(VerificationError::new(
            400,
            "invalid_input",
            "请求内容必须是 JSON 对象",
        ));
    };
    let email = match input.get("email") {
        Some(Value::String(value)) if !value.trim().is_empty() => value.trim(),
        _ => {
            return Err(VerificationError::new(
                400,
                "invalid_input",
                "email 不能为空",
            ))
        }
    };
    if !is_valid_email(email) {
        return Err(VerificationError::new(
            400,
            "invalid_email",
            "邮箱地址格式不正确",
        ));
    }
    Ok(email.to_string())
}
