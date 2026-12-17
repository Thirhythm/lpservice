use crate::paths::{join_openlist_path, PathError};

pub const MODULES: &[(&str, &str)] = &[("sympathy", "SongPackages/Sympathy")];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedModule {
    pub name: String,
    pub openlist_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModuleError {
    message: String,
}

impl ModuleError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ModuleError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ModuleError {}

impl From<PathError> for ModuleError {
    fn from(error: PathError) -> Self {
        ModuleError::new(error.to_string())
    }
}

fn valid_values() -> String {
    MODULES
        .iter()
        .map(|(name, _)| *name)
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn resolve_module(
    raw_name: Option<&str>,
    base_path: &str,
) -> Result<ResolvedModule, ModuleError> {
    let name = match raw_name {
        Some(value) if !value.trim().is_empty() => value.trim(),
        _ => {
            return Err(ModuleError::new(format!(
                "module is required; valid values: {}",
                valid_values()
            )))
        }
    };

    let definition = MODULES
        .iter()
        .find(|(candidate, _)| *candidate == name)
        .ok_or_else(|| {
            ModuleError::new(format!(
                "invalid module '{name}'; valid values: {}",
                valid_values()
            ))
        })?;

    Ok(ResolvedModule {
        name: definition.0.to_string(),
        openlist_path: join_openlist_path(base_path, definition.1)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_known_modules_onto_the_mount() {
        let module = resolve_module(Some("sympathy"), "/").unwrap();
        assert_eq!(module.name, "sympathy");
        assert_eq!(module.openlist_path, "/SongPackages/Sympathy");

        let mounted = resolve_module(Some(" sympathy "), "/local").unwrap();
        assert_eq!(mounted.openlist_path, "/local/SongPackages/Sympathy");
    }

    #[test]
    fn reports_missing_and_unknown_modules() {
        assert_eq!(
            resolve_module(None, "/").unwrap_err().to_string(),
            "module is required; valid values: sympathy"
        );
        assert_eq!(
            resolve_module(Some("  "), "/").unwrap_err().to_string(),
            "module is required; valid values: sympathy"
        );
        assert_eq!(
            resolve_module(Some("other"), "/").unwrap_err().to_string(),
            "invalid module 'other'; valid values: sympathy"
        );
    }
}
