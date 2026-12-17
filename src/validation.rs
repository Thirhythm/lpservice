use unicode_normalization::UnicodeNormalization;

const PASSWORD_MIN_LENGTH: usize = 8;
const PASSWORD_MAX_LENGTH: usize = 256;

/// Registration only accepts mainstream mailbox providers so that every
/// account has a durable address capable of receiving verification codes.
pub const ALLOWED_EMAIL_DOMAINS: &[&str] = &[
    "qq.com",
    "vip.qq.com",
    "foxmail.com",
    "163.com",
    "126.com",
    "yeah.net",
    "188.com",
    "139.com",
    "189.cn",
    "21cn.com",
    "sina.com",
    "sina.cn",
    "sohu.com",
    "aliyun.com",
    "gmail.com",
    "googlemail.com",
    "outlook.com",
    "hotmail.com",
    "live.com",
    "msn.com",
    "yahoo.com",
    "ymail.com",
    "rocketmail.com",
    "icloud.com",
    "me.com",
    "mac.com",
    "proton.me",
    "protonmail.com",
    "gmx.com",
    "gmx.net",
    "zoho.com",
    "aol.com",
];

/// JavaScript string lengths are counted in UTF-16 code units.
pub fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

pub fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

pub fn canonicalize_username(value: &str) -> String {
    js_trim(value).nfkc().collect()
}

pub fn is_valid_username(value: &str) -> bool {
    let count = value.chars().count();
    if !(2..=32).contains(&count) {
        return false;
    }
    value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || ('\u{4e00}'..='\u{9fff}').contains(&c))
}

pub fn normalize_username(value: &str) -> String {
    canonicalize_username(value).to_lowercase()
}

pub fn is_valid_email(value: &str) -> bool {
    if utf16_len(value) > 254 {
        return false;
    }
    if value.chars().any(is_js_whitespace) {
        return false;
    }
    let mut parts = value.split('@');
    let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if local.is_empty() || domain.is_empty() {
        return false;
    }
    match domain.rfind('.') {
        Some(index) => index > 0 && index + 1 < domain.len(),
        None => false,
    }
}

pub fn normalize_email(value: &str) -> String {
    js_trim(value).to_lowercase()
}

pub fn email_domain(email: &str) -> String {
    match email.rfind('@') {
        Some(index) => js_trim(&email[index + 1..]).to_lowercase(),
        None => String::new(),
    }
}

pub fn is_allowed_email_domain(email: &str) -> bool {
    is_allowed_email_domain_with(email, ALLOWED_EMAIL_DOMAINS)
}

pub fn is_allowed_email_domain_with(email: &str, allowed: &[&str]) -> bool {
    let domain = email_domain(email);
    allowed.iter().any(|candidate| *candidate == domain)
}

pub fn is_valid_password(value: &str) -> bool {
    (PASSWORD_MIN_LENGTH..=PASSWORD_MAX_LENGTH).contains(&utf16_len(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usernames_accept_chinese_and_reject_symbols() {
        assert!(is_valid_username("alice_01"));
        assert!(is_valid_username("张三"));
        assert!(is_valid_username("玩家_abc"));
        assert!(!is_valid_username("a"));
        assert!(!is_valid_username("alice-01"));
        assert!(!is_valid_username("a".repeat(33).as_str()));
        assert_eq!(utf16_len("a".repeat(32).as_str()), 32);
    }

    #[test]
    fn usernames_are_nfkc_normalized() {
        assert_eq!(canonicalize_username("  ａｌｉｃｅ  "), "alice");
        assert_eq!(normalize_username("Alice"), "alice");
    }

    #[test]
    fn emails_require_single_at_and_dotted_domain() {
        assert!(is_valid_email("alice@qq.com"));
        assert!(is_valid_email("a.b+c@sub.qq.com"));
        assert!(!is_valid_email("alice"));
        assert!(!is_valid_email("alice@qq"));
        assert!(!is_valid_email("alice@@qq.com"));
        assert!(!is_valid_email("ali ce@qq.com"));
        assert!(!is_valid_email("alice@qq.com\n"));
        assert!(!is_valid_email(&format!("{}@qq.com", "a".repeat(250))));
    }

    #[test]
    fn email_domains_and_normalization() {
        assert_eq!(normalize_email(" Alice@QQ.com "), "alice@qq.com");
        assert_eq!(email_domain("Alice@QQ.com"), "qq.com");
        assert_eq!(email_domain("no-domain"), "");
        assert!(is_allowed_email_domain("alice@qq.com"));
        assert!(!is_allowed_email_domain("alice@example.com"));
        assert!(is_allowed_email_domain_with(
            "alice@example.com",
            &["example.com"]
        ));
    }

    #[test]
    fn passwords_use_utf16_length() {
        assert!(!is_valid_password("1234567"));
        assert!(is_valid_password("12345678"));
        assert!(is_valid_password("😀".repeat(4).as_str()));
        assert!(!is_valid_password("a".repeat(257).as_str()));
    }
}
