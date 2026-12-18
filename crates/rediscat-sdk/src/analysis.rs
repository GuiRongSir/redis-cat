use serde::{Deserialize, Serialize};

use crate::keyspace::KeyType;
use crate::rdb::RdbExpiry;

/// One type's share of a live keyspace, as the analysis accumulates it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisTypeBucket {
    pub key_type: KeyType,
    pub keys: u64,
    /// Value bytes, as `MEMORY USAGE` reports them: 0 when the server would
    /// not say, which is also why the window carries `measured`.
    pub bytes: u64,
}

/// One key kept because of its size, in the window it was read from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisKeyView {
    pub db: u32,
    pub key: String,
    pub key_type: KeyType,
    pub bytes: u64,
    /// `-1` means no expiry.
    pub ttl_ms: i64,
}

/// One cursor window of a live keyspace analysis.
///
/// The sweep is driven by the caller one window at a time rather than run as a
/// background job: each request keeps its server work bounded, the page can
/// stop between windows, and nothing keeps scanning after it is closed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisWindow {
    pub db: u8,
    /// The cursor to hand back for the next window; 0 once the keyspace is
    /// walked, which `exhausted` also says in so many words.
    pub cursor: u64,
    pub exhausted: bool,
    /// Keys this window read, whatever their type.
    pub scanned: u64,
    /// Keys that were gone by the time they were asked about.
    pub skipped: u64,
    /// Whether this window could read byte figures at all.
    pub measured: bool,
    /// Value bytes across the keys this window read.
    pub bytes: u64,
    #[serde(default)]
    pub types: Vec<AnalysisTypeBucket>,
    pub expiry: RdbExpiry,
    /// The largest keys of this window, heaviest first.
    #[serde(default)]
    pub largest: Vec<AnalysisKeyView>,
}
