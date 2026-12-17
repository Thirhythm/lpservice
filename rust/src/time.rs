use std::sync::Arc;

use chrono::{DateTime, SecondsFormat, Utc};

pub type Clock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

pub fn system_clock() -> Clock {
    Arc::new(Utc::now)
}

/// Timestamps are stored in SQLite as ISO 8601 UTC with millisecond precision,
/// matching the format produced by JavaScript `Date.prototype.toISOString()`.
pub fn iso_at(moment: DateTime<Utc>) -> String {
    moment.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn now_iso() -> String {
    iso_at(Utc::now())
}

pub fn parse_iso(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|parsed| parsed.with_timezone(&Utc))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn produces_iso_8601_milliseconds_utc() {
        let value = now_iso();
        assert_eq!(value.len(), 24, "{value}");
        assert_eq!(&value[4..5], "-");
        assert_eq!(&value[7..8], "-");
        assert_eq!(&value[10..11], "T");
        assert_eq!(&value[13..14], ":");
        assert_eq!(&value[16..17], ":");
        assert_eq!(&value[19..20], ".");
        assert!(value.ends_with('Z'), "{value}");
        assert!(value[..4].chars().all(|c| c.is_ascii_digit()));
    }

    #[test]
    fn formats_matches_javascript_to_iso_string() {
        let moment = parse_iso("2026-01-01T00:00:00.000Z").unwrap();
        assert_eq!(iso_at(moment), "2026-01-01T00:00:00.000Z");
        assert_eq!(
            iso_at(parse_iso("2026-01-01T00:00:00Z").unwrap()),
            "2026-01-01T00:00:00.000Z"
        );
    }
}
