//! What an offline `.rdb` file looks like after this client has read it.
//!
//! The file is never modified, and no Redis server is involved: the report is
//! the reader's own account of what the dump holds. A key carries the byte
//! offset of its type marker so the value can be read again later without
//! holding every value in memory at once.

use serde::{Deserialize, Serialize};

use crate::keyspace::KeyType;
use crate::value::ValuePage;

/// One `AUX` field: a name Redis wrote beside the data, such as `redis-ver`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbAux {
    pub name: String,
    pub value: String,
}

/// Keys per logical database, as the file's `SELECTDB` sections delimit them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbDatabase {
    pub db: u32,
    pub keys: u64,
    pub expires: u64,
    /// Serialized value bytes; the closest thing to a size a dump can report.
    pub bytes: u64,
}

/// One Redis type's share of the file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbTypeCount {
    pub key_type: KeyType,
    /// The encodings this type was stored with, in the order first seen.
    pub encodings: Vec<String>,
    pub keys: u64,
    pub bytes: u64,
    pub elements: u64,
}

/// How the expiry times in the dump are spread around the moment it was read.
/// The buckets are decided here rather than in the panel so both sides of the
/// IPC boundary agree on what "soon" means.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbExpiry {
    /// Keys with no expiry at all.
    pub none: u64,
    /// Expiring within the hour after the dump was read.
    pub within_hour: u64,
    /// Expiring within the day after it, but later than an hour.
    pub within_day: u64,
    /// Expiring after that day.
    pub later: u64,
    /// Already past their expiry when the dump was read.
    pub past: u64,
}

/// One key's place in the file, without its value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbKey {
    pub db: u32,
    pub key: String,
    /// True when the name is not valid UTF-8 and was replaced lossily.
    #[serde(default)]
    pub key_lossy: bool,
    pub key_type: KeyType,
    pub encoding: String,
    /// Serialized value bytes: the key's share of the file.
    pub bytes: u64,
    /// Elements for collections, byte length for a string, 0 for a module.
    pub elements: u64,
    /// Absolute expiry, when one was written.
    #[serde(default)]
    pub expire_at_ms: Option<i64>,
    /// Where the value's type marker sits, for value lookups.
    pub offset: u64,
}

/// A type or encoding the reader recognised but does not decode. Listed rather
/// than skipped so the report never reads as complete when it is not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbUnsupported {
    pub db: u32,
    pub key: String,
    /// The RDB type code that carried it.
    pub type_code: u8,
    pub offset: u64,
    pub reason: String,
}

/// Everything the reader learned from one file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbReport {
    pub path: String,
    pub file_size: u64,
    pub version: u32,
    pub aux: Vec<RdbAux>,
    pub databases: Vec<RdbDatabase>,
    pub types: Vec<RdbTypeCount>,
    pub expiry: RdbExpiry,
    pub keys: u64,
    /// The heaviest keys, largest first.
    pub largest: Vec<RdbKey>,
    pub unsupported: Vec<RdbUnsupported>,
    pub elapsed_ms: u64,
    /// True when the key list hit the reader's cap and was cut short.
    pub truncated: bool,
    /// Set when parsing stopped before the end marker, with the reason. The
    /// figures then describe the part that was read.
    #[serde(default)]
    pub incomplete: Option<String>,
}

fn default_case_insensitive() -> bool {
    true
}

/// How the panel asks the dump for keys: one database at a time, a name
/// substring, an optional type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbKeyQuery {
    /// `None` spans every database the file holds.
    #[serde(default)]
    pub db: Option<u32>,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub key_type: Option<KeyType>,
    /// Fold case while matching `search`.
    #[serde(default = "default_case_insensitive")]
    pub case_insensitive: bool,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub limit: u64,
}

impl Default for RdbKeyQuery {
    fn default() -> Self {
        Self {
            db: None,
            search: None,
            key_type: None,
            case_insensitive: true,
            offset: 0,
            limit: 0,
        }
    }
}

/// One page of the indexed keys, with how many matched in all.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbKeyPage {
    pub items: Vec<RdbKey>,
    /// Matches across the whole index, which is itself capped when the dump is
    /// huge; `RdbReport::truncated` says whether it was.
    pub total: u64,
    pub offset: u64,
}

/// One key's value, paged for display. The page shapes are the same ones the
/// live inspector draws, so an offline hash and a live one look alike.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbValue {
    pub key: RdbKey,
    pub page: ValuePage,
    pub truncated: bool,
}

/// How the panel asks for one level of the key tree: a database, the prefix
/// whose children it wants, and the same filters the list takes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbTreeQuery {
    pub db: u32,
    /// Parent prefix, already ending in the delimiter; empty for a database's
    /// own root level.
    #[serde(default)]
    pub prefix: String,
    /// What a key name is split on. An empty delimiter lists the keys ungrouped.
    #[serde(default)]
    pub delimiter: String,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub key_type: Option<KeyType>,
    /// Fold case while matching `search`.
    #[serde(default = "default_case_insensitive")]
    pub case_insensitive: bool,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub limit: u64,
}

impl Default for RdbTreeQuery {
    fn default() -> Self {
        Self {
            db: 0,
            prefix: String::new(),
            delimiter: String::new(),
            search: None,
            key_type: None,
            case_insensitive: true,
            offset: 0,
            limit: 0,
        }
    }
}

/// One row of a tree level: a folder, a key, or a name that is both.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbTreeNode {
    /// The last segment, after the parent prefix.
    pub segment: String,
    /// Full prefix without the trailing delimiter; the UI appends it to expand.
    pub prefix: String,
    /// Keys in this subtree, the one the prefix itself names included.
    pub key_count: u64,
    /// True when the prefix is a complete key.
    pub is_key: bool,
    #[serde(default)]
    pub key_type: Option<KeyType>,
    /// Serialized bytes across the subtree.
    pub bytes: u64,
    /// The record behind the key at this prefix, so opening it needs no lookup.
    #[serde(default)]
    pub key: Option<RdbKey>,
}

/// One window of a tree level. `has_more` asks the UI for a load-more row at
/// `offset + nodes.len()` instead of a level that arrives in one piece.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbTreePage {
    pub nodes: Vec<RdbTreeNode>,
    pub has_more: bool,
    pub offset: u64,
}
