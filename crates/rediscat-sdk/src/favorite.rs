use serde::{Deserialize, Serialize};

/// A command pinned in one connection's console bookmarks.
///
/// Title and command are local metadata only: neither is sent to Redis. The
/// command text is kept verbatim so re-running a bookmark reproduces what the
/// user typed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteCommand {
    pub id: String,
    pub conn_id: String,
    /// Operator-supplied label, required when the bookmark is created.
    pub title: String,
    pub command: String,
    /// Unix milliseconds.
    pub created_at: i64,
    /// Set when the bookmark is in the trash; null while it is active.
    #[serde(default)]
    pub deleted_at: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_camel_case_for_the_webview() {
        let favorite = FavoriteCommand {
            id: "f1".into(),
            conn_id: "c1".into(),
            title: "Demo key".into(),
            command: "GET demo".into(),
            created_at: 1_700_000_000_000,
            deleted_at: None,
        };
        let value = serde_json::to_value(&favorite).expect("json");
        assert_eq!(value.get("connId").and_then(|v| v.as_str()), Some("c1"));
        assert!(value.get("deletedAt").is_some_and(|v| v.is_null()));
        assert_eq!(
            value.get("createdAt").and_then(|v| v.as_u64()),
            Some(1_700_000_000_000)
        );
    }
}
