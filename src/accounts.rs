use std::collections::HashSet;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{DateTime, Duration, Utc};
use rand::rngs::OsRng;
use rand::RngCore;
use rusqlite::{params_from_iter, types::Value as SqlValue, OptionalExtension};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::db::{DbError, DbPool};
use crate::password::{hash_password, verify_password};
use crate::roles::{is_assignable_role, AccountRole};
use crate::time::{iso_at, Clock};
use crate::validation::{
    canonicalize_username, email_domain, is_valid_email, is_valid_password, is_valid_username,
    normalize_email, normalize_username, utf16_len, ALLOWED_EMAIL_DOMAINS,
};

pub const CONFIG_MAX_BYTES: usize = 1024 * 1024;
/// The account config route accepts a 2 MiB request body before validating the
/// 1 MiB config payload itself.
pub const CONFIG_BODY_LIMIT: usize = 2 * 1024 * 1024;

const TOKEN_BYTES: usize = 32;
const MAX_BAN_DAYS: i64 = 36_500;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountStatus {
    Active,
    Disabled,
}

impl AccountStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            AccountStatus::Active => "active",
            AccountStatus::Disabled => "disabled",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountUser {
    pub id: String,
    pub username: String,
    pub email: String,
    pub role: AccountRole,
    pub status: AccountStatus,
    pub banned_until: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResult {
    pub token: String,
    pub expires_at: String,
    pub user: AccountUser,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigDocument {
    pub version: i64,
    pub config: Value,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ListUsersParams {
    pub search: Option<String>,
    pub role: Option<AccountRole>,
    pub page: i64,
    pub per_page: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListUsersResult {
    pub users: Vec<AccountUser>,
    pub total: i64,
    pub page: i64,
    pub per_page: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub details: Option<Map<String, Value>>,
}

impl AccountError {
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

impl std::fmt::Display for AccountError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AccountError {}

impl From<DbError> for AccountError {
    fn from(error: DbError) -> Self {
        tracing::error!(error = %error, "account database error");
        AccountError::internal()
    }
}

impl From<rusqlite::Error> for AccountError {
    fn from(error: rusqlite::Error) -> Self {
        tracing::error!(error = %error, "account database error");
        AccountError::internal()
    }
}

impl From<r2d2::Error> for AccountError {
    fn from(error: r2d2::Error) -> Self {
        tracing::error!(error = %error, "account database pool error");
        AccountError::internal()
    }
}

pub struct AccountServiceOptions {
    pub pool: DbPool,
    pub admin_emails: HashSet<String>,
    pub super_admin_emails: HashSet<String>,
    pub token_ttl_days: u64,
    pub allowed_email_domains: Option<Vec<String>>,
    pub clock: Option<Clock>,
}

pub struct AccountService {
    pool: DbPool,
    admin_emails: HashSet<String>,
    super_admin_emails: HashSet<String>,
    token_ttl_ms: i64,
    allowed_email_domains: HashSet<String>,
    clock: Clock,
}

struct UserRow {
    id: String,
    username: String,
    email: String,
    role: String,
    status: String,
    banned_until: Option<String>,
    created_at: String,
    updated_at: String,
}

impl UserRow {
    fn into_account_user(self) -> AccountUser {
        AccountUser {
            role: AccountRole::parse(&self.role).unwrap_or(AccountRole::User),
            status: if self.status == "disabled" {
                AccountStatus::Disabled
            } else {
                AccountStatus::Active
            },
            id: self.id,
            username: self.username,
            email: self.email,
            banned_until: self.banned_until,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

const USER_COLUMNS: &str =
    "id, username, email, role, status, banned_until, created_at, updated_at";

fn user_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<UserRow> {
    Ok(UserRow {
        id: row.get(0)?,
        username: row.get(1)?,
        email: row.get(2)?,
        role: row.get(3)?,
        status: row.get(4)?,
        banned_until: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

impl AccountService {
    pub fn new(options: AccountServiceOptions) -> Self {
        let allowed = options
            .allowed_email_domains
            .unwrap_or_else(|| {
                ALLOWED_EMAIL_DOMAINS
                    .iter()
                    .map(|domain| (*domain).to_string())
                    .collect()
            })
            .into_iter()
            .collect();
        Self {
            pool: options.pool,
            admin_emails: options.admin_emails,
            super_admin_emails: options.super_admin_emails,
            token_ttl_ms: i64::try_from(options.token_ttl_days)
                .unwrap_or(i64::MAX / 86_400_000)
                .saturating_mul(86_400_000),
            allowed_email_domains: allowed,
            clock: options.clock.unwrap_or_else(crate::time::system_clock),
        }
    }

    fn now(&self) -> DateTime<Utc> {
        (self.clock)()
    }

    fn timestamp(&self) -> String {
        iso_at(self.now())
    }

    pub fn register(&self, body: &Value) -> Result<SessionResult, AccountError> {
        let input = require_object(body)?;
        let username = canonicalize_username(&require_string(input, "username")?);
        if !is_valid_username(&username) {
            return Err(AccountError::new(
                400,
                "invalid_username",
                "username must be 2-32 characters of Chinese, letters, digits or underscore",
            ));
        }
        let email = require_string(input, "email")?.trim().to_string();
        if !is_valid_email(&email) {
            return Err(AccountError::new(
                400,
                "invalid_email",
                "email is not a valid address",
            ));
        }
        let password = require_string(input, "password")?;
        if !is_valid_password(&password) {
            return Err(AccountError::new(
                400,
                "invalid_password",
                "password must be 8-256 characters",
            ));
        }

        let username_lower = normalize_username(&username);
        let email_lower = normalize_email(&email);
        if self
            .find_user_id("username_lower", &username_lower)?
            .is_some()
        {
            return Err(AccountError::new(
                409,
                "account_exists",
                "username is already taken",
            ));
        }
        if self.find_user_id("email_lower", &email_lower)?.is_some() {
            return Err(AccountError::new(
                409,
                "account_exists",
                "email is already registered",
            ));
        }

        let password_hash = hash_password(&password).map_err(|error| {
            tracing::error!(error = %error, "failed to hash password");
            AccountError::internal()
        })?;
        let id = Uuid::new_v4().to_string();
        let timestamp = self.timestamp();
        let role = if self.super_admin_emails.contains(&email_lower) {
            AccountRole::Superadmin
        } else if self.admin_emails.contains(&email_lower) {
            AccountRole::Admin
        } else {
            AccountRole::User
        };

        let connection = self.pool.get()?;
        let inserted = connection.execute(
            "INSERT INTO users
               (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8, ?8)",
            rusqlite::params![
                id,
                username,
                username_lower,
                email,
                email_lower,
                password_hash,
                role.as_str(),
                timestamp
            ],
        );
        if let Err(error) = inserted {
            if is_unique_violation(&error) {
                return Err(AccountError::new(
                    409,
                    "account_exists",
                    "username or email is already registered",
                ));
            }
            return Err(error.into());
        }
        drop(connection);

        self.issue_session(self.get_user_by_id(&id)?)
    }

    pub fn login(&self, body: &Value) -> Result<SessionResult, AccountError> {
        let input = require_object(body)?;
        let email = require_string(input, "email")?.trim().to_string();
        let password = require_string(input, "password")?;
        if utf16_len(&password) > 256 {
            return Err(invalid_credentials());
        }

        self.expire_bans()?;
        let email_lower = normalize_email(&email);

        let row: Option<String> = {
            let connection = self.pool.get()?;
            connection
                .query_row(
                    "SELECT password_hash FROM users WHERE email_lower = ?1 LIMIT 1",
                    rusqlite::params![email_lower],
                    |row| row.get(0),
                )
                .optional()?
        };

        let Some(password_hash) = row else {
            // Keep the response time comparable to a real password check.
            let _ = hash_password(&password);
            return Err(invalid_credentials());
        };

        if !verify_password(&password, &password_hash) {
            return Err(invalid_credentials());
        }

        let user = {
            let connection = self.pool.get()?;
            let row = connection
                .query_row(
                    &format!("SELECT {USER_COLUMNS} FROM users WHERE email_lower = ?1 LIMIT 1"),
                    rusqlite::params![email_lower],
                    user_from_row,
                )
                .optional()?;
            let Some(row) = row else {
                return Err(invalid_credentials());
            };
            row.into_account_user()
        };

        if user.status != AccountStatus::Active {
            let mut details = Map::new();
            details.insert(
                "bannedUntil".to_string(),
                user.banned_until
                    .clone()
                    .map(Value::String)
                    .unwrap_or(Value::Null),
            );
            let message = match &user.banned_until {
                Some(banned_until) => format!("account is banned until {banned_until}"),
                None => "account is permanently banned".to_string(),
            };
            return Err(AccountError::new(403, "account_banned", message).with_details(details));
        }

        self.issue_session(user)
    }

    pub fn logout(&self, token: &str) -> Result<(), AccountError> {
        let connection = self.pool.get()?;
        connection.execute(
            "DELETE FROM sessions WHERE token_hash = ?1",
            rusqlite::params![hash_token(token)],
        )?;
        Ok(())
    }

    pub fn authenticate(&self, token: &str) -> Result<Option<AccountUser>, AccountError> {
        let length = utf16_len(token);
        if !(16..=512).contains(&length) {
            return Ok(None);
        }

        let token_hash = hash_token(token);
        let connection = self.pool.get()?;
        let row = connection
            .query_row(
                &format!(
                    "SELECT u.id, u.username, u.email, u.role, u.status, u.banned_until,
                            u.created_at, u.updated_at, s.expires_at
                       FROM sessions s
                       JOIN users u ON u.id = s.user_id
                      WHERE s.token_hash = ?1"
                ),
                rusqlite::params![&token_hash],
                |row| {
                    let user = user_from_row(row)?.into_account_user();
                    let expires_at: String = row.get(8)?;
                    Ok((user, expires_at))
                },
            )
            .optional()?;

        let Some((user, expires_at)) = row else {
            return Ok(None);
        };

        let now = self.now();
        let timestamp = iso_at(now);
        if user.status != AccountStatus::Active || expires_at <= timestamp {
            connection.execute(
                "DELETE FROM sessions WHERE token_hash = ?1",
                rusqlite::params![&token_hash],
            )?;
            return Ok(None);
        }

        let next_expiry = iso_at(now + Duration::milliseconds(self.token_ttl_ms));
        connection.execute(
            "UPDATE sessions SET expires_at = ?1, last_used_at = ?2 WHERE token_hash = ?3",
            rusqlite::params![next_expiry, timestamp, &token_hash],
        )?;

        Ok(Some(user))
    }

    pub fn get_config(&self, user_id: &str) -> Result<ConfigDocument, AccountError> {
        let connection = self.pool.get()?;
        let row = connection
            .query_row(
                "SELECT version, data, updated_at FROM configs WHERE user_id = ?1",
                rusqlite::params![user_id],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?;

        let Some((version, data, updated_at)) = row else {
            return Ok(ConfigDocument {
                version: 0,
                config: Value::Null,
                updated_at: None,
            });
        };

        let config = serde_json::from_str(&data).map_err(|error| {
            tracing::error!(error = %error, "stored config is not valid JSON");
            AccountError::internal()
        })?;
        Ok(ConfigDocument {
            version,
            config,
            updated_at: Some(updated_at),
        })
    }

    pub fn save_config(&self, user_id: &str, body: &Value) -> Result<ConfigDocument, AccountError> {
        let input = require_object(body)?;
        let version = match input.get("version") {
            Some(Value::Number(number)) => match number.as_f64() {
                Some(value)
                    if value.is_finite()
                        && value.fract() == 0.0
                        && (0.0..=MAX_SAFE_INTEGER).contains(&value) =>
                {
                    value as i64
                }
                _ => {
                    return Err(AccountError::new(
                        400,
                        "invalid_version",
                        "version must be a non-negative integer",
                    ))
                }
            },
            _ => {
                return Err(AccountError::new(
                    400,
                    "invalid_version",
                    "version must be a non-negative integer",
                ))
            }
        };
        let config = input
            .get("config")
            .ok_or_else(|| AccountError::new(400, "invalid_config", "config is required"))?;

        let serialized = serde_json::to_string(config).map_err(|_| {
            AccountError::new(400, "invalid_config", "config must be JSON-serializable")
        })?;
        if serialized.len() > CONFIG_MAX_BYTES {
            return Err(AccountError::new(
                413,
                "config_too_large",
                format!("config must not exceed {CONFIG_MAX_BYTES} bytes"),
            ));
        }

        let connection = self.pool.get()?;
        let current: Option<i64> = connection
            .query_row(
                "SELECT version FROM configs WHERE user_id = ?1",
                rusqlite::params![user_id],
                |row| row.get(0),
            )
            .optional()?;
        let current_version = current.unwrap_or(0);
        if version != current_version {
            let mut details = Map::new();
            details.insert("version".to_string(), Value::from(current_version));
            return Err(AccountError::new(
                409,
                "version_conflict",
                format!("version conflict: current version is {current_version}"),
            )
            .with_details(details));
        }

        let next_version = current_version + 1;
        let timestamp = self.timestamp();
        if current.is_some() {
            connection.execute(
                "UPDATE configs SET version = ?1, data = ?2, updated_at = ?3 WHERE user_id = ?4",
                rusqlite::params![next_version, serialized, timestamp, user_id],
            )?;
        } else {
            connection.execute(
                "INSERT INTO configs (user_id, version, data, updated_at) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![user_id, next_version, serialized, timestamp],
            )?;
        }

        Ok(ConfigDocument {
            version: next_version,
            config: config.clone(),
            updated_at: Some(timestamp),
        })
    }

    pub fn update_profile(&self, user_id: &str, body: &Value) -> Result<AccountUser, AccountError> {
        let input = require_object(body)?;
        let has_username = input.contains_key("username");
        let has_email = input.contains_key("email");
        if !has_username && !has_email {
            return Err(AccountError::new(
                400,
                "invalid_input",
                "username or email is required",
            ));
        }

        let mut assignments: Vec<String> = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();

        if has_username {
            let username = canonicalize_username(&require_string(input, "username")?);
            if !is_valid_username(&username) {
                return Err(AccountError::new(
                    400,
                    "invalid_username",
                    "username must be 2-32 characters of Chinese, letters, digits or underscore",
                ));
            }
            let username_lower = normalize_username(&username);
            if let Some(existing) = self.find_user_id("username_lower", &username_lower)? {
                if existing != user_id {
                    return Err(AccountError::new(
                        409,
                        "account_exists",
                        "username is already taken",
                    ));
                }
            }
            assignments.push("username = ?".to_string());
            assignments.push("username_lower = ?".to_string());
            values.push(SqlValue::Text(username));
            values.push(SqlValue::Text(username_lower));
        }

        if has_email {
            let email = require_string(input, "email")?.trim().to_string();
            if !is_valid_email(&email) {
                return Err(AccountError::new(
                    400,
                    "invalid_email",
                    "email is not a valid address",
                ));
            }
            if !self.is_allowed_email_domain(&email) {
                return Err(AccountError::new(
                    400,
                    "email_not_allowed",
                    "仅支持主流邮箱提供商的地址",
                ));
            }
            let email_lower = normalize_email(&email);
            if let Some(existing) = self.find_user_id("email_lower", &email_lower)? {
                if existing != user_id {
                    return Err(AccountError::new(
                        409,
                        "account_exists",
                        "email is already registered",
                    ));
                }
            }
            assignments.push("email = ?".to_string());
            assignments.push("email_lower = ?".to_string());
            values.push(SqlValue::Text(email));
            values.push(SqlValue::Text(email_lower));
        }

        assignments.push("updated_at = ?".to_string());
        values.push(SqlValue::Text(self.timestamp()));
        values.push(SqlValue::Text(user_id.to_string()));

        let connection = self.pool.get()?;
        let statement = format!("UPDATE users SET {} WHERE id = ?", assignments.join(", "));
        if let Err(error) = connection.execute(&statement, params_from_iter(values)) {
            if is_unique_violation(&error) {
                return Err(AccountError::new(
                    409,
                    "account_exists",
                    "username or email is already registered",
                ));
            }
            return Err(error.into());
        }
        drop(connection);

        self.get_user_by_id(user_id)
    }

    pub fn email_exists(&self, email: &str) -> bool {
        self.find_user_id("email_lower", &normalize_email(email))
            .map(|found| found.is_some())
            .unwrap_or(false)
    }

    pub fn reset_password(&self, email: &str, new_password: &Value) -> Result<(), AccountError> {
        let password = match new_password {
            Value::String(value) if is_valid_password(value) => value.clone(),
            _ => {
                return Err(AccountError::new(
                    400,
                    "invalid_password",
                    "new password must be 8-256 characters",
                ))
            }
        };

        let Some(user_id) = self.find_user_id("email_lower", &normalize_email(email))? else {
            return Ok(());
        };

        let password_hash = self.hash_password(&password)?;
        let connection = self.pool.get()?;
        connection.execute(
            "UPDATE users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![password_hash, self.timestamp(), user_id],
        )?;
        connection.execute(
            "DELETE FROM sessions WHERE user_id = ?1",
            rusqlite::params![user_id],
        )?;
        Ok(())
    }

    pub fn change_password(
        &self,
        user_id: &str,
        current_token: &str,
        body: &Value,
    ) -> Result<(), AccountError> {
        let input = require_object(body)?;
        let current_password = require_string(input, "currentPassword")?;
        let new_password = require_string(input, "newPassword")?;
        if utf16_len(&current_password) > 256 {
            return Err(AccountError::new(
                400,
                "invalid_current_password",
                "current password is incorrect",
            ));
        }
        if !is_valid_password(&new_password) {
            return Err(AccountError::new(
                400,
                "invalid_password",
                "new password must be 8-256 characters",
            ));
        }

        let stored: Option<String> = {
            let connection = self.pool.get()?;
            connection
                .query_row(
                    "SELECT password_hash FROM users WHERE id = ?1",
                    rusqlite::params![user_id],
                    |row| row.get(0),
                )
                .optional()?
        };
        let Some(stored) = stored else {
            return Err(AccountError::new(404, "user_not_found", "user not found"));
        };

        if !verify_password(&current_password, &stored) {
            return Err(AccountError::new(
                400,
                "invalid_current_password",
                "current password is incorrect",
            ));
        }

        let password_hash = self.hash_password(&new_password)?;
        let connection = self.pool.get()?;
        connection.execute(
            "UPDATE users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![password_hash, self.timestamp(), user_id],
        )?;
        connection.execute(
            "DELETE FROM sessions WHERE user_id = ?1 AND token_hash != ?2",
            rusqlite::params![user_id, hash_token(current_token)],
        )?;
        Ok(())
    }

    pub fn count_users(&self) -> Result<i64, AccountError> {
        let connection = self.pool.get()?;
        let count = connection.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))?;
        Ok(count)
    }

    pub fn list_users(&self, params: &ListUsersParams) -> Result<ListUsersResult, AccountError> {
        self.expire_bans()?;
        let page = require_page_number(params.page, "page", MAX_SAFE_INTEGER as i64)?;
        let per_page = require_page_number(params.per_page, "perPage", 200)?;
        let search = params
            .search
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if let Some(search) = search {
            if utf16_len(search) > 128 {
                return Err(AccountError::new(
                    400,
                    "invalid_input",
                    "search must not exceed 128 characters",
                ));
            }
        }

        let mut conditions: Vec<String> = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();
        if let Some(search) = search {
            let pattern = format!("%{}%", escape_like(&search.to_lowercase()));
            conditions.push(
                "(username_lower LIKE ? ESCAPE '\\' OR email_lower LIKE ? ESCAPE '\\')".to_string(),
            );
            values.push(SqlValue::Text(pattern.clone()));
            values.push(SqlValue::Text(pattern));
        }
        if let Some(role) = params.role {
            conditions.push("role = ?".to_string());
            values.push(SqlValue::Text(role.as_str().to_string()));
        }
        let where_clause = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };

        let connection = self.pool.get()?;
        let total: i64 = connection.query_row(
            &format!("SELECT COUNT(*) FROM users {where_clause}"),
            params_from_iter(values.clone()),
            |row| row.get(0),
        )?;

        let mut statement = connection.prepare(&format!(
            "SELECT {USER_COLUMNS} FROM users {where_clause}
              ORDER BY username_lower
              LIMIT ? OFFSET ?"
        ))?;
        let mut query_values = values;
        query_values.push(SqlValue::Integer(per_page));
        query_values.push(SqlValue::Integer((page - 1) * per_page));
        let users = statement
            .query_map(params_from_iter(query_values), user_from_row)?
            .map(|row| row.map(UserRow::into_account_user))
            .collect::<Result<Vec<_>, _>>()?;

        Ok(ListUsersResult {
            users,
            total,
            page,
            per_page,
        })
    }

    pub fn ban_user(
        &self,
        actor: &AccountUser,
        target_id: &str,
        body: &Value,
    ) -> Result<AccountUser, AccountError> {
        let input = require_object(body)?;
        let duration_days = match input.get("durationDays") {
            Some(Value::Null) => None,
            Some(Value::Number(number)) => {
                let value = number.as_f64().unwrap_or(f64::NAN);
                if !value.is_finite()
                    || value.fract() != 0.0
                    || !(1.0..=MAX_BAN_DAYS as f64).contains(&value)
                {
                    return Err(invalid_duration());
                }
                Some(value as i64)
            }
            _ => return Err(invalid_duration()),
        };

        let target = self.find_manageable_target(actor, target_id)?;
        let banned_until = duration_days.map(|days| iso_at(self.now() + Duration::days(days)));

        let connection = self.pool.get()?;
        connection.execute(
            "UPDATE users SET status = 'disabled', banned_until = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![banned_until, self.timestamp(), target.0],
        )?;
        connection.execute(
            "DELETE FROM sessions WHERE user_id = ?1",
            rusqlite::params![target.0],
        )?;
        drop(connection);

        self.get_user_by_id(&target.0)
    }

    pub fn unban_user(
        &self,
        actor: &AccountUser,
        target_id: &str,
    ) -> Result<AccountUser, AccountError> {
        let target = self.find_manageable_target(actor, target_id)?;
        let connection = self.pool.get()?;
        connection.execute(
            "UPDATE users SET status = 'active', banned_until = NULL, updated_at = ?1 WHERE id = ?2",
            rusqlite::params![self.timestamp(), target.0],
        )?;
        drop(connection);

        self.get_user_by_id(&target.0)
    }

    pub fn update_user(
        &self,
        actor: &AccountUser,
        target_id: &str,
        body: &Value,
    ) -> Result<AccountUser, AccountError> {
        let input = require_object(body)?;
        let has_username = input.contains_key("username");
        let has_email = input.contains_key("email");
        let has_password = input.contains_key("password");
        if !has_username && !has_email && !has_password {
            return Err(AccountError::new(
                400,
                "invalid_input",
                "username, email or password is required",
            ));
        }

        let target = self.find_manageable_target(actor, target_id)?;
        let mut assignments: Vec<String> = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();
        let mut password_changed = false;

        if has_username {
            let username = canonicalize_username(&require_string(input, "username")?);
            if !is_valid_username(&username) {
                return Err(AccountError::new(
                    400,
                    "invalid_username",
                    "username must be 2-32 characters of Chinese, letters, digits or underscore",
                ));
            }
            let username_lower = normalize_username(&username);
            if let Some(existing) = self.find_user_id("username_lower", &username_lower)? {
                if existing != target.0 {
                    return Err(AccountError::new(
                        409,
                        "account_exists",
                        "username is already taken",
                    ));
                }
            }
            assignments.push("username = ?".to_string());
            assignments.push("username_lower = ?".to_string());
            values.push(SqlValue::Text(username));
            values.push(SqlValue::Text(username_lower));
        }

        if has_email {
            let email = require_string(input, "email")?.trim().to_string();
            if !is_valid_email(&email) {
                return Err(AccountError::new(
                    400,
                    "invalid_email",
                    "email is not a valid address",
                ));
            }
            if !self.is_allowed_email_domain(&email) {
                return Err(AccountError::new(
                    400,
                    "email_not_allowed",
                    "仅支持主流邮箱提供商的地址",
                ));
            }
            let email_lower = normalize_email(&email);
            if let Some(existing) = self.find_user_id("email_lower", &email_lower)? {
                if existing != target.0 {
                    return Err(AccountError::new(
                        409,
                        "account_exists",
                        "email is already registered",
                    ));
                }
            }
            assignments.push("email = ?".to_string());
            assignments.push("email_lower = ?".to_string());
            values.push(SqlValue::Text(email));
            values.push(SqlValue::Text(email_lower));
        }

        if has_password {
            let password = require_string(input, "password")?;
            if !is_valid_password(&password) {
                return Err(AccountError::new(
                    400,
                    "invalid_password",
                    "password must be 8-256 characters",
                ));
            }
            assignments.push("password_hash = ?".to_string());
            values.push(SqlValue::Text(self.hash_password(&password)?));
            password_changed = true;
        }

        assignments.push("updated_at = ?".to_string());
        values.push(SqlValue::Text(self.timestamp()));
        values.push(SqlValue::Text(target.0.clone()));

        let connection = self.pool.get()?;
        if let Err(error) = connection.execute(
            &format!("UPDATE users SET {} WHERE id = ?", assignments.join(", ")),
            params_from_iter(values),
        ) {
            if is_unique_violation(&error) {
                return Err(AccountError::new(
                    409,
                    "account_exists",
                    "username or email is already registered",
                ));
            }
            return Err(error.into());
        }
        if password_changed {
            connection.execute(
                "DELETE FROM sessions WHERE user_id = ?1",
                rusqlite::params![target.0],
            )?;
        }
        drop(connection);

        self.get_user_by_id(&target.0)
    }

    pub fn delete_user(&self, actor: &AccountUser, target_id: &str) -> Result<(), AccountError> {
        let target = self.find_manageable_target(actor, target_id)?;
        let connection = self.pool.get()?;
        connection.execute(
            "DELETE FROM users WHERE id = ?1",
            rusqlite::params![target.0],
        )?;
        Ok(())
    }

    pub fn set_role(
        &self,
        target_id: &str,
        body: &Value,
        actor_id: Option<&str>,
    ) -> Result<AccountUser, AccountError> {
        let input = require_object(body)?;
        let role = match input.get("role") {
            Some(Value::String(role)) if is_assignable_role(role) => role.clone(),
            _ => {
                return Err(AccountError::new(
                    400,
                    "invalid_role",
                    "role must be user, reviewer, admin or superadmin",
                ))
            }
        };

        let connection = self.pool.get()?;
        let target: Option<(String, String)> = connection
            .query_row(
                "SELECT id, role FROM users WHERE id = ?1",
                rusqlite::params![target_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((id, _)) = target else {
            return Err(AccountError::new(404, "user_not_found", "user not found"));
        };
        if actor_id == Some(id.as_str()) {
            return Err(AccountError::new(
                403,
                "forbidden",
                "you cannot change your own role",
            ));
        }

        connection.execute(
            "UPDATE users SET role = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![role, self.timestamp(), id],
        )?;
        drop(connection);

        self.get_user_by_id(&id)
    }

    fn find_manageable_target(
        &self,
        actor: &AccountUser,
        target_id: &str,
    ) -> Result<(String, String), AccountError> {
        let connection = self.pool.get()?;
        let target: Option<(String, String)> = connection
            .query_row(
                "SELECT id, role FROM users WHERE id = ?1",
                rusqlite::params![target_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some(target) = target else {
            return Err(AccountError::new(404, "user_not_found", "user not found"));
        };

        if !actor.role.has_role_at_least(AccountRole::Admin) {
            return Err(AccountError::new(
                403,
                "forbidden",
                "administrator role or higher required",
            ));
        }
        if target.0 == actor.id {
            return Err(AccountError::new(
                403,
                "forbidden",
                "you cannot modify your own account",
            ));
        }
        let target_role = AccountRole::parse(&target.1).unwrap_or(AccountRole::User);
        if target_role == AccountRole::Superadmin {
            return Err(AccountError::new(
                403,
                "forbidden",
                "superadministrator accounts cannot be modified",
            ));
        }
        if actor.role == AccountRole::Admin && target_role != AccountRole::User {
            return Err(AccountError::new(
                403,
                "forbidden",
                "administrators can only manage user accounts",
            ));
        }

        Ok(target)
    }

    fn is_allowed_email_domain(&self, email: &str) -> bool {
        self.allowed_email_domains.contains(&email_domain(email))
    }

    fn hash_password(&self, password: &str) -> Result<String, AccountError> {
        hash_password(password).map_err(|error| {
            tracing::error!(error = %error, "failed to hash password");
            AccountError::internal()
        })
    }

    fn expire_bans(&self) -> Result<(), AccountError> {
        let timestamp = self.timestamp();
        let connection = self.pool.get()?;
        connection.execute(
            "UPDATE users SET status = 'active', banned_until = NULL, updated_at = ?1
              WHERE status = 'disabled' AND banned_until IS NOT NULL AND banned_until <= ?1",
            rusqlite::params![timestamp],
        )?;
        Ok(())
    }

    fn find_user_id(&self, column: &str, value: &str) -> Result<Option<String>, AccountError> {
        let column = match column {
            "username_lower" => "username_lower",
            "email_lower" => "email_lower",
            _ => return Err(AccountError::internal()),
        };
        let connection = self.pool.get()?;
        let found: Option<String> = connection
            .query_row(
                &format!("SELECT id FROM users WHERE {column} = ?1"),
                rusqlite::params![value],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found)
    }

    fn get_user_by_id(&self, id: &str) -> Result<AccountUser, AccountError> {
        let connection = self.pool.get()?;
        let row = connection
            .query_row(
                &format!("SELECT {USER_COLUMNS} FROM users WHERE id = ?1"),
                rusqlite::params![id],
                user_from_row,
            )
            .optional()?;
        match row {
            Some(row) => Ok(row.into_account_user()),
            None => Err(AccountError::internal()),
        }
    }

    fn issue_session(&self, user: AccountUser) -> Result<SessionResult, AccountError> {
        let now = self.now();
        let timestamp = iso_at(now);
        let expires_at = iso_at(now + Duration::milliseconds(self.token_ttl_ms));

        let mut token_bytes = [0u8; TOKEN_BYTES];
        OsRng.fill_bytes(&mut token_bytes);
        let token = URL_SAFE_NO_PAD.encode(token_bytes);

        let connection = self.pool.get()?;
        connection.execute(
            "DELETE FROM sessions WHERE expires_at <= ?1",
            rusqlite::params![timestamp],
        )?;
        connection.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at)
             VALUES (?1, ?2, ?3, ?4, ?3)",
            rusqlite::params![hash_token(&token), user.id, timestamp, expires_at],
        )?;

        Ok(SessionResult {
            token,
            expires_at,
            user,
        })
    }
}

fn invalid_credentials() -> AccountError {
    AccountError::new(401, "invalid_credentials", "invalid email or password")
}

fn invalid_duration() -> AccountError {
    AccountError::new(
        400,
        "invalid_duration",
        format!("durationDays must be null or an integer between 1 and {MAX_BAN_DAYS}"),
    )
}

fn require_page_number(value: i64, field: &str, max: i64) -> Result<i64, AccountError> {
    if value < 1 || value > max {
        return Err(AccountError::new(
            400,
            "invalid_input",
            format!("{field} must be an integer between 1 and {max}"),
        ));
    }
    Ok(value)
}

fn escape_like(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

fn hash_token(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

fn is_unique_violation(error: &rusqlite::Error) -> bool {
    matches!(error, rusqlite::Error::SqliteFailure(_, Some(message))
        if message.contains("UNIQUE constraint failed"))
}

fn require_object(value: &Value) -> Result<&Map<String, Value>, AccountError> {
    value.as_object().ok_or_else(|| {
        AccountError::new(400, "invalid_input", "request body must be a JSON object")
    })
}

fn require_string(input: &Map<String, Value>, field: &str) -> Result<String, AccountError> {
    match input.get(field) {
        Some(Value::String(value)) if !value.trim().is_empty() => Ok(value.clone()),
        _ => Err(AccountError::new(
            400,
            "invalid_input",
            format!("{field} is required"),
        )),
    }
}
