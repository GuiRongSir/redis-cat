use serde::{Deserialize, Serialize};

use crate::KeyType;

/// How many local snapshots a key keeps. The default is deliberately small:
/// snapshots copy whole values, so an unbounded history has to be opted into.
pub const DEFAULT_KEY_VERSION_LIMIT: usize = 10;
pub const MAX_KEY_VERSION_LIMIT: usize = 100;
/// Character cap for an operator's note on a saved version.
pub const MAX_KEY_VERSION_NOTE_CHARS: usize = 50;

/// Trim a note and keep at most its first 50 characters. Counting characters
/// rather than bytes keeps a Chinese remark from being cut mid-glyph.
pub fn clamp_note(note: &str) -> String {
    note.trim()
        .chars()
        .take(MAX_KEY_VERSION_NOTE_CHARS)
        .collect()
}

/// Retention rule shared by the settings panel and the local snapshot store.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyVersionSettings {
    /// Master switch: with it off, no write records a local snapshot.
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// Versions kept per key when `unlimited` is off.
    #[serde(default = "default_key_version_limit")]
    pub max_versions: usize,
    /// Keep every version. Off by default.
    #[serde(default)]
    pub unlimited: bool,
}

fn default_enabled() -> bool {
    true
}

fn default_key_version_limit() -> usize {
    DEFAULT_KEY_VERSION_LIMIT
}

impl Default for KeyVersionSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            max_versions: DEFAULT_KEY_VERSION_LIMIT,
            unlimited: false,
        }
    }
}

impl KeyVersionSettings {
    /// A value arriving from IPC is clamped before it can reach SQLite.
    pub fn clamped(mut self) -> Self {
        self.max_versions = self.max_versions.clamp(1, MAX_KEY_VERSION_LIMIT);
        self
    }
}

/// One local snapshot of a Redis key taken just before the client changed it.
///
/// The payload itself stays in the local database: it can contain private data
/// and is opaque to the webview until a restore asks for it by id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyVersionRecord {
    pub id: String,
    /// Stable per-key number. Pruning old rows never renumbers the rest.
    #[serde(default)]
    pub version_no: u64,
    pub conn_id: String,
    pub db: u8,
    pub key: String,
    pub key_type: KeyType,
    /// Milliseconds the key had left when the snapshot was taken; zero means
    /// the key had no expiry.
    pub ttl_ms: i64,
    /// Length of the serialized payload in bytes.
    pub size: u64,
    /// The write that triggered the snapshot, e.g. `setString`.
    pub kind: String,
    /// Short, already-redacted description of that write.
    pub detail: Option<String>,
    /// Operator's own label for this version; empty until they add one.
    #[serde(default)]
    pub note: String,
    /// Unix milliseconds.
    pub created_at: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retention_defaults_are_small_and_clamped() {
        let settings = KeyVersionSettings::default();
        assert_eq!(settings.max_versions, DEFAULT_KEY_VERSION_LIMIT);
        assert!(!settings.unlimited);
        let value = serde_json::to_value(settings).expect("serialize");
        assert_eq!(value.get("maxVersions").and_then(|v| v.as_u64()), Some(10));
        assert_eq!(
            value.get("unlimited").and_then(|v| v.as_bool()),
            Some(false)
        );
        assert_eq!(
            KeyVersionSettings {
                enabled: true,
                max_versions: usize::MAX,
                unlimited: false,
            }
            .clamped()
            .max_versions,
            MAX_KEY_VERSION_LIMIT
        );
    }

    #[test]
    fn history_is_enabled_by_default_including_legacy_payloads() {
        assert!(KeyVersionSettings::default().enabled);
        let legacy: KeyVersionSettings = serde_json::from_str("{}").expect("legacy settings");
        assert!(legacy.enabled);
    }

    #[test]
    fn note_is_limited_by_characters_not_bytes() {
        let long = "一".repeat(MAX_KEY_VERSION_NOTE_CHARS + 10);
        let clamped = clamp_note(&long);
        assert_eq!(clamped.chars().count(), MAX_KEY_VERSION_NOTE_CHARS);
        assert_eq!(clamp_note("  短备注  "), "短备注");
    }

    #[test]
    fn serializes_camel_case_for_the_webview() {
        let record = KeyVersionRecord {
            id: "v1".into(),
            version_no: 1,
            conn_id: "c1".into(),
            db: 2,
            key: "demo:1".into(),
            key_type: KeyType::String,
            ttl_ms: 1_500,
            size: 8,
            kind: "setString".into(),
            detail: None,
            note: String::new(),
            created_at: 1_700_000_000_000,
        };
        let value = serde_json::to_value(&record).expect("serialize");
        assert_eq!(
            value.get("createdAt").and_then(|v| v.as_i64()),
            Some(1_700_000_000_000)
        );
        assert_eq!(value.get("connId").and_then(|v| v.as_str()), Some("c1"));
        assert_eq!(value.get("ttlMs").and_then(|v| v.as_i64()), Some(1_500));
        assert!(value.get("keyType").is_some());
        assert!(value.get("created_at").is_none());
    }
}
