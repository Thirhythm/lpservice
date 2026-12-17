use std::sync::Arc;

use crate::accounts::{AccountService, AccountServiceOptions};
use crate::charts::ChartService;
use crate::cloud::CloudService;
use crate::config::Config;
use crate::db::{open_database, DbError, DbPool};
use crate::email::{MailSender, SmtpMailSender};
use crate::hash_cache::HashCache;
use crate::mails::{MailService, MailServiceOptions};
use crate::openlist::OpenListClient;
use crate::service_state::ServiceStateStore;
use crate::sha256::Sha256Service;
use crate::system_metrics::SystemMetricsService;
use crate::verification::{VerificationService, VerificationServiceOptions};

#[derive(Debug)]
pub enum AppStateError {
    Database(DbError),
    Io(std::io::Error),
}

impl std::fmt::Display for AppStateError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AppStateError::Database(error) => write!(formatter, "{error}"),
            AppStateError::Io(error) => write!(formatter, "{error}"),
        }
    }
}

impl std::error::Error for AppStateError {}

impl From<DbError> for AppStateError {
    fn from(error: DbError) -> Self {
        AppStateError::Database(error)
    }
}

impl From<std::io::Error> for AppStateError {
    fn from(error: std::io::Error) -> Self {
        AppStateError::Io(error)
    }
}

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub db: DbPool,
    pub service_state: ServiceStateStore,
    pub accounts: Arc<AccountService>,
    pub verification: Arc<VerificationService>,
    pub mails: Arc<MailService>,
    pub openlist: Arc<OpenListClient>,
    pub cloud: Arc<CloudService>,
    pub charts: Arc<ChartService>,
    pub sha256: Arc<Sha256Service>,
    pub system_metrics: SystemMetricsService,
}

impl AppState {
    pub fn new(config: Config) -> Result<Self, AppStateError> {
        let db = open_database(&config.accounts.db_path)?;
        let service_state = ServiceStateStore::new(db.clone());

        let mut cache = HashCache::new(config.hash_cache_path.clone());
        cache.load()?;
        let sha256 = Arc::new(Sha256Service::new(
            cache,
            config.openlist.local_root.clone(),
            config.openlist.base_path.clone(),
            config.sha256_concurrency,
        ));

        let openlist = Arc::new(OpenListClient::new(config.openlist.clone()));
        let cloud = Arc::new(CloudService::new(
            Arc::clone(&openlist),
            &config.openlist.base_path,
            config.cloud.upload_max_bytes,
            config.cloud.task_timeout_ms,
        ));
        let charts = Arc::new(ChartService::new(
            Arc::clone(&openlist),
            config.openlist.local_root.clone(),
            &config.openlist.base_path,
            config.cloud.upload_max_bytes,
            config.cloud.task_timeout_ms,
        ));

        let accounts = Arc::new(AccountService::new(AccountServiceOptions {
            pool: db.clone(),
            admin_emails: config.accounts.admin_emails.clone(),
            super_admin_emails: config.accounts.super_admin_emails.clone(),
            token_ttl_days: config.accounts.token_ttl_days,
            allowed_email_domains: None,
            clock: None,
        }));

        let mail_sender: Option<Arc<dyn MailSender>> = match config.mail.as_ref() {
            Some(mail) => match SmtpMailSender::new(mail) {
                Ok(sender) => Some(Arc::new(sender)),
                Err(error) => {
                    tracing::warn!(error = %error, "failed to configure the SMTP sender");
                    None
                }
            },
            None => None,
        };

        let accounts_for_lookup = Arc::clone(&accounts);
        let verification = Arc::new(VerificationService::new(VerificationServiceOptions {
            pool: db.clone(),
            mail: mail_sender,
            email_exists: Arc::new(move |email: &str| accounts_for_lookup.email_exists(email)),
            allowed_domains: None,
            clock: None,
        }));

        let mails = Arc::new(MailService::new(MailServiceOptions {
            pool: db.clone(),
            clock: None,
        }));

        let system_metrics = SystemMetricsService::new(config.openlist.local_root.clone(), None);

        Ok(Self {
            config: Arc::new(config),
            db,
            service_state,
            accounts,
            verification,
            mails,
            openlist,
            cloud,
            charts,
            sha256,
            system_metrics,
        })
    }

    pub fn save_hash_cache(&self) -> std::io::Result<()> {
        self.sha256.save_cache()
    }
}
