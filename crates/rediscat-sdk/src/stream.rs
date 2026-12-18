use serde::{Deserialize, Serialize};

/// One consumer group from `XINFO GROUPS`. `entries_read` and `lag` are only
/// present on Redis 7.0+; older servers leave them `None`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamGroupInfo {
    pub name: String,
    pub consumers: i64,
    pub pending: i64,
    pub last_delivered_id: String,
    pub entries_read: Option<i64>,
    pub lag: Option<i64>,
}

/// One consumer from `XINFO CONSUMERS`. `idle_ms` is the milliseconds since
/// the consumer last interacted with the group; `inactive_ms` is Redis 7.0+.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamConsumerInfo {
    pub name: String,
    pub pending: i64,
    pub idle_ms: i64,
    pub inactive_ms: Option<i64>,
}

/// One pending (delivered-but-unacknowledged) message from the extended
/// `XPENDING` form. `delivery_time_ms` is the unix millisecond timestamp of the
/// last delivery; `delivery_count` is how many times it has been delivered.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamPendingEntry {
    pub id: String,
    pub consumer: String,
    pub delivery_time_ms: i64,
    pub delivery_count: i64,
}
