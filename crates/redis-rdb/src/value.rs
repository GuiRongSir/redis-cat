//! One value, decoded by the encoding the file says it was written with.

use rediscat_sdk::{KeyType, ValueBundle};

use crate::error::RdbError;
use crate::reader::{Cursor, Pairs};
use crate::stream::{self, StreamContents};
use crate::{intset, listpack, ziplist, zipmap};

/// A decoded value, before it is turned into the page the panel draws.
pub(crate) enum Decoded {
    String(Vec<u8>),
    List(Vec<Vec<u8>>),
    Set(Vec<Vec<u8>>),
    Hash(Pairs),
    ZSet(Vec<(Vec<u8>, f64)>),
    Stream(StreamContents),
    /// A module's own encoding, walked but not interpreted.
    Module,
}

impl Decoded {
    pub(crate) fn elements(&self) -> u64 {
        match self {
            Self::String(bytes) => bytes.len() as u64,
            Self::List(values) | Self::Set(values) => values.len() as u64,
            Self::Hash(pairs) => pairs.len() as u64,
            Self::ZSet(entries) => entries.len() as u64,
            Self::Stream(stream) => stream.length,
            Self::Module => 0,
        }
    }

    /// The same value in the shape a rebuild writes with: raw bytes kept as
    /// bytes, and a stream's ids spelled the way `XADD` takes them.
    pub(crate) fn into_bundle(self) -> ValueBundle {
        match self {
            Self::String(bytes) => ValueBundle::String(bytes),
            Self::List(values) => ValueBundle::List(values),
            Self::Set(values) => ValueBundle::Set(values),
            Self::Hash(pairs) => ValueBundle::Hash(pairs),
            Self::ZSet(entries) => ValueBundle::ZSet(entries),
            Self::Stream(stream) => ValueBundle::Stream {
                entries: stream
                    .entries
                    .into_iter()
                    .map(|entry| {
                        let id = format!("{}-{}", entry.id.0, entry.id.1);
                        (id, entry.fields)
                    })
                    .collect(),
                length: stream.length,
            },
            Self::Module => ValueBundle::Module,
        }
    }
}

/// The Redis-facing type of a stored value, including the pseudo-types the
/// panel already understands.
pub fn key_type_of(type_code: u8) -> KeyType {
    match type_code {
        0 => KeyType::String,
        1 | 10 | 14 | 18 => KeyType::List,
        2 | 11 | 20 => KeyType::Set,
        3 | 5 | 12 | 17 => KeyType::ZSet,
        4 | 9 | 13 | 16 | 22..=25 => KeyType::Hash,
        15 | 19 | 21 => KeyType::Stream,
        _ => KeyType::Module,
    }
}

/// The encoding name a dump carries, which is the closest thing to `OBJECT
/// ENCODING` a file can offer.
pub fn encoding_of(type_code: u8) -> &'static str {
    match type_code {
        0 => "string",
        1 => "linkedlist",
        2 | 4 => "hashtable",
        3 | 5 => "skiplist",
        6 | 7 => "module",
        9 => "zipmap",
        10 | 12 | 13 => "ziplist",
        11 => "intset",
        14 => "quicklist",
        15 => "listpacks",
        16 | 17 => "listpack",
        18 => "quicklist2",
        19 => "listpacks2",
        20 => "listpack",
        21 => "listpacks3",
        22 => "hashtable-fieldexpire",
        23 => "listpack-fieldexpire",
        24 => "hashtable-fieldexpire",
        25 => "listpack-fieldexpire",
        _ => "unknown",
    }
}

/// Whether a value written with this code can be decoded and written again with
/// ordinary commands. A module has no commands to speak of, a hash with
/// per-field expiry has no way to carry the expiries, and an encoding this
/// reader predates has no bytes it can read — for those the payload is the only
/// way across.
pub fn rebuildable(type_code: u8) -> bool {
    matches!(type_code, 0..=5 | 9..=21)
}

pub(crate) fn decode(cursor: &mut Cursor, type_code: u8, base: u64) -> Result<Decoded, RdbError> {
    match type_code {
        0 => Ok(Decoded::String(cursor.string()?)),
        1 => Ok(Decoded::List(strings(cursor)?)),
        2 => Ok(Decoded::Set(strings(cursor)?)),
        3 => {
            let count = cursor.count()?;
            let mut entries = Vec::new();
            for _ in 0..count {
                let member = cursor.string()?;
                let score = parse_score(&cursor.string()?, base)?;
                entries.push((member, score));
            }
            Ok(Decoded::ZSet(entries))
        }
        4 => Ok(Decoded::Hash(pairs(cursor)?)),
        5 => {
            let count = cursor.count()?;
            let mut entries = Vec::new();
            for _ in 0..count {
                let member = cursor.string()?;
                let raw = cursor.bytes(8)?;
                let score = f64::from_le_bytes([
                    raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
                ]);
                entries.push((member, score));
            }
            Ok(Decoded::ZSet(entries))
        }
        6 => Err(RdbError::unsupported(
            cursor.pos(),
            "a module written before the 7.0 encoding",
        )),
        7 => {
            skip_module(cursor)?;
            Ok(Decoded::Module)
        }
        9 => {
            let payload = cursor.string()?;
            zipmap::decode(&payload, base).map(Decoded::Hash)
        }
        10 => {
            let payload = cursor.string()?;
            ziplist::decode(&payload, base).map(Decoded::List)
        }
        11 => {
            let payload = cursor.string()?;
            intset::decode(&payload, base).map(Decoded::Set)
        }
        12 => {
            let payload = cursor.string()?;
            zset_from_pairs(ziplist::decode(&payload, base)?, base)
        }
        13 => {
            let payload = cursor.string()?;
            hash_from_pairs(ziplist::decode(&payload, base)?, base)
        }
        14 => {
            let nodes = cursor.count()?;
            let mut values = Vec::new();
            for _ in 0..nodes {
                let node = cursor.string()?;
                values.extend(ziplist::decode(&node, base)?);
            }
            Ok(Decoded::List(values))
        }
        15 | 19 | 21 => stream::decode(cursor, type_code).map(Decoded::Stream),
        16 => {
            let payload = cursor.string()?;
            hash_from_pairs(listpack::decode(&payload, base)?, base)
        }
        17 => {
            let payload = cursor.string()?;
            zset_from_pairs(listpack::decode(&payload, base)?, base)
        }
        18 => {
            let nodes = cursor.count()?;
            let mut values = Vec::new();
            for _ in 0..nodes {
                let container = cursor.count()?;
                let payload = cursor.string()?;
                match container {
                    1 => values.push(payload),
                    2 => values.extend(listpack::decode(&payload, base)?),
                    other => {
                        return Err(RdbError::malformed(
                            base,
                            if other == 0 {
                                "a quicklist2 container code"
                            } else {
                                "a quicklist2 node"
                            },
                        ));
                    }
                }
            }
            Ok(Decoded::List(values))
        }
        20 => {
            let payload = cursor.string()?;
            listpack::decode(&payload, base).map(Decoded::Set)
        }
        22..=25 => Err(RdbError::unsupported(
            cursor.pos(),
            "a hash with per-field expiry",
        )),
        other => Err(RdbError::unsupported(
            cursor.pos(),
            format!("RDB type {other}"),
        )),
    }
}

fn strings(cursor: &mut Cursor) -> Result<Vec<Vec<u8>>, RdbError> {
    let count = cursor.count()?;
    let mut values = Vec::new();
    for _ in 0..count {
        values.push(cursor.string()?);
    }
    Ok(values)
}

fn pairs(cursor: &mut Cursor) -> Result<Pairs, RdbError> {
    let count = cursor.count()?;
    let mut values = Vec::new();
    for _ in 0..count {
        let field = cursor.string()?;
        let value = cursor.string()?;
        values.push((field, value));
    }
    Ok(values)
}

/// A packed set of member/score pairs, in twos.
fn zset_from_pairs(values: Vec<Vec<u8>>, base: u64) -> Result<Decoded, RdbError> {
    if !values.len().is_multiple_of(2) {
        return Err(RdbError::malformed(
            base,
            "a sorted set with an odd member count",
        ));
    }
    let mut entries = Vec::with_capacity(values.len() / 2);
    let mut iter = values.into_iter();
    while let (Some(member), Some(score)) = (iter.next(), iter.next()) {
        entries.push((member, parse_score(&score, base)?));
    }
    Ok(Decoded::ZSet(entries))
}

fn hash_from_pairs(values: Vec<Vec<u8>>, base: u64) -> Result<Decoded, RdbError> {
    if !values.len().is_multiple_of(2) {
        return Err(RdbError::malformed(base, "a hash with an odd field count"));
    }
    let mut pairs = Vec::with_capacity(values.len() / 2);
    let mut iter = values.into_iter();
    while let (Some(field), Some(value)) = (iter.next(), iter.next()) {
        pairs.push((field, value));
    }
    Ok(Decoded::Hash(pairs))
}

/// A score is written as text in the older encodings, and text is also how a
/// listpack holds it, so one parser covers both.
fn parse_score(raw: &[u8], base: u64) -> Result<f64, RdbError> {
    std::str::from_utf8(raw)
        .ok()
        .and_then(|text| text.parse().ok())
        .ok_or(RdbError::malformed(base, "a sorted set score"))
}

/// Module auxiliary data sits outside the keyspace, but its payload is written
/// with the same opcode stream a module value uses: module id, when it applies,
/// then the opcodes.
pub(crate) fn skip_aux(cursor: &mut Cursor) -> Result<(), RdbError> {
    let _module_id = cursor.count()?;
    let _when_opcode = cursor.count()?;
    let _when = cursor.count()?;
    skip_opcodes(cursor)
}

/// A module value is a stream of opcodes this reader does not interpret, but
/// it can be walked: each opcode says how much of it there is, and `0` ends it.
fn skip_module(cursor: &mut Cursor) -> Result<(), RdbError> {
    let _module_id = cursor.count()?;
    skip_opcodes(cursor)
}

fn skip_opcodes(cursor: &mut Cursor) -> Result<(), RdbError> {
    loop {
        let opcode = cursor.count()?;
        match opcode {
            // EOF, then the integer and double payloads the module wrote.
            0 => break,
            1 | 2 => {
                let _ = cursor.count()?;
            }
            3 => {
                let _ = cursor.bytes(8)?;
            }
            4 => {
                let _ = cursor.string()?;
            }
            5 => {
                let _ = cursor.bytes(4)?;
            }
            other => {
                return Err(RdbError::unsupported(
                    cursor.pos(),
                    format!("a module opcode {other}"),
                ));
            }
        }
    }
    Ok(())
}
