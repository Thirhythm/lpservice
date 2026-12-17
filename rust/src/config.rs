use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::PathBuf;

use url::Url;

use crate::paths::{normalize_openlist_path, resolve_path};
use crate::validation::{is_valid_email, normalize_email, utf16_len};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenListConfig {
    pub base_url: String,
    pub username: Option<String>,
    pub password: Option<String>,
    pub token: Option<String>,
    pub base_path: String,
    pub local_root: PathBuf,
    pub timeout_ms: u64,
    pub public_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountsConfig {
    pub db_path: PathBuf,
    pub admin_emails: HashSet<String>,
    pub super_admin_emails: HashSet<String>,
    pub token_ttl_days: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudConfig {
    pub upload_max_bytes: u64,
    pub task_timeout_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailConfig {
    pub host: String,
    pub port: u16,
    pub secure: bool,
    pub user: Option<String>,
    pub password: Option<String>,
    pub from: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub port: u16,
    pub host: String,
    pub api_key: String,
    pub openlist: OpenListConfig,
    pub accounts: AccountsConfig,
    pub cloud: CloudConfig,
    pub mail: Option<MailConfig>,
    pub hash_cache_path: PathBuf,
    pub sha256_concurrency: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError {
    message: String,
}

impl ConfigError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for ConfigError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ConfigError {}

pub fn load_config() -> Result<Config, ConfigError> {
    let env: HashMap<String, String> = std::env::vars().collect();
    load_config_from(&env)
}

pub fn load_config_from(env: &HashMap<String, String>) -> Result<Config, ConfigError> {
    let api_key = required(env, "API_KEY")?;
    if utf16_len(&api_key) < 32 {
        return Err(ConfigError::new("API_KEY must be at least 32 characters"));
    }

    let base_url = http_url(&required(env, "OPENLIST_BASE_URL")?, "OPENLIST_BASE_URL")?;
    let token = optional_trimmed(env, "OPENLIST_TOKEN");
    let username = optional_trimmed(env, "OPENLIST_USERNAME");
    let password = non_empty(env, "OPENLIST_PASSWORD");
    if token.is_none() && (username.is_none() || password.is_none()) {
        return Err(ConfigError::new(
            "set OPENLIST_TOKEN or both OPENLIST_USERNAME and OPENLIST_PASSWORD",
        ));
    }

    let public_url = match optional_trimmed(env, "OPENLIST_PUBLIC_URL") {
        Some(raw) => Some(http_url(&raw, "OPENLIST_PUBLIC_URL")?),
        None => None,
    };

    let base_path = normalize_openlist_path(
        env.get("OPENLIST_BASE_PATH")
            .map(String::as_str)
            .unwrap_or("/"),
    )
    .map_err(|error| ConfigError::new(error.to_string()))?;

    let local_root = resolve_path(
        optional_trimmed(env, "OPENLIST_LOCAL_ROOT")
            .unwrap_or_else(|| "/home/user000/openlist".to_string())
            .as_str(),
    );

    let db_path = resolve_path(
        optional_trimmed(env, "ACCOUNT_DB_PATH")
            .unwrap_or_else(|| "./data/accounts.db".to_string())
            .as_str(),
    );

    let hash_cache_path = resolve_path(
        optional_trimmed(env, "HASH_CACHE_PATH")
            .unwrap_or_else(|| "./data/hash-cache.json".to_string())
            .as_str(),
    );

    let port = positive_integer(env, "PORT", 3000)?;
    let port =
        u16::try_from(port).map_err(|_| ConfigError::new("PORT must be a positive integer"))?;

    Ok(Config {
        port,
        host: optional_trimmed(env, "HOST").unwrap_or_else(|| "127.0.0.1".to_string()),
        api_key,
        openlist: OpenListConfig {
            base_url,
            username,
            password,
            token,
            base_path,
            local_root,
            timeout_ms: positive_integer(env, "OPENLIST_TIMEOUT_MS", 15_000)?,
            public_url,
        },
        accounts: AccountsConfig {
            db_path,
            admin_emails: parse_email_set(env, "ADMIN_EMAILS")?,
            super_admin_emails: parse_email_set(env, "SUPER_ADMIN_EMAILS")?,
            token_ttl_days: positive_integer(env, "ACCOUNT_TOKEN_TTL_DAYS", 30)?,
        },
        cloud: CloudConfig {
            upload_max_bytes: positive_integer(
                env,
                "CLOUD_UPLOAD_MAX_BYTES",
                2 * 1024 * 1024 * 1024,
            )?,
            task_timeout_ms: positive_integer(env, "CLOUD_TASK_TIMEOUT_MS", 10 * 60_000)?,
        },
        mail: parse_mail_config(env)?,
        hash_cache_path,
        sha256_concurrency: positive_integer(env, "SHA256_CONCURRENCY", 2)?,
    })
}

fn required(env: &HashMap<String, String>, name: &str) -> Result<String, ConfigError> {
    match optional_trimmed(env, name) {
        Some(value) => Ok(value),
        None => Err(ConfigError::new(format!(
            "missing required environment variable {name}"
        ))),
    }
}

fn optional_trimmed(env: &HashMap<String, String>, name: &str) -> Option<String> {
    env.get(name)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn non_empty(env: &HashMap<String, String>, name: &str) -> Option<String> {
    env.get(name).filter(|value| !value.is_empty()).cloned()
}

fn positive_integer(
    env: &HashMap<String, String>,
    name: &str,
    fallback: u64,
) -> Result<u64, ConfigError> {
    let raw = match env.get(name) {
        Some(raw) if !raw.trim().is_empty() => raw.trim(),
        _ => return Ok(fallback),
    };
    let error = || ConfigError::new(format!("{name} must be a positive integer"));
    let value: f64 = raw.parse().map_err(|_| error())?;
    if !value.is_finite() || value <= 0.0 || value.fract() != 0.0 {
        return Err(error());
    }
    if value > u64::MAX as f64 {
        return Err(error());
    }
    Ok(value as u64)
}

fn http_url(raw: &str, name: &str) -> Result<String, ConfigError> {
    let parsed =
        Url::parse(raw).map_err(|_| ConfigError::new(format!("{name} must be a valid URL")))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(ConfigError::new(format!("{name} must use http or https")));
    }
    Ok(raw.trim_end_matches('/').to_string())
}

fn parse_boolean(raw: &str, name: &str) -> Result<bool, ConfigError> {
    match raw.trim().to_lowercase().as_str() {
        "true" | "1" => Ok(true),
        "false" | "0" => Ok(false),
        _ => Err(ConfigError::new(format!("{name} must be true or false"))),
    }
}

fn parse_mail_config(env: &HashMap<String, String>) -> Result<Option<MailConfig>, ConfigError> {
    let host = match optional_trimmed(env, "SMTP_HOST") {
        Some(host) => host,
        None => return Ok(None),
    };
    let from = optional_trimmed(env, "SMTP_FROM")
        .ok_or_else(|| ConfigError::new("SMTP_FROM is required when SMTP_HOST is set"))?;

    let port = positive_integer(env, "SMTP_PORT", 465)?;
    let port = u16::try_from(port)
        .map_err(|_| ConfigError::new("SMTP_PORT must be a positive integer"))?;

    let secure = match optional_trimmed(env, "SMTP_SECURE") {
        Some(raw) => parse_boolean(&raw, "SMTP_SECURE")?,
        None => port == 465,
    };

    let user = optional_trimmed(env, "SMTP_USER");
    let password = non_empty(env, "SMTP_PASSWORD");
    if user.is_some() && password.is_none() {
        return Err(ConfigError::new(
            "SMTP_PASSWORD is required when SMTP_USER is set",
        ));
    }

    Ok(Some(MailConfig {
        host,
        port,
        secure,
        user,
        password,
        from,
    }))
}

fn parse_email_set(
    env: &HashMap<String, String>,
    name: &str,
) -> Result<HashSet<String>, ConfigError> {
    let mut emails = HashSet::new();
    let raw = match env.get(name) {
        Some(raw) if !raw.is_empty() => raw,
        _ => return Ok(emails),
    };
    for part in raw.split(',') {
        let email = part.trim();
        if email.is_empty() {
            continue;
        }
        if !is_valid_email(email) {
            return Err(ConfigError::new(format!(
                "{name} contains an invalid email address: {email}"
            )));
        }
        emails.insert(normalize_email(email));
    }
    Ok(emails)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_env() -> HashMap<String, String> {
        let mut env = HashMap::new();
        env.insert("API_KEY".to_string(), "k".repeat(32));
        env.insert(
            "OPENLIST_BASE_URL".to_string(),
            "https://pan.example.com/".to_string(),
        );
        env.insert("OPENLIST_TOKEN".to_string(), "token".to_string());
        env
    }

    #[test]
    fn applies_defaults() {
        let config = load_config_from(&base_env()).unwrap();
        assert_eq!(config.port, 3000);
        assert_eq!(config.host, "127.0.0.1");
        assert_eq!(config.openlist.base_url, "https://pan.example.com");
        assert_eq!(config.openlist.token.as_deref(), Some("token"));
        assert_eq!(config.openlist.base_path, "/");
        assert_eq!(config.openlist.timeout_ms, 15_000);
        assert_eq!(config.accounts.token_ttl_days, 30);
        assert_eq!(config.cloud.upload_max_bytes, 2 * 1024 * 1024 * 1024);
        assert_eq!(config.cloud.task_timeout_ms, 600_000);
        assert_eq!(config.sha256_concurrency, 2);
        assert!(config.mail.is_none());
        assert!(config.accounts.admin_emails.is_empty());
        assert_eq!(
            config.accounts.db_path,
            std::env::current_dir()
                .unwrap()
                .join("data")
                .join("accounts.db")
        );
        assert_eq!(
            config.hash_cache_path,
            std::env::current_dir()
                .unwrap()
                .join("data")
                .join("hash-cache.json")
        );
    }

    #[test]
    fn requires_api_key_with_minimum_length() {
        let mut env = base_env();
        env.remove("API_KEY");
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "missing required environment variable API_KEY"
        );

        env.insert("API_KEY".to_string(), "   ".to_string());
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "missing required environment variable API_KEY"
        );

        env.insert("API_KEY".to_string(), "short".to_string());
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "API_KEY must be at least 32 characters"
        );
    }

    #[test]
    fn requires_openlist_credentials_without_token() {
        let mut env = base_env();
        env.remove("OPENLIST_TOKEN");
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "set OPENLIST_TOKEN or both OPENLIST_USERNAME and OPENLIST_PASSWORD"
        );

        env.insert("OPENLIST_USERNAME".to_string(), "user".to_string());
        assert!(load_config_from(&env).is_err());

        env.insert("OPENLIST_PASSWORD".to_string(), "secret".to_string());
        let config = load_config_from(&env).unwrap();
        assert_eq!(config.openlist.username.as_deref(), Some("user"));
        assert_eq!(config.openlist.password.as_deref(), Some("secret"));
        assert!(config.openlist.token.is_none());
    }

    #[test]
    fn validates_and_trims_urls() {
        let mut env = base_env();
        env.insert(
            "OPENLIST_BASE_URL".to_string(),
            "ftp://pan.example.com/".to_string(),
        );
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "OPENLIST_BASE_URL must use http or https"
        );

        env.insert("OPENLIST_BASE_URL".to_string(), "not a url".to_string());
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "OPENLIST_BASE_URL must be a valid URL"
        );

        env.insert(
            "OPENLIST_BASE_URL".to_string(),
            "http://pan.example.com///".to_string(),
        );
        env.insert(
            "OPENLIST_PUBLIC_URL".to_string(),
            "https://download.example.com/".to_string(),
        );
        let config = load_config_from(&env).unwrap();
        assert_eq!(config.openlist.base_url, "http://pan.example.com");
        assert_eq!(
            config.openlist.public_url.as_deref(),
            Some("https://download.example.com")
        );
    }

    #[test]
    fn normalizes_openlist_base_path() {
        let mut env = base_env();
        env.insert("OPENLIST_BASE_PATH".to_string(), "//local/".to_string());
        assert_eq!(load_config_from(&env).unwrap().openlist.base_path, "/local");

        env.insert(
            "OPENLIST_BASE_PATH".to_string(),
            "/local/../secret".to_string(),
        );
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "invalid OpenList path: /local/../secret"
        );
    }

    #[test]
    fn rejects_invalid_positive_integers() {
        for value in ["abc", "0", "-1", "3.5"] {
            let mut env = base_env();
            env.insert("PORT".to_string(), value.to_string());
            assert_eq!(
                load_config_from(&env).unwrap_err().to_string(),
                "PORT must be a positive integer",
                "value {value} should be rejected"
            );
        }

        let mut env = base_env();
        env.insert("SHA256_CONCURRENCY".to_string(), "4".to_string());
        env.insert("PORT".to_string(), String::new());
        let config = load_config_from(&env).unwrap();
        assert_eq!(config.sha256_concurrency, 4);
        assert_eq!(config.port, 3000);
    }

    #[test]
    fn parses_mail_configuration() {
        let mut env = base_env();
        env.insert("SMTP_HOST".to_string(), "smtp.example.com".to_string());
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "SMTP_FROM is required when SMTP_HOST is set"
        );

        env.insert("SMTP_FROM".to_string(), "noreply@example.com".to_string());
        let mail = load_config_from(&env).unwrap().mail.unwrap();
        assert_eq!(mail.port, 465);
        assert!(mail.secure);
        assert!(mail.user.is_none());

        env.insert("SMTP_PORT".to_string(), "587".to_string());
        let mail = load_config_from(&env).unwrap().mail.unwrap();
        assert_eq!(mail.port, 587);
        assert!(!mail.secure);

        env.insert("SMTP_SECURE".to_string(), "true".to_string());
        assert!(load_config_from(&env).unwrap().mail.unwrap().secure);
        env.insert("SMTP_SECURE".to_string(), "maybe".to_string());
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "SMTP_SECURE must be true or false"
        );

        env.insert("SMTP_SECURE".to_string(), "false".to_string());
        env.insert("SMTP_USER".to_string(), "mailer".to_string());
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "SMTP_PASSWORD is required when SMTP_USER is set"
        );
    }

    #[test]
    fn parses_and_validates_admin_email_sets() {
        let mut env = base_env();
        env.insert(
            "ADMIN_EMAILS".to_string(),
            " Alice@QQ.com , ,bob@163.com".to_string(),
        );
        let config = load_config_from(&env).unwrap();
        assert!(config.accounts.admin_emails.contains("alice@qq.com"));
        assert!(config.accounts.admin_emails.contains("bob@163.com"));
        assert_eq!(config.accounts.admin_emails.len(), 2);

        env.insert("ADMIN_EMAILS".to_string(), "not-an-email".to_string());
        assert_eq!(
            load_config_from(&env).unwrap_err().to_string(),
            "ADMIN_EMAILS contains an invalid email address: not-an-email"
        );
    }

    #[test]
    fn resolves_relative_paths_against_working_directory() {
        let mut env = base_env();
        env.insert(
            "ACCOUNT_DB_PATH".to_string(),
            "./data/../data/accounts.db".to_string(),
        );
        env.insert("HASH_CACHE_PATH".to_string(), "cache/hash.json".to_string());

        let config = load_config_from(&env).unwrap();
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(
            config.accounts.db_path,
            cwd.join("data").join("accounts.db")
        );
        assert_eq!(config.hash_cache_path, cwd.join("cache").join("hash.json"));
    }
}
