use serde::{Deserialize, Serialize};

use crate::keyspace::{KeyMeta, KeyType};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StringEncoding {
    #[default]
    Utf8,
    Hex,
    Base64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HashEntry {
    pub field: String,
    pub value: String,
    /// Raw bytes behind `value`, base64-encoded, so the decoder pipeline can
    /// recover what `value`'s hex/lossy text cannot. Absent on write payloads.
    #[serde(default, rename = "valueB64")]
    pub value_b64: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZSetEntry {
    pub member: String,
    pub score: f64,
    /// Raw bytes behind `member`, base64-encoded; the score is never decoded.
    #[serde(default, rename = "memberB64")]
    pub member_b64: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamEntry {
    pub id: String,
    pub fields: Vec<HashEntry>,
}

/// How a value filter's text is compared with a field, member or field value.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ValueMatchMode {
    /// Case-sensitive substring match.
    #[default]
    Contains,
    Equals,
    StartsWith,
    EndsWith,
    /// Redis-style glob: `*`, `?`, `[...]`, `[^...]`, ranges and `\` escapes.
    Glob,
}

/// Which part of a structured value a text filter looks at.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ValueFilterScope {
    /// Hash fields, hash values, or either; stream field names, field values,
    /// or either. Other structured types have a single searchable member.
    #[default]
    Any,
    Field,
    Value,
}

/// Which side of a sorted-set score range is applied.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ValueScoreRangeKind {
    #[default]
    All,
    /// Inclusive `[from, to]`.
    Between,
    /// Exclusive `(from, ∞)`.
    GreaterThan,
    /// Exclusive `(-∞, to)`.
    LessThan,
}

/// Sorted-set score bounds. Missing bounds place no constraint on that side.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueScoreFilter {
    pub kind: ValueScoreRangeKind,
    pub from: Option<f64>,
    pub to: Option<f64>,
}

/// Which part of a stream entry ID a stream range filter compares.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ValueStreamRangeKind {
    #[default]
    All,
    /// Compare the millisecond part of each ID with `from_time`/`to_time`.
    Time,
    /// Compare IDs as `(milliseconds, sequence)` pairs.
    Id,
}

/// Closed stream ID/time bounds. An unparsable `from_id`/`to_id` matches nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueStreamFilter {
    pub kind: ValueStreamRangeKind,
    pub from_time: Option<i64>,
    pub to_time: Option<i64>,
    pub from_id: Option<String>,
    pub to_id: Option<String>,
}

/// A structured filter applied to the whole value before paging it.
///
/// An empty `text`, default index range and `all` score/stream ranges make the
/// filter inactive, so the ordinary windowed read is used unchanged.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueFilter {
    pub text: String,
    #[serde(default)]
    pub mode: ValueMatchMode,
    #[serde(default)]
    pub scope: ValueFilterScope,
    pub index_from: Option<i64>,
    pub index_to: Option<i64>,
    pub score: ValueScoreFilter,
    pub stream: ValueStreamFilter,
}

/// One member of a geo index, decoded through `GEOPOS`.
///
/// Any score below 2^52 decodes into a place, which a plain sorted set's small
/// scores are: the grid therefore keeps the score beside the position instead of
/// claiming a leaderboard sits at the south-west corner of the world. Only a
/// member the key does not hold comes back with no coordinates at all.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoRow {
    pub member: String,
    pub longitude: Option<f64>,
    pub latitude: Option<f64>,
    /// Metres from the reference member the caller named; `None` when no
    /// reference was asked for, or either side has no coordinates.
    pub distance_m: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ValuePage {
    String {
        data: String,
        encoding: StringEncoding,
        /// Byte offset this window starts at.
        offset: u64,
        /// Byte offset the next window should resume from.
        #[serde(rename = "nextOffset")]
        next_offset: u64,
        #[serde(rename = "totalBytes")]
        total_bytes: u64,
        /// Raw bytes of this window, base64-encoded, for the decoder pipeline.
        #[serde(rename = "dataB64")]
        data_b64: String,
    },
    Hash {
        /// Positional index of the first field in this window (fields are
        /// materialised and sorted server-side, so pages are addressable).
        start: i64,
        end: i64,
        total: u64,
        items: Vec<HashEntry>,
    },
    List {
        start: i64,
        end: i64,
        total: u64,
        items: Vec<String>,
        /// Raw bytes of each item, base64-encoded, aligned with `items`.
        #[serde(rename = "itemsB64")]
        items_b64: Vec<String>,
    },
    Set {
        start: i64,
        end: i64,
        total: u64,
        items: Vec<String>,
        /// Raw bytes of each member, base64-encoded, aligned with `items`.
        #[serde(rename = "itemsB64")]
        items_b64: Vec<String>,
    },
    #[serde(rename = "zset")]
    ZSet {
        start: i64,
        end: i64,
        total: u64,
        items: Vec<ZSetEntry>,
    },
    Stream {
        entries: Vec<StreamEntry>,
        #[serde(rename = "nextId")]
        next_id: String,
    },
    Json {
        raw: String,
        path: String,
    },
    Bitmap {
        #[serde(rename = "dataB64")]
        data_b64: String,
        #[serde(rename = "totalBytes")]
        total_bytes: u64,
    },
    Hll {
        count: u64,
    },
    Binary {
        #[serde(rename = "dataB64")]
        data_b64: String,
        #[serde(rename = "totalBytes")]
        total_bytes: u64,
    },
    Empty,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueEnvelope {
    pub key: String,
    pub key_type: KeyType,
    pub meta: KeyMeta,
    pub page: ValuePage,
    pub truncated: bool,
    #[serde(default)]
    pub total_bytes: Option<u64>,
    /// Number of entries the active value filter matched across the whole key;
    /// `None` when no filter was applied.
    #[serde(default)]
    pub matched: Option<u64>,
}

/// One typed write from the value editor. Key creation is implicit:
/// writing to a missing key creates it (except deletions).
///
/// The collection writes carry an optional base64 sibling of their payload. The
/// text field stays what the history line names; the bytes are what the server
/// gets, because a collection member re-packed by its own decoder — base64 of
/// gzip, or a lossy text rendering of it — is not something the wire may be
/// handed as a string. Absent bytes mean the text is the value. Each of those
/// fields spells its wire name out: `rename_all = "camelCase"` does not turn a
/// `_b64` suffix into `B64`, and the editor would then send bytes that arrive
/// as nothing.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ValueWriteOp {
    SetString {
        key: String,
        data: String,
        /// Re-apply this TTL in milliseconds after SET (SET drops TTLs).
        #[serde(default, rename = "ttlMs")]
        ttl_ms: Option<i64>,
    },
    /// `SET` with bytes that are not text: a decoded payload edited in the
    /// panel is re-encoded by its decoder first, so the value keeps the form it
    /// was stored in.
    SetBinary {
        key: String,
        #[serde(rename = "dataB64")]
        data_b64: String,
        /// Re-apply this TTL in milliseconds after SET (SET drops TTLs).
        #[serde(default, rename = "ttlMs")]
        ttl_ms: Option<i64>,
    },
    /// Store a whole JSON document through the RedisJSON module
    /// (`JSON.SET key $ <data>`), the string type's structured sibling.
    JsonSet {
        key: String,
        data: String,
        /// Re-apply this TTL in milliseconds after the document is stored.
        #[serde(default, rename = "ttlMs")]
        ttl_ms: Option<i64>,
    },
    HashSet {
        key: String,
        field: String,
        value: String,
        /// `value` as stored bytes, when it is not text. Also how a rename
        /// re-adds a decoded field's value without losing its form.
        #[serde(default, rename = "valueB64")]
        value_b64: Option<String>,
        /// Skip the write when the field already exists (`HSETNX`), the
        /// insert dialog's "ignore" handling of an existing member.
        #[serde(default)]
        nx: bool,
    },
    HashDelete {
        key: String,
        field: String,
    },
    ListPush {
        key: String,
        value: String,
        #[serde(default)]
        front: bool,
    },
    ListSet {
        key: String,
        index: i64,
        value: String,
        #[serde(default, rename = "valueB64")]
        value_b64: Option<String>,
    },
    ListDelete {
        key: String,
        index: i64,
    },
    /// Keep only the inclusive index window `[start, end]`. Negative indexes
    /// count from the tail, matching Redis `LTRIM`.
    ListTrim {
        key: String,
        start: i64,
        end: i64,
    },
    SetAdd {
        key: String,
        member: String,
        /// `member` as stored bytes, when it is not text.
        #[serde(default, rename = "memberB64")]
        member_b64: Option<String>,
        /// `SADD` is already ignore-on-exists, so this only names the intent
        /// the frontend carries through the same dialog switch.
        #[serde(default)]
        nx: bool,
    },
    SetRemove {
        key: String,
        member: String,
        /// Bytes to remove. A member stored as bytes is addressed by them, since
        /// its text form is a rendering the server has no copy of.
        #[serde(default, rename = "memberB64")]
        member_b64: Option<String>,
    },
    // The frontend's `ValueWriteOp` (and the history `kind`) call these
    // `zsetAdd`/`zsetRemove`; camelCase would split the acronym into
    // `zSetAdd` and every zset edit would fail to decode.
    #[serde(rename = "zsetAdd")]
    ZSetAdd {
        key: String,
        member: String,
        score: f64,
        /// `member` as stored bytes, when it is not text. The score is never
        /// decoded, so it keeps going over as a number.
        #[serde(default, rename = "memberB64")]
        member_b64: Option<String>,
        /// Add the member only when it is new (`ZADD NX`); otherwise the
        /// score of an existing member is overwritten.
        #[serde(default)]
        nx: bool,
    },
    #[serde(rename = "zsetRemove")]
    ZSetRemove {
        key: String,
        member: String,
        #[serde(default, rename = "memberB64")]
        member_b64: Option<String>,
    },
    /// Set a member's position (`GEOADD key longitude latitude member`) — the
    /// only edit that keeps a geo index's score decodable, since writing the
    /// raw geohash bits through `ZADD` would ask for 52-bit arithmetic in the UI.
    GeoAdd {
        key: String,
        member: String,
        longitude: f64,
        latitude: f64,
        /// Leave a member that already has a position alone (`GEOADD NX`).
        #[serde(default)]
        nx: bool,
    },
    /// Append one stream entry. `id` may be `"*"` for auto-assignment;
    /// `max_len` applies a `MAXLEN` cap while adding.
    StreamAdd {
        key: String,
        id: String,
        fields: Vec<HashEntry>,
        #[serde(default, rename = "maxLen")]
        max_len: Option<u64>,
    },
    StreamDelete {
        key: String,
        ids: Vec<String>,
    },
    StreamTrim {
        key: String,
        #[serde(rename = "maxLen")]
        max_len: u64,
    },
    /// Flip a single bit in a string-like (bitmap) value.
    SetBit {
        key: String,
        offset: i64,
        bit: bool,
    },
}

/// One stream entry as a rebuild writes it: the id in the form `XADD` takes,
/// and the fields it holds, in pairs.
pub type BundleEntry = (String, Vec<(Vec<u8>, Vec<u8>)>);

/// A whole value, decoded: every element, as the bytes the file or the server
/// held, with no window and no text rendering.
///
/// This is what a rebuild carries. An offline dump hands it over so a key whose
/// own encoding a destination predates can still be written with the ordinary
/// commands, and the destination then stores what it understood instead of what
/// the source encoded. It never crosses the IPC boundary — the panels draw
/// [`ValuePage`] — so it stays free of serde and of base64.
#[derive(Debug, Clone, PartialEq)]
pub enum ValueBundle {
    String(Vec<u8>),
    Hash(Vec<(Vec<u8>, Vec<u8>)>),
    List(Vec<Vec<u8>>),
    Set(Vec<Vec<u8>>),
    ZSet(Vec<(Vec<u8>, f64)>),
    Stream {
        /// The ids to `XADD`, oldest first, each with its fields in pairs.
        entries: Vec<BundleEntry>,
        /// How many entries the source still counted; a rebuild can compare.
        length: u64,
    },
    /// A module's own encoding, which no command can rebuild.
    Module,
}

impl ValueBundle {
    /// How many elements the value holds: the count a destination reports, and
    /// zero for the types that have none.
    pub fn len(&self) -> u64 {
        match self {
            Self::String(bytes) => bytes.len() as u64,
            Self::Hash(pairs) => pairs.len() as u64,
            Self::List(values) | Self::Set(values) => values.len() as u64,
            Self::ZSet(entries) => entries.len() as u64,
            Self::Stream { length, .. } => *length,
            Self::Module => 0,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The bytes it is made of, which is what a progress tally counts.
    pub fn bytes(&self) -> u64 {
        match self {
            Self::String(bytes) => bytes.len() as u64,
            Self::Hash(pairs) => pairs
                .iter()
                .map(|(field, value)| (field.len() + value.len()) as u64)
                .sum(),
            Self::List(values) | Self::Set(values) => {
                values.iter().map(|value| value.len() as u64).sum()
            }
            Self::ZSet(entries) => entries.iter().map(|(member, _)| member.len() as u64).sum(),
            Self::Stream { entries, .. } => entries
                .iter()
                .map(|(id, fields)| {
                    id.len() as u64
                        + fields
                            .iter()
                            .map(|(field, value)| (field.len() + value.len()) as u64)
                            .sum::<u64>()
                })
                .sum(),
            Self::Module => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn value_filter_wire_names_and_defaults() {
        let filter: ValueFilter = serde_json::from_str(
            r#"{"text":"u*","mode":"glob","scope":"field","indexFrom":-2,"indexTo":3,
                "score":{"kind":"between","from":1.5,"to":2.5},
                "stream":{"kind":"id","fromId":"1-1","toId":"2-0"}}"#,
        )
        .expect("value filter");
        assert_eq!(filter.mode, ValueMatchMode::Glob);
        assert_eq!(filter.scope, ValueFilterScope::Field);
        assert_eq!(filter.index_from, Some(-2));
        assert_eq!(filter.index_to, Some(3));
        assert_eq!(filter.score.kind, ValueScoreRangeKind::Between);
        assert_eq!(filter.stream.kind, ValueStreamRangeKind::Id);
        assert_eq!(filter.stream.from_id.as_deref(), Some("1-1"));

        let json = serde_json::to_string(&filter).expect("serialize");
        assert!(json.contains("\"indexFrom\":-2"), "{json}");
        assert!(json.contains("\"fromId\":\"1-1\""), "{json}");

        let defaults: ValueFilter =
            serde_json::from_str(r#"{"text":"x","score":{"kind":"all"},"stream":{"kind":"all"}}"#)
                .expect("defaults");
        assert_eq!(defaults.mode, ValueMatchMode::Contains);
        assert_eq!(defaults.scope, ValueFilterScope::Any);
        assert_eq!(defaults.score.kind, ValueScoreRangeKind::All);
        assert_eq!(defaults.stream.kind, ValueStreamRangeKind::All);
    }

    #[test]
    fn envelope_matched_defaults_to_none() {
        let envelope: ValueEnvelope = serde_json::from_str(
            r#"{"key":"k","keyType":"string","meta":{"key":"k","keyType":"string","ttlMs":-1},
                "page":{"kind":"empty"},"truncated":false,"totalBytes":null}"#,
        )
        .expect("envelope");
        assert_eq!(envelope.matched, None);
    }

    #[test]
    fn string_page_multi_word_fields_use_camel_case() {
        let page = ValuePage::String {
            data: "x".into(),
            encoding: StringEncoding::Utf8,
            offset: 0,
            next_offset: 2,
            total_bytes: 9,
            data_b64: "eA==".into(),
        };
        let json = serde_json::to_string(&page).expect("serialize");
        // The frontend reads `nextOffset`/`totalBytes`; a snake_case key here
        // silently yields `undefined` and crashes the bitmap view.
        assert!(json.contains("\"nextOffset\":2"), "{json}");
        assert!(json.contains("\"totalBytes\":9"), "{json}");
    }

    #[test]
    fn raw_fields_use_camel_case() {
        // The decoder pipeline reads `dataB64`/`itemsB64`/`valueB64`/`memberB64`;
        // a snake_case key would silently arrive as `undefined` in the UI.
        let string_page = serde_json::to_string(&ValuePage::String {
            data: "x".into(),
            encoding: StringEncoding::Utf8,
            offset: 0,
            next_offset: 1,
            total_bytes: 1,
            data_b64: "eA==".into(),
        })
        .expect("string");
        assert!(string_page.contains("\"dataB64\""), "{string_page}");

        let list_page = serde_json::to_string(&ValuePage::List {
            start: 0,
            end: 0,
            total: 1,
            items: vec!["x".into()],
            items_b64: vec!["eA==".into()],
        })
        .expect("list");
        assert!(list_page.contains("\"itemsB64\""), "{list_page}");

        let entry = serde_json::to_string(&HashEntry {
            field: "f".into(),
            value: "v".into(),
            value_b64: Some("dg==".into()),
        })
        .expect("hash entry");
        assert!(entry.contains("\"valueB64\""), "{entry}");

        let member = serde_json::to_string(&ZSetEntry {
            member: "m".into(),
            score: 1.0,
            member_b64: Some("bQ==".into()),
        })
        .expect("zset entry");
        assert!(member.contains("\"memberB64\""), "{member}");
    }

    #[test]
    fn write_hash_entry_without_raw_still_decodes() {
        // Write payloads from the editor never carry `valueB64`; it must default.
        let entry: HashEntry =
            serde_json::from_str(r#"{"field":"f","value":"v"}"#).expect("decode");
        assert_eq!(entry.value_b64, None);
    }

    #[test]
    fn zset_page_uses_stable_wire_name() {
        let page = ValuePage::ZSet {
            start: 0,
            end: 1,
            total: 1,
            items: vec![ZSetEntry {
                member: "ada".into(),
                score: 1.5,
                member_b64: None,
            }],
        };
        let json = serde_json::to_string(&page).expect("serialize");
        assert!(json.contains("\"kind\":\"zset\""));
        assert!(json.contains("\"score\":1.5"));
    }

    #[test]
    fn write_ops_decode_what_the_editor_posts() {
        // Mirrors `ValueWriteOp` in app/src/lib/types.ts: these are the exact
        // shapes the value editor sends. A renamed variant only shows up as an
        // "unknown variant" toast after the user hits save, so keep them here.
        let payloads = [
            r#"{"kind":"setString","key":"k","data":"x","ttlMs":null}"#,
            r#"{"kind":"jsonSet","key":"k","data":"{}","ttlMs":null}"#,
            r#"{"kind":"jsonSet","key":"k","data":"{}","ttlMs":60000}"#,
            r#"{"kind":"hashSet","key":"k","field":"f","value":"v"}"#,
            r#"{"kind":"hashDelete","key":"k","field":"f"}"#,
            r#"{"kind":"listPush","key":"k","value":"v","front":true}"#,
            r#"{"kind":"listSet","key":"k","index":2,"value":"v"}"#,
            r#"{"kind":"listDelete","key":"k","index":2}"#,
            r#"{"kind":"setAdd","key":"k","member":"m"}"#,
            r#"{"kind":"setRemove","key":"k","member":"m"}"#,
            r#"{"kind":"zsetAdd","key":"k","member":"m","score":1.5}"#,
            r#"{"kind":"zsetRemove","key":"k","member":"m"}"#,
            r#"{"kind":"streamAdd","key":"k","id":"*","fields":[{"field":"f","value":"v"}],"maxLen":null}"#,
            r#"{"kind":"streamDelete","key":"k","ids":["1-1"]}"#,
            r#"{"kind":"streamTrim","key":"k","maxLen":100}"#,
            r#"{"kind":"setBit","key":"k","offset":3,"bit":true}"#,
        ];
        for payload in payloads {
            serde_json::from_str::<ValueWriteOp>(payload)
                .unwrap_or_else(|error| panic!("{payload} -> {error}"));
        }
    }

    #[test]
    fn zset_writes_use_the_lowercase_acronym() {
        let op: ValueWriteOp =
            serde_json::from_str(r#"{"kind":"zsetAdd","key":"k","member":"m","score":1.5}"#)
                .expect("decode");
        assert_eq!(
            op,
            ValueWriteOp::ZSetAdd {
                key: "k".into(),
                member: "m".into(),
                score: 1.5,
                member_b64: None,
                nx: false,
            }
        );
    }

    #[test]
    fn repeat_writes_carry_the_nx_flag() {
        // The insert dialog's "ignore existing" maps onto these; a payload
        // without the field keeps the overwrite default.
        let legacy: ValueWriteOp =
            serde_json::from_str(r#"{"kind":"hashSet","key":"k","field":"f","value":"v"}"#)
                .expect("decode");
        assert!(matches!(legacy, ValueWriteOp::HashSet { nx: false, .. }));
        let nx: ValueWriteOp = serde_json::from_str(
            r#"{"kind":"zsetAdd","key":"k","member":"m","score":1.5,"nx":true}"#,
        )
        .expect("decode");
        assert!(matches!(nx, ValueWriteOp::ZSetAdd { nx: true, .. }));
        let set_nx: ValueWriteOp =
            serde_json::from_str(r#"{"kind":"setAdd","key":"k","member":"m","nx":true}"#)
                .expect("decode");
        assert!(matches!(set_nx, ValueWriteOp::SetAdd { nx: true, .. }));
    }

    #[test]
    fn raw_payloads_arrive_as_bytes_and_default_to_text() {
        // A decoded row saved from the detail pane posts these; a member the
        // pane only re-scored posts the text form with no bytes at all. Both
        // must decode, or the save fails only after the button is pressed.
        let raw: ValueWriteOp = serde_json::from_str(
            r#"{"kind":"hashSet","key":"k","field":"f","value":"v","valueB64":"dg=="}"#,
        )
        .expect("hash raw");
        let ValueWriteOp::HashSet { value_b64, .. } = raw else {
            panic!("expected a hashSet");
        };
        assert_eq!(value_b64.as_deref(), Some("dg=="));

        let member: ValueWriteOp = serde_json::from_str(
            r#"{"kind":"zsetRemove","key":"k","member":"m","memberB64":"bQ=="}"#,
        )
        .expect("zset raw");
        let ValueWriteOp::ZSetRemove { member_b64, .. } = member else {
            panic!("expected a zsetRemove");
        };
        assert_eq!(member_b64.as_deref(), Some("bQ=="));

        let legacy: ValueWriteOp =
            serde_json::from_str(r#"{"kind":"listSet","key":"k","index":2,"value":"v"}"#)
                .expect("list text");
        let ValueWriteOp::ListSet { value_b64, .. } = legacy else {
            panic!("expected a listSet");
        };
        assert_eq!(value_b64, None);
    }
}
