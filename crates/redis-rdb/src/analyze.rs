//! Walking a dump: its header, every key, and the totals the panel draws.
//!
//! One pass does everything the report needs, and the same pass feeds the key
//! index and the exporter: the file is read once, and a key's value is found
//! again through the byte offset the pass recorded.

use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{BufWriter, Read};
use std::path::{Path, PathBuf};
use std::time::Instant;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use rediscat_sdk::{
    HashEntry, KeyType, RdbAux, RdbDatabase, RdbExpiry, RdbKey, RdbKeyPage, RdbKeyQuery, RdbReport,
    RdbTreeNode, RdbTreePage, RdbTreeQuery, RdbTypeCount, RdbUnsupported, RdbValue, StreamEntry,
    StringEncoding, ValueBundle, ValuePage, ZSetEntry,
};

use crate::error::RdbError;
use crate::export::{self, ExportFormat};
use crate::reader::Cursor;
use crate::restore::dump_payload;
use crate::value::{self, Decoded};

/// The newest layout this reader knows; Redis 8 writes 12.
const NEWEST_VERSION: u32 = 12;
/// A dump is walked from memory, so it has to fit there. The cap is stated in
/// the error rather than left to the allocator.
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// How many keys the browsable index holds. A dump past this still reports its
/// totals; only paging stops, and the report says so.
pub const MAX_KEYS: u64 = 200_000;
/// The heaviest keys the report names.
const LARGEST: usize = 20;
const READ_CHUNK: usize = 4 * 1024 * 1024;
const PROGRESS_EVERY: u64 = 4_096;
const DEFAULT_LIMIT: u64 = 200;
/// Longest string window a page may ask for, in bytes.
const MAX_STRING_WINDOW: u64 = 512 * 1024;
const DEFAULT_STRING_WINDOW: u64 = 64 * 1024;
/// Most items a collection page may ask for.
const MAX_ITEM_WINDOW: u64 = 1_000;

const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 86_400_000;

/// Decode one key's value out of the payload `DUMP` returned.
///
/// Exporting commands needs the elements rather than the opaque bytes. Wrapping
/// the payload as a one-key RDB lets the same reader that powers the offline
/// browser decode it, so a list written as a quicklist and one written as a
/// ziplist arrive in the same `ValueBundle`.
pub fn value_from_dump(key: &str, payload: &[u8]) -> Result<ValueBundle, RdbError> {
    let wrapped = crate::rdb_from_dump(key, payload)?;
    let index = RdbIndex::from_bytes(wrapped, 0)?;
    let mut value = None;
    index.value_entries(|entry| {
        value = Some(entry.value);
        false
    })?;
    value.ok_or(RdbError::Malformed {
        offset: 0,
        what: "a key snapshot with a value",
    })
}

const EOF: u8 = 0xff;
const SELECTDB: u8 = 0xfe;
const RESIZEDB: u8 = 0xfb;
const AUX: u8 = 0xfa;
const EXPIRETIME_MS: u8 = 0xfc;
const EXPIRETIME: u8 = 0xfd;
const IDLE: u8 = 0xf8;
const FREQ: u8 = 0xf9;
const FUNCTION2: u8 = 0xf5;
const FUNCTION_PRE_GA: u8 = 0xf6;
const MODULE_AUX: u8 = 0xf7;
const SLOT_INFO: u8 = 0xf4;
const NEWEST_TYPE: u8 = 25;

/// How far the reader has got. `keys` stays zero while the file is still being
/// read off disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RdbProgress {
    pub bytes: u64,
    pub total: u64,
    pub keys: u64,
}

/// One key on its way back into a live server.
#[derive(Debug, Clone)]
pub struct DumpEntry {
    pub db: u32,
    pub key: String,
    /// Absolute expiry the file recorded, as milliseconds since the epoch.
    pub expire_at_ms: Option<i64>,
    /// The bytes `RESTORE` expects: the object type, the value, the dump
    /// version, the checksum.
    pub payload: Vec<u8>,
}

/// What a payload walk handed over, and whether it reached the end marker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DumpWalk {
    pub keys: u64,
    pub complete: bool,
    /// The reader's reason for stopping early, when the file gave it one.
    pub stopped: Option<String>,
}

/// One key on its way back into a live server, decoded instead of copied.
///
/// A destination older than the file cannot read the file's own encodings — a
/// hash listpack, a quicklist2 — so a key crossing that gap is written with the
/// ordinary commands instead. That path needs the elements themselves, which is
/// what this carries.
#[derive(Debug, Clone)]
pub struct ValueEntry {
    pub db: u32,
    pub key: String,
    /// Absolute expiry the file recorded, as milliseconds since the epoch.
    pub expire_at_ms: Option<i64>,
    /// The object type code the file wrote, for the record.
    pub type_code: u8,
    /// The whole value, every element.
    pub value: ValueBundle,
}

/// One opened dump: the report, the key index, and the bytes behind them so a
/// value can be decoded again without a second read of the file.
pub struct RdbIndex {
    path: PathBuf,
    data: Vec<u8>,
    report: RdbReport,
    keys: Vec<RdbKey>,
    offsets: HashMap<u64, usize>,
    /// How many keys the file wrote with each object type code.
    codes: Vec<(u8, u64)>,
}

impl RdbIndex {
    pub fn open(path: &Path, now_ms: i64) -> Result<Self, RdbError> {
        Self::open_with_progress(path, now_ms, |_| {})
    }

    /// Open a dump, reporting how far the read and the walk have got. Expiry
    /// buckets are measured against `now_ms`, which the caller supplies so the
    /// report is reproducible in tests.
    pub fn open_with_progress(
        path: &Path,
        now_ms: i64,
        mut progress: impl FnMut(RdbProgress),
    ) -> Result<Self, RdbError> {
        let started = Instant::now();
        let data = read_file(path, &mut progress)?;
        Self::build(path, data, now_ms, started, progress)
    }

    /// Open bytes already in memory. A saved version is one key's `DUMP`, not a
    /// file, so there is nothing to read again once it has been wrapped.
    pub fn from_bytes(data: Vec<u8>, now_ms: i64) -> Result<Self, RdbError> {
        Self::build(
            Path::new("<snapshot>"),
            data,
            now_ms,
            Instant::now(),
            |_| {},
        )
    }

    fn build(
        path: &Path,
        data: Vec<u8>,
        now_ms: i64,
        started: Instant,
        mut progress: impl FnMut(RdbProgress),
    ) -> Result<Self, RdbError> {
        let file_size = data.len() as u64;

        let mut keys: Vec<RdbKey> = Vec::new();
        let mut truncated = false;
        let walked = walk(
            path,
            &data,
            now_ms,
            false,
            &mut |entry: Visited<'_>| {
                if keys.len() as u64 >= MAX_KEYS {
                    truncated = true;
                } else {
                    keys.push(entry.key.clone());
                }
                true
            },
            &mut progress,
        )?;

        keys.sort_by(|left, right| {
            left.db
                .cmp(&right.db)
                .then_with(|| left.key.cmp(&right.key))
        });
        let offsets = keys
            .iter()
            .enumerate()
            .map(|(index, key)| (key.offset, index))
            .collect();

        let report = RdbReport {
            path: path.display().to_string(),
            file_size,
            version: walked.version,
            aux: walked.aux,
            databases: walked.databases.into_values().collect(),
            types: walked.types,
            expiry: walked.expiry,
            keys: walked.keys,
            largest: walked.largest,
            unsupported: walked.unsupported,
            elapsed_ms: started.elapsed().as_millis() as u64,
            truncated,
            incomplete: walked.incomplete,
        };
        let mut codes: Vec<(u8, u64)> = walked.codes.into_iter().collect();
        codes.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(&right.0)));

        Ok(Self {
            path: path.to_path_buf(),
            data,
            report,
            keys,
            offsets,
            codes,
        })
    }

    pub fn report(&self) -> &RdbReport {
        &self.report
    }

    /// How many keys the file wrote with each object type code, heaviest type
    /// first. A destination older than the file reads this to say which of them
    /// it cannot take as a payload.
    pub fn type_codes(&self) -> &[(u8, u64)] {
        &self.codes
    }

    /// Walk the dump once more, handing every key over as a `RESTORE` payload.
    ///
    /// The value bytes are copied verbatim, which is what lets an encoding this
    /// reader decodes only to count — a quicklist, a listpack hash — cross over
    /// untouched. The type byte in front of them is the file's own, so the
    /// receiving server decodes the copy with the same reader it would use on a
    /// `DUMP`. `visit` answers whether to keep going, so a cancelled restore
    /// stops reading the file rather than parsing it to the end.
    pub fn dump_entries(
        &self,
        mut visit: impl FnMut(DumpEntry) -> bool,
    ) -> Result<DumpWalk, RdbError> {
        let version = self.report.version;
        let mut keys = 0u64;
        let mut kept_going = true;
        let walked = walk(
            &self.path,
            &self.data,
            0,
            true,
            &mut |entry: Visited<'_>| {
                let Some(bytes) = entry.bytes else {
                    return true;
                };
                keys += 1;
                kept_going = visit(DumpEntry {
                    db: entry.key.db,
                    key: entry.key.key.clone(),
                    expire_at_ms: entry.key.expire_at_ms,
                    payload: dump_payload(entry.type_code, bytes, version),
                });
                kept_going
            },
            &mut |_| {},
        )?;
        Ok(walked_out(keys, kept_going, walked))
    }

    /// Walk the dump once more, handing every key over as the elements of its
    /// value — what a destination too old for the file's own encodings writes
    /// with the ordinary commands.
    ///
    /// A value this reader cannot decode at all is not handed over: the report
    /// has already named it, and a rebuild has nothing to write.
    pub fn value_entries(
        &self,
        mut visit: impl FnMut(ValueEntry) -> bool,
    ) -> Result<DumpWalk, RdbError> {
        let mut keys = 0u64;
        let mut kept_going = true;
        let walked = walk(
            &self.path,
            &self.data,
            0,
            false,
            &mut |entry: Visited<'_>| {
                keys += 1;
                kept_going = visit(ValueEntry {
                    db: entry.key.db,
                    key: entry.key.key.clone(),
                    expire_at_ms: entry.key.expire_at_ms,
                    type_code: entry.type_code,
                    value: entry.value.into_bundle(),
                });
                kept_going
            },
            &mut |_| {},
        )?;
        Ok(walked_out(keys, kept_going, walked))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// One filtered window of the index. `total` counts every match, so the
    /// panel can page without loading the whole list.
    pub fn key_page(&self, query: &RdbKeyQuery) -> RdbKeyPage {
        let limit = if query.limit == 0 {
            DEFAULT_LIMIT
        } else {
            query.limit.min(MAX_ITEM_WINDOW)
        };
        let needle = needle_of(query.search.as_deref(), query.case_insensitive);

        let mut total = 0u64;
        let mut items = Vec::new();
        for key in &self.keys {
            if query.db.is_some_and(|db| key.db != db) {
                continue;
            }
            if query.key_type.is_some_and(|kind| key.key_type != kind) {
                continue;
            }
            if needle
                .as_ref()
                .is_some_and(|needle| !matches_name(&key.key, needle, query.case_insensitive))
            {
                continue;
            }
            if total >= query.offset && (items.len() as u64) < limit {
                items.push(key.clone());
            }
            total += 1;
        }

        RdbKeyPage {
            items,
            total,
            offset: query.offset,
        }
    }

    /// One level of the key tree: the direct children of `prefix`, each a folder
    /// or a key, grouped by the delimiter. A level is paged exactly like the
    /// list, so a folder holding a million direct children never arrives whole;
    /// `has_more` asks the UI for one more window.
    pub fn key_tree(&self, query: &RdbTreeQuery) -> RdbTreePage {
        let limit = if query.limit == 0 {
            DEFAULT_LIMIT
        } else {
            query.limit.min(MAX_ITEM_WINDOW)
        };
        let needle = needle_of(query.search.as_deref(), query.case_insensitive);

        let mut grouped: BTreeMap<String, LevelNode> = BTreeMap::new();
        for key in &self.keys {
            if key.db != query.db {
                continue;
            }
            if query.key_type.is_some_and(|kind| key.key_type != kind) {
                continue;
            }
            if needle
                .as_ref()
                .is_some_and(|needle| !matches_name(&key.key, needle, query.case_insensitive))
            {
                continue;
            }
            let Some(rest) = key.key.strip_prefix(query.prefix.as_str()) else {
                continue;
            };
            if rest.is_empty() {
                continue;
            }
            // The first segment is the row; anything after it makes the row a
            // folder. An empty segment (`a::b`) is a row of its own here, the
            // way the live tree keeps it, rather than a key the view loses.
            let (segment, deeper) = if query.delimiter.is_empty() {
                (rest, false)
            } else {
                match rest.split_once(query.delimiter.as_str()) {
                    Some((segment, _)) => (segment, true),
                    None => (rest, false),
                }
            };
            let entry = grouped.entry(segment.to_string()).or_default();
            entry.keys += 1;
            entry.bytes += key.bytes;
            if !deeper {
                entry.key = Some(key.clone());
            }
        }

        let mut nodes: Vec<RdbTreeNode> = grouped
            .into_iter()
            .map(|(segment, entry)| RdbTreeNode {
                prefix: format!("{}{segment}", query.prefix),
                is_key: entry.key.is_some(),
                key_type: entry.key.as_ref().map(|key| key.key_type),
                key: entry.key,
                key_count: entry.keys,
                bytes: entry.bytes,
                segment,
            })
            .collect();
        // Folders first and plain keys last, the order the live tree keeps: a
        // level never reads as an interleaving of the two. Stable, so each run
        // stays in the byte order the map produced.
        nodes.sort_by_key(|node| node.is_key && node.key_count == 1);

        let total = nodes.len() as u64;
        let page: Vec<RdbTreeNode> = nodes
            .into_iter()
            .skip(usize::try_from(query.offset).unwrap_or(usize::MAX))
            .take(usize::try_from(limit).unwrap_or(usize::MAX))
            .collect();
        let has_more = query.offset.saturating_add(page.len() as u64) < total;
        RdbTreePage {
            nodes: page,
            has_more,
            offset: query.offset,
        }
    }

    /// Decode one key's value again, windowed the way the live inspector pages
    /// a value. `start` is a byte offset for strings and an item index for
    /// everything else.
    pub fn value(&self, offset: u64, start: u64, limit: u64) -> Result<RdbValue, RdbError> {
        let Some(index) = self.offsets.get(&offset) else {
            return Err(RdbError::UnknownKey { offset });
        };
        let key = self.keys[*index].clone();

        let mut cursor = Cursor::new(&self.data);
        cursor.seek(offset)?;
        let type_code = cursor.byte()?;
        let _name = cursor.string()?;
        let decoded = value::decode(&mut cursor, type_code, offset)?;
        let (page, truncated) = page_of(decoded, start, limit);
        Ok(RdbValue {
            key,
            page,
            truncated,
        })
    }

    /// Write every indexed key as JSON, NDJSON or CSV. The dump is walked
    /// again so the export covers keys the page index had to cut.
    pub fn export(&self, format: ExportFormat, destination: &Path) -> Result<u64, RdbError> {
        let file = File::create(destination).map_err(|error| RdbError::io(destination, error))?;
        let mut rows = export::Rows::new(BufWriter::new(file), format)
            .map_err(|error| RdbError::io(destination, error))?;

        let mut failure: Option<std::io::Error> = None;
        walk(
            &self.path,
            &self.data,
            0,
            false,
            &mut |entry: Visited<'_>| {
                if failure.is_some() {
                    return false;
                }
                if let Err(error) = rows.push(entry.key) {
                    failure = Some(error);
                    return false;
                }
                true
            },
            &mut |_| {},
        )?;
        if let Some(error) = failure {
            return Err(RdbError::io(destination, error));
        }
        rows.finish()
            .map_err(|error| RdbError::io(destination, error))
    }
}

/// A tree row while a level is being folded: the keys and bytes underneath it,
/// and the record itself when the prefix is also a key.
#[derive(Default)]
struct LevelNode {
    keys: u64,
    bytes: u64,
    key: Option<RdbKey>,
}

/// The search string as matching wants it: trimmed, and folded when the caller
/// asked for that. An empty string searches for nothing, which is `None`.
fn needle_of(search: Option<&str>, case_insensitive: bool) -> Option<String> {
    let text = search.map(str::trim).filter(|text| !text.is_empty())?;
    Some(if case_insensitive {
        text.to_lowercase()
    } else {
        text.to_string()
    })
}

/// Whether `name` holds the needle, folding both sides the same way the needle
/// was folded.
fn matches_name(name: &str, needle: &str, case_insensitive: bool) -> bool {
    if case_insensitive {
        name.to_lowercase().contains(needle)
    } else {
        name.contains(needle)
    }
}

/// What one pass learned, before it becomes a report.
#[derive(Default)]
struct Walked {
    version: u32,
    aux: Vec<RdbAux>,
    databases: BTreeMap<u32, RdbDatabase>,
    types: Vec<RdbTypeCount>,
    expiry: RdbExpiry,
    keys: u64,
    largest: Vec<RdbKey>,
    unsupported: Vec<RdbUnsupported>,
    incomplete: Option<String>,
    /// Keys per object type code, in ascending code order.
    codes: BTreeMap<u8, u64>,
}

/// One key that was read, or the reason the walk cannot continue.
enum Step {
    /// The key, where its value sits in the file, and what the value decoded
    /// into.
    Key(Box<RdbKey>, (usize, usize), Decoded),
    Unsupported {
        key: String,
        type_code: u8,
        offset: u64,
        what: String,
    },
}

/// One entry a walk hands to its visitor.
struct Visited<'a> {
    key: &'a RdbKey,
    /// The value's own bytes, when the walk was asked for them.
    bytes: Option<&'a [u8]>,
    /// The object type code the file wrote in front of them.
    type_code: u8,
    /// The decoded value. Decoding is how the walk finds where the next key
    /// starts, so carrying it costs nothing; a visitor that only wants the
    /// record drops it.
    value: Decoded,
}

/// What a walk hands to its visitor, and whether to keep reading.
type KeyVisitor<'a> = dyn FnMut(Visited<'_>) -> bool + 'a;

/// Read every entry in the file, handing the keys over as they are found.
fn walk(
    path: &Path,
    data: &[u8],
    now_ms: i64,
    with_values: bool,
    on_key: &mut KeyVisitor<'_>,
    on_progress: &mut dyn FnMut(RdbProgress),
) -> Result<Walked, RdbError> {
    let version = version_of(path, data)?;
    let mut cursor = Cursor::new(data);
    cursor.seek(9)?;
    let total = data.len() as u64;

    let mut walked = Walked {
        version,
        ..Walked::default()
    };
    let mut db: u32 = 0;
    let mut expire: Option<i64> = None;
    let mut saw_end = false;

    while cursor.peek().is_some() {
        let start = cursor.pos();
        let type_code = cursor.byte()?;
        match type_code {
            EOF => {
                saw_end = true;
                break;
            }
            SELECTDB => {
                let number = cursor.count()?;
                db = u32::try_from(number)
                    .map_err(|_| RdbError::malformed(start, "a database number"))?;
            }
            RESIZEDB => {
                let _ = cursor.count()?;
                let _ = cursor.count()?;
            }
            AUX => {
                let name = text(&cursor.string()?);
                let value = text(&cursor.string()?);
                walked.aux.push(RdbAux { name, value });
            }
            EXPIRETIME_MS => {
                let at = cursor.u64_le()?;
                expire = Some(i64::try_from(at).unwrap_or(i64::MAX));
            }
            EXPIRETIME => {
                expire = Some(i64::from(cursor.u32_le()?) * 1000);
            }
            IDLE => {
                let _ = cursor.count()?;
            }
            FREQ => {
                let _ = cursor.byte()?;
            }
            FUNCTION2 => {
                let _ = cursor.string()?;
            }
            FUNCTION_PRE_GA => {
                walked.unsupported.push(RdbUnsupported {
                    db,
                    key: String::new(),
                    type_code,
                    offset: start,
                    reason: "a function written before the 7.0 format".to_string(),
                });
                walked.incomplete =
                    Some("stopped at a function library written before the 7.0 format".to_string());
                break;
            }
            MODULE_AUX => match value::skip_aux(&mut cursor) {
                Ok(()) => walked.unsupported.push(RdbUnsupported {
                    db,
                    key: String::new(),
                    type_code,
                    offset: start,
                    reason: "module auxiliary data".to_string(),
                }),
                Err(RdbError::Unsupported { what, .. }) => {
                    walked.unsupported.push(RdbUnsupported {
                        db,
                        key: String::new(),
                        type_code,
                        offset: start,
                        reason: what.clone(),
                    });
                    walked.incomplete = Some(format!("stopped at module auxiliary data: {what}"));
                    break;
                }
                Err(error) => return Err(error),
            },
            SLOT_INFO => {
                let _ = cursor.count()?;
                let _ = cursor.count()?;
                let _ = cursor.count()?;
            }
            _ if type_code <= NEWEST_TYPE => {
                match read_key(&mut cursor, type_code, start, db, expire)? {
                    Step::Key(key, (from, to), decoded) => {
                        note(&mut walked, &key, now_ms, type_code);
                        let bytes = if with_values {
                            data.get(from..to)
                        } else {
                            None
                        };
                        let keep_going = on_key(Visited {
                            key: &key,
                            bytes,
                            type_code,
                            value: decoded,
                        });
                        if walked.keys.is_multiple_of(PROGRESS_EVERY) {
                            on_progress(RdbProgress {
                                bytes: cursor.pos(),
                                total,
                                keys: walked.keys,
                            });
                        }
                        if !keep_going {
                            break;
                        }
                    }
                    Step::Unsupported {
                        key,
                        type_code,
                        offset,
                        what,
                    } => {
                        walked.unsupported.push(RdbUnsupported {
                            db,
                            key: key.clone(),
                            type_code,
                            offset,
                            reason: what.clone(),
                        });
                        walked.incomplete = Some(format!("stopped at {key} in db {db}: {what}"));
                        break;
                    }
                }
                expire = None;
            }
            _ => {
                if type_code >= 0x80 {
                    walked.unsupported.push(RdbUnsupported {
                        db,
                        key: String::new(),
                        type_code,
                        offset: start,
                        reason: format!("an opcode 0x{type_code:02x}"),
                    });
                    walked.incomplete =
                        Some(format!("stopped at an unknown opcode 0x{type_code:02x}"));
                    break;
                }
                return Err(RdbError::malformed(start, "a value type"));
            }
        }
    }

    if !saw_end && walked.incomplete.is_none() {
        walked.incomplete = Some("the file ends before its end marker".to_string());
    }
    walked.types.sort_by(|left, right| {
        right
            .keys
            .cmp(&left.keys)
            .then_with(|| left.key_type.as_str().cmp(right.key_type.as_str()))
    });
    on_progress(RdbProgress {
        bytes: cursor.pos(),
        total,
        keys: walked.keys,
    });
    Ok(walked)
}

/// Read one key's name and value, leaving the cursor at the next key.
fn read_key(
    cursor: &mut Cursor,
    type_code: u8,
    offset: u64,
    db: u32,
    expire: Option<i64>,
) -> Result<Step, RdbError> {
    let name = cursor.string()?;
    let (key, key_lossy) = text_lossy(&name);
    // What a `DUMP` would put after its version: the value's own bytes.
    let value_start = cursor.pos();
    let decoded = match value::decode(cursor, type_code, offset) {
        Ok(decoded) => decoded,
        Err(RdbError::Unsupported { what, .. }) => {
            return Ok(Step::Unsupported {
                key,
                type_code,
                offset,
                what,
            });
        }
        Err(error) => return Err(error),
    };
    let value_end = cursor.pos();
    let span = (
        usize::try_from(value_start).unwrap_or(usize::MAX),
        usize::try_from(value_end).unwrap_or(usize::MAX),
    );
    Ok(Step::Key(
        Box::new(RdbKey {
            db,
            key,
            key_lossy,
            key_type: value::key_type_of(type_code),
            encoding: value::encoding_of(type_code).to_string(),
            bytes: cursor.pos() - offset,
            elements: decoded.elements(),
            expire_at_ms: expire,
            offset,
        }),
        span,
        decoded,
    ))
}

/// What one walk handed over: the count it reached and whether it finished.
fn walked_out(keys: u64, kept_going: bool, walked: Walked) -> DumpWalk {
    DumpWalk {
        keys,
        complete: kept_going && walked.incomplete.is_none(),
        // A walk the caller cut short has no story of its own; the end-marker
        // complaint the parser raises on the way out is not the reason.
        stopped: if kept_going { walked.incomplete } else { None },
    }
}

fn note(walked: &mut Walked, key: &RdbKey, now_ms: i64, type_code: u8) {
    walked.keys += 1;
    *walked.codes.entry(type_code).or_insert(0) += 1;
    let database = walked.databases.entry(key.db).or_insert(RdbDatabase {
        db: key.db,
        keys: 0,
        expires: 0,
        bytes: 0,
    });
    database.keys += 1;
    database.bytes += key.bytes;
    match key.expire_at_ms {
        None => walked.expiry.none += 1,
        Some(at) => {
            database.expires += 1;
            bucket(&mut walked.expiry, at, now_ms);
        }
    }
    note_type(
        &mut walked.types,
        key.key_type,
        &key.encoding,
        key.bytes,
        key.elements,
    );
    note_largest(&mut walked.largest, key);
}

fn bucket(expiry: &mut RdbExpiry, at: i64, now_ms: i64) {
    if at <= now_ms {
        expiry.past += 1;
    } else if at - now_ms <= HOUR_MS {
        expiry.within_hour += 1;
    } else if at - now_ms <= DAY_MS {
        expiry.within_day += 1;
    } else {
        expiry.later += 1;
    }
}

fn note_type(
    types: &mut Vec<RdbTypeCount>,
    key_type: KeyType,
    encoding: &str,
    bytes: u64,
    elements: u64,
) {
    if let Some(entry) = types.iter_mut().find(|entry| entry.key_type == key_type) {
        entry.keys += 1;
        entry.bytes += bytes;
        entry.elements += elements;
        if !entry.encodings.iter().any(|known| known == encoding) {
            entry.encodings.push(encoding.to_string());
        }
        return;
    }
    types.push(RdbTypeCount {
        key_type,
        encodings: vec![encoding.to_string()],
        keys: 1,
        bytes,
        elements,
    });
}

fn note_largest(largest: &mut Vec<RdbKey>, key: &RdbKey) {
    if largest.len() == LARGEST
        && largest
            .last()
            .is_some_and(|smallest| smallest.bytes >= key.bytes)
    {
        return;
    }
    largest.push(key.clone());
    largest.sort_by_key(|key| std::cmp::Reverse(key.bytes));
    largest.truncate(LARGEST);
}

fn version_of(path: &Path, data: &[u8]) -> Result<u32, RdbError> {
    if data.len() < 9 || &data[..5] != b"REDIS" {
        return Err(RdbError::NotRdb {
            path: path.display().to_string(),
        });
    }
    let digits = &data[5..9];
    if !digits.iter().all(u8::is_ascii_digit) {
        return Err(RdbError::malformed(5, "the RDB version"));
    }
    let version = digits
        .iter()
        .fold(0u32, |total, digit| total * 10 + u32::from(*digit - b'0'));
    if version > NEWEST_VERSION {
        return Err(RdbError::Version {
            path: path.display().to_string(),
            version,
        });
    }
    Ok(version)
}

fn read_file(path: &Path, progress: &mut impl FnMut(RdbProgress)) -> Result<Vec<u8>, RdbError> {
    let mut file = File::open(path).map_err(|error| RdbError::io(path, error))?;
    let total = file
        .metadata()
        .map_err(|error| RdbError::io(path, error))?
        .len();
    if total > MAX_FILE_BYTES {
        return Err(RdbError::TooLarge {
            path: path.display().to_string(),
            bytes: total,
            limit: MAX_FILE_BYTES,
        });
    }

    let mut data = Vec::with_capacity(usize::try_from(total).unwrap_or(0));
    let mut buffer = vec![0u8; READ_CHUNK];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| RdbError::io(path, error))?;
        if read == 0 {
            break;
        }
        data.extend_from_slice(&buffer[..read]);
        progress(RdbProgress {
            bytes: data.len() as u64,
            total,
            keys: 0,
        });
    }
    Ok(data)
}

/// The window a page asks for: where it starts, where it ends, the inclusive
/// stop the callers read back, and whether anything is left over.
fn window(total: u64, start: u64, limit: u64) -> (u64, u64, u64, bool) {
    let begin = start.min(total);
    let take = if limit == 0 {
        DEFAULT_LIMIT
    } else {
        limit.min(MAX_ITEM_WINDOW)
    };
    let end = begin.saturating_add(take).min(total);
    (begin, end, begin + take - 1, end < total)
}

fn page_of(decoded: Decoded, start: u64, limit: u64) -> (ValuePage, bool) {
    match decoded {
        Decoded::String(bytes) => string_page(bytes, start, limit),
        Decoded::List(values) => {
            let total = values.len() as u64;
            let (begin, end, stop, truncated) = window(total, start, limit);
            let slice = &values[begin as usize..end as usize];
            let items = slice.iter().map(|value| text(value)).collect();
            let items_b64 = slice.iter().map(|value| BASE64.encode(value)).collect();
            (
                ValuePage::List {
                    start: begin as i64,
                    end: stop as i64,
                    total,
                    items,
                    items_b64,
                },
                truncated,
            )
        }
        Decoded::Set(values) => {
            let total = values.len() as u64;
            let (begin, end, stop, truncated) = window(total, start, limit);
            let slice = &values[begin as usize..end as usize];
            let items = slice.iter().map(|value| text(value)).collect();
            let items_b64 = slice.iter().map(|value| BASE64.encode(value)).collect();
            (
                ValuePage::Set {
                    start: begin as i64,
                    end: stop as i64,
                    total,
                    items,
                    items_b64,
                },
                truncated,
            )
        }
        Decoded::Hash(pairs) => {
            let total = pairs.len() as u64;
            let (begin, end, stop, truncated) = window(total, start, limit);
            let items = pairs[begin as usize..end as usize]
                .iter()
                .map(|(field, value)| HashEntry {
                    field: text(field),
                    value: text(value),
                    value_b64: Some(BASE64.encode(value)),
                })
                .collect();
            (
                ValuePage::Hash {
                    start: begin as i64,
                    end: stop as i64,
                    total,
                    items,
                },
                truncated,
            )
        }
        Decoded::ZSet(entries) => {
            let total = entries.len() as u64;
            let (begin, end, stop, truncated) = window(total, start, limit);
            let items = entries[begin as usize..end as usize]
                .iter()
                .map(|(member, score)| ZSetEntry {
                    member: text(member),
                    score: *score,
                    member_b64: Some(BASE64.encode(member)),
                })
                .collect();
            (
                ValuePage::ZSet {
                    start: begin as i64,
                    end: stop as i64,
                    total,
                    items,
                },
                truncated,
            )
        }
        Decoded::Stream(mut stream) => {
            stream.entries.sort_by_key(|entry| entry.id);
            let total = stream.entries.len() as u64;
            let (begin, end, _, truncated) = window(total, start, limit);
            let entries: Vec<StreamEntry> = stream.entries[begin as usize..end as usize]
                .iter()
                .map(|entry| StreamEntry {
                    id: format!("{}-{}", entry.id.0, entry.id.1),
                    fields: entry
                        .fields
                        .iter()
                        .map(|(field, value)| HashEntry {
                            field: text(field),
                            value: text(value),
                            value_b64: Some(BASE64.encode(value)),
                        })
                        .collect(),
                })
                .collect();
            let next_id = entries
                .last()
                .map(|entry| entry.id.clone())
                .unwrap_or_default();
            (ValuePage::Stream { entries, next_id }, truncated)
        }
        Decoded::Module => (ValuePage::Empty, false),
    }
}

fn string_page(bytes: Vec<u8>, start: u64, limit: u64) -> (ValuePage, bool) {
    let total = bytes.len() as u64;
    let take = if limit == 0 {
        DEFAULT_STRING_WINDOW
    } else {
        limit.min(MAX_STRING_WINDOW)
    };
    let begin = start.min(total);
    let mut end = begin.saturating_add(take).min(total);

    if let Ok(text) = std::str::from_utf8(&bytes) {
        // A window that cuts a character in half grows to the next boundary so
        // the panel never receives bytes it cannot decode.
        while end < total && !text.is_char_boundary(end as usize) {
            end += 1;
        }
        let data = text[begin as usize..end as usize].to_string();
        return (
            ValuePage::String {
                data,
                encoding: StringEncoding::Utf8,
                offset: begin,
                next_offset: end,
                total_bytes: total,
                data_b64: BASE64.encode(&bytes[begin as usize..end as usize]),
            },
            end < total,
        );
    }

    let window = &bytes[begin as usize..end as usize];
    let data = BASE64.encode(window);
    (
        ValuePage::String {
            data: data.clone(),
            encoding: StringEncoding::Base64,
            offset: begin,
            next_offset: end,
            total_bytes: total,
            data_b64: data,
        },
        end < total,
    )
}

fn text(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(text) => text.to_string(),
        Err(_) => String::from_utf8_lossy(raw).into_owned(),
    }
}

fn text_lossy(raw: &[u8]) -> (String, bool) {
    match std::str::from_utf8(raw) {
        Ok(text) => (text.to_string(), false),
        Err(_) => (String::from_utf8_lossy(raw).into_owned(), true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::restore::dump_payload;

    #[test]
    fn one_key_snapshot_decodes_back_to_its_value() {
        let mut value = vec![5u8];
        value.extend_from_slice(b"hello");
        let payload = dump_payload(0, &value, 11);
        assert_eq!(
            value_from_dump("demo:777", &payload).ok(),
            Some(ValueBundle::String(b"hello".to_vec()))
        );
    }
}
