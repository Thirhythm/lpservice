use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use scrypt::{scrypt, Params};

const PREFIX: &str = "scrypt";
const SCRYPT_N: u64 = 16_384;
const SCRYPT_R: u64 = 8;
const SCRYPT_P: u64 = 1;
const KEY_LENGTH: usize = 64;
const SALT_LENGTH: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasswordError {
    message: String,
}

impl PasswordError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for PasswordError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for PasswordError {}

/// Produces `scrypt$16384$8$1$<salt base64>$<key base64>`, byte-compatible with
/// the OpenSSL scrypt output used by the NodeJS implementation.
pub fn hash_password(password: &str) -> Result<String, PasswordError> {
    let mut salt = [0u8; SALT_LENGTH];
    OsRng.fill_bytes(&mut salt);
    let key = derive(password, &salt, SCRYPT_N, SCRYPT_R, SCRYPT_P)?;

    Ok([
        PREFIX.to_string(),
        SCRYPT_N.to_string(),
        SCRYPT_R.to_string(),
        SCRYPT_P.to_string(),
        BASE64.encode(salt),
        BASE64.encode(key),
    ]
    .join("$"))
}

pub fn verify_password(password: &str, encoded: &str) -> bool {
    let parts: Vec<&str> = encoded.split('$').collect();
    if parts.len() != 6 || parts[0] != PREFIX {
        return false;
    }

    let (Some(n), Some(r), Some(p)) = (
        parse_safe_integer(parts[1]),
        parse_safe_integer(parts[2]),
        parse_safe_integer(parts[3]),
    ) else {
        return false;
    };

    let salt = match BASE64.decode(parts[4]) {
        Ok(salt) => salt,
        Err(_) => return false,
    };
    let expected = match BASE64.decode(parts[5]) {
        Ok(expected) => expected,
        Err(_) => return false,
    };
    if salt.is_empty() || expected.len() != KEY_LENGTH {
        return false;
    }

    let Ok(actual) = derive(password, &salt, n, r, p) else {
        return false;
    };
    constant_time_eq(&actual, &expected)
}

fn derive(password: &str, salt: &[u8], n: u64, r: u64, p: u64) -> Result<Vec<u8>, PasswordError> {
    if n == 0 || !n.is_power_of_two() {
        return Err(PasswordError::new("invalid scrypt parameters"));
    }
    let log_n = n.trailing_zeros() as u8;
    let r = u32::try_from(r).map_err(|_| PasswordError::new("invalid scrypt parameters"))?;
    let p = u32::try_from(p).map_err(|_| PasswordError::new("invalid scrypt parameters"))?;
    let params = Params::new(log_n, r, p, KEY_LENGTH)
        .map_err(|_| PasswordError::new("invalid scrypt parameters"))?;

    let mut output = vec![0u8; KEY_LENGTH];
    scrypt(password.as_bytes(), salt, &params, &mut output)
        .map_err(|_| PasswordError::new("scrypt derivation failed"))?;
    Ok(output)
}

/// Mirrors `Number.isSafeInteger` so non-integral or unsafe values are rejected.
fn parse_safe_integer(value: &str) -> Option<u64> {
    let parsed: f64 = value.parse().ok()?;
    if !parsed.is_finite() || parsed.fract() != 0.0 || parsed < 0.0 {
        return None;
    }
    if parsed > 9_007_199_254_740_991.0 {
        return None;
    }
    Some(parsed as u64)
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in left.iter().zip(right.iter()) {
        difference |= left ^ right;
    }
    difference == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_use_the_nodejs_format() {
        let encoded = hash_password("password123").unwrap();
        let parts: Vec<&str> = encoded.split('$').collect();
        assert_eq!(parts.len(), 6, "{encoded}");
        assert_eq!(parts[0], "scrypt");
        assert_eq!(parts[1], "16384");
        assert_eq!(parts[2], "8");
        assert_eq!(parts[3], "1");
        assert_eq!(BASE64.decode(parts[4]).unwrap().len(), 16);
        assert_eq!(BASE64.decode(parts[5]).unwrap().len(), 64);

        assert!(verify_password("password123", &encoded));
        assert!(!verify_password("password124", &encoded));
    }

    #[test]
    fn verifies_rfc_7914_scrypt_vector() {
        // RFC 7914 vector 3: scrypt("pleaseletmein", "SodiumChloride",
        // N=16384, r=8, p=1, dkLen=64), stored in the NodeJS hash format.
        let encoded = concat!(
            "scrypt$16384$8$1$U29kaXVtQ2hsb3JpZGU=$",
            "cCO9yzr9c0hGHAbNgf046/2o+7qQT44+qbVD9lRdofLVQylVYT8Pz2LUlwUkKpr5",
            "5h6F3A1lHkDfzwF7RVdYhw=="
        );
        assert!(verify_password("pleaseletmein", encoded));
        assert!(!verify_password("pleaseletmeout", encoded));
    }

    #[test]
    fn rejects_malformed_hashes() {
        assert!(!verify_password("password123", ""));
        assert!(!verify_password("password123", "scrypt$16384$8$1$salt"));
        assert!(!verify_password(
            "password123",
            "bcrypt$16384$8$1$c2FsdA==$a2V5"
        ));
        assert!(!verify_password(
            "password123",
            "scrypt$abc$8$1$c2FsdA==$a2V5"
        ));
        assert!(!verify_password("password123", "scrypt$16384$8$1$$a2V5"));
    }
}
