use serde::{Deserialize, Serialize};

use crate::KeyType;

/// A key pinned to a connection's favourites shelf, or recorded in its visit
/// history. Both shelves live only in the app database and never touch Redis.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedKey {
    pub id: String,
    pub conn_id: String,
    pub db: u8,
    pub key: String,
    /// Unix milliseconds.
    pub at: i64,
    /// The type seen when the key was saved, so the shelf can draw the same
    /// mark without reading Redis again. Older rows have no type.
    #[serde(default)]
    pub key_type: Option<KeyType>,
}

/// Broadcast after a favourite or history row changes in the app database.
/// One event refreshes both shelves of the named connection in every window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedKeysChanged {
    pub conn_id: String,
    pub db: u8,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_camel_case_for_the_webview() {
        let saved = SavedKey {
            id: "s1".into(),
            conn_id: "c1".into(),
            db: 3,
            key: "demo".into(),
            at: 1_700_000_000_000,
            key_type: Some(KeyType::List),
        };
        let value = serde_json::to_value(&saved).expect("json");
        assert_eq!(value.get("connId").and_then(|v| v.as_str()), Some("c1"));
        assert_eq!(value.get("db").and_then(|v| v.as_u64()), Some(3));
        assert_eq!(
            value.get("at").and_then(|v| v.as_u64()),
            Some(1_700_000_000_000)
        );
        assert_eq!(value.get("keyType").and_then(|v| v.as_str()), Some("list"));
    }

    #[test]
    fn change_event_serializes_camel_case_for_the_webview() {
        let change = SavedKeysChanged {
            conn_id: "c1".into(),
            db: 3,
        };
        let value = serde_json::to_value(&change).expect("json");
        assert_eq!(value.get("connId").and_then(|v| v.as_str()), Some("c1"));
        assert_eq!(value.get("db").and_then(|v| v.as_u64()), Some(3));
    }
}
