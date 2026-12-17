use serde::Serialize;

use crate::db::{DbError, DbPool};
use crate::time::now_iso;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ServiceMode {
    Running,
    Maintenance,
}

impl ServiceMode {
    pub fn as_str(self) -> &'static str {
        match self {
            ServiceMode::Running => "running",
            ServiceMode::Maintenance => "maintenance",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "running" => Some(ServiceMode::Running),
            "maintenance" => Some(ServiceMode::Maintenance),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ServiceState {
    pub mode: ServiceMode,
    #[serde(rename = "updatedAt")]
    pub updated_at: Option<String>,
}

impl ServiceState {
    pub fn running() -> Self {
        Self {
            mode: ServiceMode::Running,
            updated_at: None,
        }
    }
}

const SERVICE_MODE_KEY: &str = "service_mode";

#[derive(Clone)]
pub struct ServiceStateStore {
    pool: DbPool,
}

impl ServiceStateStore {
    pub fn new(pool: DbPool) -> Self {
        Self { pool }
    }

    pub fn get(&self) -> Result<ServiceState, DbError> {
        let connection = self.pool.get()?;
        let row = connection.query_row(
            "SELECT value, updated_at FROM settings WHERE key = ?1",
            [SERVICE_MODE_KEY],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        );

        match row {
            Ok((value, updated_at)) => Ok(match ServiceMode::parse(&value) {
                Some(mode) => ServiceState {
                    mode,
                    updated_at: Some(updated_at),
                },
                None => ServiceState::running(),
            }),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(ServiceState::running()),
            Err(error) => Err(error.into()),
        }
    }

    pub fn is_maintenance(&self) -> Result<bool, DbError> {
        Ok(self.get()?.mode == ServiceMode::Maintenance)
    }

    pub fn set_mode(&self, mode: ServiceMode) -> Result<ServiceState, DbError> {
        let timestamp = now_iso();
        let connection = self.pool.get()?;
        connection.execute(
            "INSERT INTO settings (key, value, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            rusqlite::params![SERVICE_MODE_KEY, mode.as_str(), timestamp],
        )?;
        Ok(ServiceState {
            mode,
            updated_at: Some(timestamp),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_database;
    use std::path::Path;

    #[test]
    fn defaults_to_running_mode() {
        let pool = open_database(Path::new(crate::db::MEMORY_PATH)).unwrap();
        let store = ServiceStateStore::new(pool);
        assert_eq!(store.get().unwrap(), ServiceState::running());
        assert!(!store.is_maintenance().unwrap());
    }

    #[test]
    fn persists_maintenance_mode() {
        let pool = open_database(Path::new(crate::db::MEMORY_PATH)).unwrap();
        let store = ServiceStateStore::new(pool);

        let state = store.set_mode(ServiceMode::Maintenance).unwrap();
        assert_eq!(state.mode, ServiceMode::Maintenance);
        assert!(state.updated_at.is_some());
        assert!(store.is_maintenance().unwrap());

        let reloaded = store.get().unwrap();
        assert_eq!(reloaded.mode, ServiceMode::Maintenance);

        store.set_mode(ServiceMode::Running).unwrap();
        assert!(!store.is_maintenance().unwrap());
    }
}
