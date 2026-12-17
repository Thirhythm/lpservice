use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountRole {
    Superadmin,
    Admin,
    Reviewer,
    User,
}

pub const ASSIGNABLE_ROLES: [AccountRole; 4] = [
    AccountRole::User,
    AccountRole::Reviewer,
    AccountRole::Admin,
    AccountRole::Superadmin,
];

impl AccountRole {
    pub fn as_str(self) -> &'static str {
        match self {
            AccountRole::Superadmin => "superadmin",
            AccountRole::Admin => "admin",
            AccountRole::Reviewer => "reviewer",
            AccountRole::User => "user",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "superadmin" => Some(AccountRole::Superadmin),
            "admin" => Some(AccountRole::Admin),
            "reviewer" => Some(AccountRole::Reviewer),
            "user" => Some(AccountRole::User),
            _ => None,
        }
    }

    pub fn rank(self) -> u8 {
        match self {
            AccountRole::User => 1,
            AccountRole::Reviewer => 2,
            AccountRole::Admin => 3,
            AccountRole::Superadmin => 4,
        }
    }

    pub fn has_role_at_least(self, minimum: AccountRole) -> bool {
        self.rank() >= minimum.rank()
    }
}

pub fn is_assignable_role(value: &str) -> bool {
    AccountRole::parse(value).is_some()
}

pub fn is_account_role(value: &str) -> bool {
    AccountRole::parse(value).is_some()
}

pub fn has_role_at_least(role: AccountRole, minimum: AccountRole) -> bool {
    role.has_role_at_least(minimum)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roles_parse_and_serialize_lowercase() {
        for role in ASSIGNABLE_ROLES {
            assert_eq!(AccountRole::parse(role.as_str()), Some(role));
            let json = serde_json::to_string(&role).unwrap();
            assert_eq!(json, format!("\"{}\"", role.as_str()));
        }
        assert_eq!(AccountRole::parse("root"), None);
        assert!(!is_assignable_role("guest"));
    }

    #[test]
    fn role_rank_orders_permissions() {
        assert!(AccountRole::Superadmin.has_role_at_least(AccountRole::Admin));
        assert!(AccountRole::Admin.has_role_at_least(AccountRole::Reviewer));
        assert!(AccountRole::Reviewer.has_role_at_least(AccountRole::Reviewer));
        assert!(!AccountRole::User.has_role_at_least(AccountRole::Reviewer));
        assert!(has_role_at_least(AccountRole::User, AccountRole::User));
    }
}
