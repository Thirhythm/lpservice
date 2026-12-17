use rusqlite::{params_from_iter, types::Value as SqlValue, OptionalExtension};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::db::{DbError, DbPool};
use crate::roles::AccountRole;
use crate::time::{iso_at, Clock};
use crate::validation::{js_trim, utf16_len};

pub const MAIL_RETENTION_DAYS: i64 = 30;
pub const MAIL_CLEANUP_INTERVAL_SECONDS: u64 = 60 * 60;
pub const MAIL_BODY_LIMIT: usize = 256 * 1024;

const TITLE_MAX_LENGTH: usize = 120;
const SENDER_MAX_LENGTH: usize = 64;
const CONTENT_MAX_BYTES: usize = 64 * 1024;
const RECIPIENTS_MAX: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MailAudience {
    All,
    Users,
}

impl MailAudience {
    fn as_str(self) -> &'static str {
        match self {
            MailAudience::All => "all",
            MailAudience::Users => "users",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailRecipient {
    pub id: String,
    pub username: String,
    pub email: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminMailView {
    #[serde(flatten)]
    pub mail: MailView,
    pub audience: MailAudience,
    pub recipients: Vec<MailRecipient>,
    pub created_by: Option<String>,
}

#[derive(Debug, Clone)]
pub struct MailActor {
    pub id: String,
    pub role: AccountRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailView {
    pub id: String,
    pub title: String,
    pub content: String,
    pub sender: String,
    pub pinned: bool,
    pub created_at: String,
    pub updated_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientMailView {
    #[serde(flatten)]
    pub mail: MailView,
    pub read: bool,
    pub read_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MailError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub details: Option<Map<String, Value>>,
}

impl MailError {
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

impl std::fmt::Display for MailError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for MailError {}

impl From<DbError> for MailError {
    fn from(error: DbError) -> Self {
        tracing::error!(error = %error, "mail database error");
        MailError::internal()
    }
}

impl From<rusqlite::Error> for MailError {
    fn from(error: rusqlite::Error) -> Self {
        tracing::error!(error = %error, "mail database error");
        MailError::internal()
    }
}

impl From<r2d2::Error> for MailError {
    fn from(error: r2d2::Error) -> Self {
        tracing::error!(error = %error, "mail database pool error");
        MailError::internal()
    }
}

struct MailStateRow {
    read_at: Option<String>,
    deleted_at: Option<String>,
}

pub struct MailServiceOptions {
    pub pool: DbPool,
    pub clock: Option<Clock>,
}

pub struct MailService {
    pool: DbPool,
    clock: Clock,
}

impl MailService {
    pub fn new(options: MailServiceOptions) -> Self {
        Self {
            pool: options.pool,
            clock: options.clock.unwrap_or_else(crate::time::system_clock),
        }
    }

    pub fn list_for_user(&self, user_id: &str) -> Result<Vec<ClientMailView>, MailError> {
        let timestamp = self.timestamp();
        self.purge_expired_at(&timestamp)?;

        let connection = self.pool.get()?;
        let mut statement = connection.prepare(
            "SELECT m.id, m.title, m.content, m.sender, m.pinned,
                    m.created_at, m.updated_at, m.expires_at, s.read_at
               FROM mails m
               LEFT JOIN mail_states s ON s.mail_id = m.id AND s.user_id = ?1
              WHERE m.expires_at > ?2
                AND (m.audience = 'all' OR EXISTS (
                      SELECT 1 FROM mail_recipients r
                       WHERE r.mail_id = m.id AND r.user_id = ?1
                    ))
                AND (s.deleted_at IS NULL)
              ORDER BY m.pinned DESC, m.created_at DESC, m.id",
        )?;

        let rows = statement
            .query_map(rusqlite::params![user_id, timestamp], |row| {
                let mail = MailView {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    content: row.get(2)?,
                    sender: row.get(3)?,
                    pinned: row.get::<_, i64>(4)? == 1,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                    expires_at: row.get(7)?,
                };
                let read_at: Option<String> = row.get(8)?;
                Ok(ClientMailView {
                    read: read_at.is_some(),
                    read_at,
                    mail,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    pub fn mark_read(&self, user_id: &str, mail_id: &str) -> Result<String, MailError> {
        let timestamp = self.timestamp();
        self.purge_expired_at(&timestamp)?;

        let state = self.find_visible_state(user_id, mail_id, &timestamp)?;
        let state = match state {
            Some(state) if state.deleted_at.is_none() => state,
            _ => return Err(mail_not_found()),
        };
        if let Some(read_at) = state.read_at {
            return Ok(read_at);
        }

        let connection = self.pool.get()?;
        connection.execute(
            "INSERT INTO mail_states (mail_id, user_id, read_at, deleted_at)
             VALUES (?1, ?2, ?3, NULL)
             ON CONFLICT(mail_id, user_id)
             DO UPDATE SET read_at = COALESCE(mail_states.read_at, excluded.read_at)",
            rusqlite::params![mail_id, user_id, timestamp],
        )?;
        Ok(timestamp)
    }

    pub fn delete_for_user(&self, user_id: &str, mail_id: &str) -> Result<(), MailError> {
        let timestamp = self.timestamp();
        self.purge_expired_at(&timestamp)?;

        let state = self.find_visible_state(user_id, mail_id, &timestamp)?;
        let Some(state) = state else {
            return Err(mail_not_found());
        };
        if state.deleted_at.is_some() {
            return Ok(());
        }

        let connection = self.pool.get()?;
        connection.execute(
            "INSERT INTO mail_states (mail_id, user_id, read_at, deleted_at)
             VALUES (?1, ?2, NULL, ?3)
             ON CONFLICT(mail_id, user_id)
             DO UPDATE SET deleted_at = excluded.deleted_at",
            rusqlite::params![mail_id, user_id, timestamp],
        )?;
        Ok(())
    }

    pub fn purge_expired(&self) -> Result<usize, MailError> {
        let timestamp = self.timestamp();
        self.purge_expired_at(&timestamp)
    }

    pub fn create(&self, body: &Value, creator_id: &str) -> Result<AdminMailView, MailError> {
        let input = require_object(body)?;
        let title = require_text(input.get("title"), "title", TITLE_MAX_LENGTH)?;
        let sender = require_text(input.get("sender"), "sender", SENDER_MAX_LENGTH)?;
        let content = require_content(input.get("content"))?;
        let pinned = optional_boolean(input.get("pinned"), "pinned", false)?;
        let ttl_days = parse_ttl_days(input.get("ttlDays"))?;
        let audience = parse_audience(input.get("audience"))?;
        let recipients = match audience {
            MailAudience::Users => self.resolve_recipients(input.get("recipients"))?,
            MailAudience::All => Vec::new(),
        };

        let now = self.timestamp();
        self.purge_expired_at(&now)?;

        let id = uuid::Uuid::new_v4().to_string();
        let expires_at = iso_at((self.clock)() + chrono::Duration::days(ttl_days));

        let connection = self.pool.get()?;
        connection.execute_batch("BEGIN IMMEDIATE")?;
        let insert = (|| -> rusqlite::Result<()> {
            connection.execute(
                "INSERT INTO mails
                   (id, title, content, sender, pinned, audience, created_by, created_at, updated_at, expires_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9)",
                rusqlite::params![
                    id,
                    title,
                    content,
                    sender,
                    if pinned { 1 } else { 0 },
                    audience.as_str(),
                    creator_id,
                    now,
                    expires_at
                ],
            )?;
            for recipient in &recipients {
                connection.execute(
                    "INSERT INTO mail_recipients (mail_id, user_id) VALUES (?1, ?2)",
                    rusqlite::params![id, recipient.id],
                )?;
            }
            Ok(())
        })();
        match insert {
            Ok(()) => connection.execute_batch("COMMIT")?,
            Err(error) => {
                let _ = connection.execute_batch("ROLLBACK");
                return Err(error.into());
            }
        }
        drop(connection);

        self.get_admin_mail(&id)
    }

    pub fn list_admin(&self, actor: &MailActor) -> Result<Vec<AdminMailView>, MailError> {
        self.purge_expired()?;

        let (where_clause, parameters): (&str, Vec<String>) =
            if actor.role == AccountRole::Superadmin {
                ("", Vec::new())
            } else {
                ("WHERE created_by = ?1", vec![actor.id.clone()])
            };
        let rows = {
            let connection = self.pool.get()?;
            let mut statement = connection.prepare(&format!(
                "SELECT id, title, content, sender, pinned, audience, created_by,
                        created_at, updated_at, expires_at
                   FROM mails
                   {where_clause}
                  ORDER BY pinned DESC, created_at DESC, id"
            ))?;
            let mut rows = Vec::new();
            for row in statement.query_map(params_from_iter(parameters), admin_mail_from_row)? {
                rows.push(row?);
            }
            rows
        };

        let mut mails = Vec::with_capacity(rows.len());
        for row in rows {
            mails.push(self.to_admin_mail(row)?);
        }
        Ok(mails)
    }

    pub fn update(
        &self,
        mail_id: &str,
        body: &Value,
        actor: &MailActor,
    ) -> Result<AdminMailView, MailError> {
        let input = require_object(body)?;
        let mut assignments: Vec<String> = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();

        if let Some(value) = input.get("title") {
            assignments.push("title = ?".to_string());
            values.push(SqlValue::Text(require_text(
                Some(value),
                "title",
                TITLE_MAX_LENGTH,
            )?));
        }
        if let Some(value) = input.get("content") {
            assignments.push("content = ?".to_string());
            values.push(SqlValue::Text(require_content(Some(value))?));
        }
        if let Some(value) = input.get("sender") {
            assignments.push("sender = ?".to_string());
            values.push(SqlValue::Text(require_text(
                Some(value),
                "sender",
                SENDER_MAX_LENGTH,
            )?));
        }
        if let Some(value) = input.get("pinned") {
            assignments.push("pinned = ?".to_string());
            values.push(SqlValue::Integer(
                if optional_boolean(Some(value), "pinned", false)? {
                    1
                } else {
                    0
                },
            ));
        }
        if assignments.is_empty() {
            return Err(MailError::new(
                400,
                "invalid_input",
                "at least one of title, content, sender or pinned is required",
            ));
        }

        self.purge_expired()?;
        let owner = self.get_mail_owner(mail_id)?;
        ensure_can_manage(owner.as_deref(), actor)?;

        assignments.push("updated_at = ?".to_string());
        values.push(SqlValue::Text(self.timestamp()));
        values.push(SqlValue::Text(mail_id.to_string()));

        let connection = self.pool.get()?;
        connection.execute(
            &format!("UPDATE mails SET {} WHERE id = ?", assignments.join(", ")),
            params_from_iter(values),
        )?;
        drop(connection);

        self.get_admin_mail(mail_id)
    }

    pub fn delete(&self, mail_id: &str, actor: &MailActor) -> Result<(), MailError> {
        self.purge_expired()?;
        let owner = self.get_mail_owner(mail_id)?;
        ensure_can_manage(owner.as_deref(), actor)?;

        let connection = self.pool.get()?;
        connection.execute(
            "DELETE FROM mails WHERE id = ?1",
            rusqlite::params![mail_id],
        )?;
        Ok(())
    }

    fn get_mail_owner(&self, mail_id: &str) -> Result<Option<String>, MailError> {
        let connection = self.pool.get()?;
        let owner = connection
            .query_row(
                "SELECT created_by FROM mails WHERE id = ?1",
                rusqlite::params![mail_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?;
        owner.ok_or_else(mail_not_found)
    }

    fn get_admin_mail(&self, mail_id: &str) -> Result<AdminMailView, MailError> {
        let row = {
            let connection = self.pool.get()?;
            connection
                .query_row(
                    "SELECT id, title, content, sender, pinned, audience, created_by,
                            created_at, updated_at, expires_at
                       FROM mails
                      WHERE id = ?1",
                    rusqlite::params![mail_id],
                    admin_mail_from_row,
                )
                .optional()?
        };
        match row {
            Some(row) => self.to_admin_mail(row),
            None => Err(mail_not_found()),
        }
    }

    fn to_admin_mail(&self, row: AdminMailRow) -> Result<AdminMailView, MailError> {
        let audience = parse_audience_str(&row.audience).ok_or_else(MailError::internal)?;
        let recipients = match audience {
            MailAudience::Users => self.get_recipients(&row.id)?,
            MailAudience::All => Vec::new(),
        };
        let created_by = row.created_by.clone();
        Ok(AdminMailView {
            mail: row.into_mail_view(),
            audience,
            recipients,
            created_by,
        })
    }

    fn get_recipients(&self, mail_id: &str) -> Result<Vec<MailRecipient>, MailError> {
        let connection = self.pool.get()?;
        let mut statement = connection.prepare(
            "SELECT u.id, u.username, u.email
               FROM mail_recipients r
               JOIN users u ON u.id = r.user_id
              WHERE r.mail_id = ?1
              ORDER BY u.username_lower",
        )?;
        let recipients = statement
            .query_map(rusqlite::params![mail_id], |row| {
                Ok(MailRecipient {
                    id: row.get(0)?,
                    username: row.get(1)?,
                    email: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(recipients)
    }

    fn resolve_recipients(&self, value: Option<&Value>) -> Result<Vec<MailRecipient>, MailError> {
        let Some(Value::Array(items)) = value else {
            return Err(MailError::new(
                400,
                "invalid_input",
                "recipients is required when audience is users",
            ));
        };
        if items.is_empty() {
            return Err(MailError::new(
                400,
                "invalid_input",
                "recipients is required when audience is users",
            ));
        }
        if items.len() > RECIPIENTS_MAX {
            return Err(MailError::new(
                400,
                "invalid_input",
                format!("recipients must not contain more than {RECIPIENTS_MAX} entries"),
            ));
        }

        let connection = self.pool.get()?;
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut recipients = Vec::new();
        for entry in items {
            let identifier = match entry {
                Value::String(value) if !value.trim().is_empty() => value.trim().to_string(),
                _ => {
                    return Err(MailError::new(
                        400,
                        "invalid_input",
                        "recipients must be non-empty strings",
                    ))
                }
            };
            let key = identifier.to_lowercase();
            let row = connection
                .query_row(
                    "SELECT id, username, email FROM users
                      WHERE username_lower = ?1 OR email_lower = ?1 LIMIT 1",
                    rusqlite::params![key],
                    |row| {
                        Ok(MailRecipient {
                            id: row.get(0)?,
                            username: row.get(1)?,
                            email: row.get(2)?,
                        })
                    },
                )
                .optional()?;
            let Some(recipient) = row else {
                let mut details = Map::new();
                details.insert("recipient".to_string(), Value::String(identifier.clone()));
                return Err(MailError::new(
                    400,
                    "unknown_recipient",
                    format!("recipient not found: {identifier}"),
                )
                .with_details(details));
            };
            if seen.insert(recipient.id.clone()) {
                recipients.push(recipient);
            }
        }
        Ok(recipients)
    }

    fn purge_expired_at(&self, timestamp: &str) -> Result<usize, MailError> {
        let connection = self.pool.get()?;
        let removed = connection.execute(
            "DELETE FROM mails WHERE expires_at <= ?1",
            rusqlite::params![timestamp],
        )?;
        Ok(removed)
    }

    fn find_visible_state(
        &self,
        user_id: &str,
        mail_id: &str,
        timestamp: &str,
    ) -> Result<Option<MailStateRow>, MailError> {
        let connection = self.pool.get()?;
        let state = connection
            .query_row(
                "SELECT s.read_at, s.deleted_at
                   FROM mails m
                   LEFT JOIN mail_states s ON s.mail_id = m.id AND s.user_id = ?1
                  WHERE m.id = ?2
                    AND m.expires_at > ?3
                    AND (m.audience = 'all' OR EXISTS (
                          SELECT 1 FROM mail_recipients r
                           WHERE r.mail_id = m.id AND r.user_id = ?1
                        ))",
                rusqlite::params![user_id, mail_id, timestamp],
                |row| {
                    Ok(MailStateRow {
                        read_at: row.get(0)?,
                        deleted_at: row.get(1)?,
                    })
                },
            )
            .optional()?;
        Ok(state)
    }

    fn timestamp(&self) -> String {
        iso_at((self.clock)())
    }
}

fn mail_not_found() -> MailError {
    MailError::new(404, "mail_not_found", "mail not found")
}

struct AdminMailRow {
    id: String,
    title: String,
    content: String,
    sender: String,
    pinned: i64,
    audience: String,
    created_by: Option<String>,
    created_at: String,
    updated_at: String,
    expires_at: String,
}

impl AdminMailRow {
    fn into_mail_view(self) -> MailView {
        MailView {
            id: self.id,
            title: self.title,
            content: self.content,
            sender: self.sender,
            pinned: self.pinned == 1,
            created_at: self.created_at,
            updated_at: self.updated_at,
            expires_at: self.expires_at,
        }
    }
}

fn admin_mail_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AdminMailRow> {
    Ok(AdminMailRow {
        id: row.get(0)?,
        title: row.get(1)?,
        content: row.get(2)?,
        sender: row.get(3)?,
        pinned: row.get(4)?,
        audience: row.get(5)?,
        created_by: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
        expires_at: row.get(9)?,
    })
}

fn ensure_can_manage(created_by: Option<&str>, actor: &MailActor) -> Result<(), MailError> {
    if actor.role == AccountRole::Superadmin || created_by == Some(actor.id.as_str()) {
        return Ok(());
    }
    Err(MailError::new(
        403,
        "forbidden",
        "you can only manage mails you created",
    ))
}

fn require_object(value: &Value) -> Result<&Map<String, Value>, MailError> {
    value
        .as_object()
        .ok_or_else(|| MailError::new(400, "invalid_input", "request body must be a JSON object"))
}

fn require_text(
    value: Option<&Value>,
    field: &str,
    max_length: usize,
) -> Result<String, MailError> {
    let Some(Value::String(value)) = value else {
        return Err(MailError::new(
            400,
            "invalid_input",
            format!("{field} is required"),
        ));
    };
    let text = js_trim(value);
    if text.is_empty() {
        return Err(MailError::new(
            400,
            "invalid_input",
            format!("{field} is required"),
        ));
    }
    if utf16_len(text) > max_length {
        return Err(MailError::new(
            400,
            "invalid_input",
            format!("{field} must not exceed {max_length} characters"),
        ));
    }
    Ok(text.to_string())
}

fn require_content(value: Option<&Value>) -> Result<String, MailError> {
    let Some(Value::String(value)) = value else {
        return Err(MailError::new(400, "invalid_input", "content is required"));
    };
    if js_trim(value).is_empty() {
        return Err(MailError::new(400, "invalid_input", "content is required"));
    }
    if value.len() > CONTENT_MAX_BYTES {
        return Err(MailError::new(
            400,
            "invalid_input",
            format!("content must not exceed {CONTENT_MAX_BYTES} bytes"),
        ));
    }
    Ok(value.clone())
}

fn optional_boolean(value: Option<&Value>, field: &str, fallback: bool) -> Result<bool, MailError> {
    match value {
        None => Ok(fallback),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(MailError::new(
            400,
            "invalid_input",
            format!("{field} must be a boolean"),
        )),
    }
}

fn parse_ttl_days(value: Option<&Value>) -> Result<i64, MailError> {
    let Some(value) = value else {
        return Ok(MAIL_RETENTION_DAYS);
    };
    let invalid = || {
        MailError::new(
            400,
            "invalid_input",
            format!("ttlDays must be an integer between 1 and {MAIL_RETENTION_DAYS}"),
        )
    };
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(value)
                if value.is_finite()
                    && value.fract() == 0.0
                    && (1.0..=MAIL_RETENTION_DAYS as f64).contains(&value) =>
            {
                Ok(value as i64)
            }
            _ => Err(invalid()),
        },
        _ => Err(invalid()),
    }
}

fn parse_audience(value: Option<&Value>) -> Result<MailAudience, MailError> {
    match value {
        None => Ok(MailAudience::All),
        Some(Value::String(value)) => parse_audience_str(value).ok_or_else(|| {
            MailError::new(
                400,
                "invalid_input",
                "audience must be \"all\" or \"users\"",
            )
        }),
        Some(_) => Err(MailError::new(
            400,
            "invalid_input",
            "audience must be \"all\" or \"users\"",
        )),
    }
}

fn parse_audience_str(value: &str) -> Option<MailAudience> {
    match value {
        "all" => Some(MailAudience::All),
        "users" => Some(MailAudience::Users),
        _ => None,
    }
}
