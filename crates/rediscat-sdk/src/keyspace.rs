use serde::{Deserialize, Serialize};

/// Base Redis type plus pseudo-types used by specialized editors.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyType {
    String,
    Hash,
    List,
    Set,
    ZSet,
    Stream,
    Json,
    Bitmap,
    Geo,
    Hll,
    Module,
    #[default]
    None,
}

impl KeyType {
    pub fn from_redis_type(raw: &str) -> Self {
        match raw.to_ascii_lowercase().as_str() {
            "string" => Self::String,
            "hash" => Self::Hash,
            "list" => Self::List,
            "set" => Self::Set,
            "zset" => Self::ZSet,
            "stream" => Self::Stream,
            "rejson-rl" | "json" => Self::Json,
            "none" => Self::None,
            _ => Self::Module,
        }
    }

    /// The name the server would report for this type, and the name an archive
    /// file carries in its `type` column.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Hash => "hash",
            Self::List => "list",
            Self::Set => "set",
            Self::ZSet => "zset",
            Self::Stream => "stream",
            Self::Json => "ReJSON-RL",
            Self::Bitmap => "bitmap",
            Self::Geo => "geo",
            Self::Hll => "hll",
            Self::Module => "module",
            Self::None => "none",
        }
    }

    pub fn is_collection(self) -> bool {
        matches!(
            self,
            Self::Hash | Self::List | Self::Set | Self::ZSet | Self::Stream
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyMeta {
    pub key: String,
    pub key_type: KeyType,
    /// `-1` means no expiry, `-2` means the key does not exist.
    pub ttl_ms: i64,
    #[serde(default)]
    pub memory_bytes: Option<u64>,
    #[serde(default)]
    pub encoding: Option<String>,
    #[serde(default)]
    pub length: Option<u64>,
}

/// Lightweight row used by the virtualized browser before metadata is loaded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySummary {
    pub key: String,
    #[serde(default)]
    pub key_type: Option<KeyType>,
    #[serde(default)]
    pub ttl_ms: Option<i64>,
    #[serde(default)]
    pub memory_bytes: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyspaceStatus {
    #[default]
    Idle,
    Scanning,
    Partial,
    /// A segmented scan stopped at its batch limit with keys still unread; the
    /// UI offers "load more" / "load remaining" to continue from the cursor.
    Paused,
    Ready,
    Cancelled,
    Error,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProgress {
    pub scanned: u64,
    #[serde(default)]
    pub total: Option<u64>,
    pub elapsed_ms: u64,
    pub status: KeyspaceStatus,
    /// True once the SCAN cursor returned to zero (every key is indexed).
    #[serde(default)]
    pub complete: bool,
    /// True when a "load remaining" request hit its hard cap and halted early.
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyQuery {
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub key_type: Option<KeyType>,
    #[serde(default = "default_case_insensitive")]
    pub case_insensitive: bool,
    #[serde(default)]
    pub offset: usize,
    #[serde(default = "default_limit")]
    pub limit: usize,
    /// Reverse the lexicographic order (the index is stored ascending).
    #[serde(default)]
    pub descending: bool,
    /// Match the whole key name against `search` exactly (case-insensitively)
    /// instead of treating it as a substring. `#[serde(default)]` keeps older
    /// front-ends that omit the field on the substring behaviour.
    #[serde(default)]
    pub exact: bool,
}

fn default_case_insensitive() -> bool {
    true
}

fn default_limit() -> usize {
    200
}

impl Default for KeyQuery {
    fn default() -> Self {
        Self {
            search: None,
            key_type: None,
            case_insensitive: true,
            offset: 0,
            limit: default_limit(),
            descending: false,
            exact: false,
        }
    }
}

/// One page of key names plus the index snapshot it was served from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyPage {
    pub items: Vec<KeySummary>,
    /// Exact match count, or `None` when the server stopped counting early
    /// (e.g. a type filter that halted once the page window was filled).
    #[serde(default)]
    pub total: Option<u64>,
    pub db: u8,
    pub progress: IndexProgress,
}

/// One lazy tree level node, serialized from `redis_index::TreeNode`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNodeView {
    pub segment: String,
    /// Subtree prefix; append the delimiter before expanding this node.
    pub prefix: String,
    pub key_count: u64,
    /// True when the prefix itself is a complete key.
    pub is_key: bool,
    /// Type of the key this node stands for, read for leaf rows only: a folder
    /// has no single type, and a leaf whose TYPE could not be read stays `None`.
    #[serde(default)]
    pub key_type: Option<KeyType>,
}

/// One window of a tree level. `has_more` tells the UI to offer a "load more
/// sub-items" row at `offset + nodes.len()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreePage {
    pub nodes: Vec<TreeNodeView>,
    pub has_more: bool,
    pub offset: usize,
    /// How many keys the level's filter keeps across the whole index; `None`
    /// when the database has no index yet. The header reads it as the total of
    /// the filtered view, so a folder count and that figure come from one walk.
    #[serde(default)]
    pub total: Option<u64>,
}

/// The terms a filter row carries into a tree level: what its folder figures
/// are counted against. Types are deliberately absent — the index stores key
/// names only, so a level cannot be counted per key type.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeFilter {
    /// Substring term, or the complete glob when `glob` is set.
    #[serde(default)]
    pub search: String,
    /// Whole-name matching for `search`.
    #[serde(default)]
    pub exact: bool,
    /// Read `search` as a complete Redis glob instead of a substring.
    #[serde(default)]
    pub glob: bool,
}

/// Every key under one folder prefix. The whole subtree is returned — a folder
/// click is a statement about all of it — and `truncated` is only set when the
/// caller asked for a smaller bound than the subtree has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeysUnderResult {
    pub keys: Vec<String>,
    pub truncated: bool,
}

/// One cursor page of server-side `SCAN MATCH` results. `exhausted` means the
/// server cursor returned to zero and the match set is complete.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySearchPage {
    pub items: Vec<KeySummary>,
    pub cursor: u64,
    pub exhausted: bool,
    pub db: u8,
}
