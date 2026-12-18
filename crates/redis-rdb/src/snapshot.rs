//! One saved `DUMP` key as a tiny RDB file in memory.
//!
//! `RESTORE` stores a key as its type byte, the value's own bytes, the RDB
//! version that wrote it and a checksum. The offline reader wants the same
//! value inside a file: header, `SELECT`, a key name, then those value bytes.
//! Wrapping a snapshot this way lets the version panel use the very page
//! decoder the dump browser already uses, without writing to the live key.

use crate::error::RdbError;

/// Two bytes of version and eight of checksum follow a `DUMP` value.
const TRAILER: usize = 10;
const LONGEST_HEADER: u32 = 12;

/// Wrap one `DUMP` payload into an in-memory RDB holding just that key in
/// database 0.
pub fn rdb_from_dump(key: &str, payload: &[u8]) -> Result<Vec<u8>, RdbError> {
    rdb_from_dump_in_db(0, key, payload)
}

/// Wrap one `DUMP` payload into an in-memory RDB holding just that key in the
/// database it was saved from, so a reader filtering by database still finds
/// it on a number other than 0.
pub fn rdb_from_dump_in_db(db: u32, key: &str, payload: &[u8]) -> Result<Vec<u8>, RdbError> {
    if payload.len() <= TRAILER {
        return Err(RdbError::malformed(0, "a key snapshot with a value"));
    }
    let value_end = payload.len() - TRAILER;
    let version = u16::from_le_bytes([payload[value_end], payload[value_end + 1]]) as u32;
    if version == 0 || version > LONGEST_HEADER {
        return Err(RdbError::Version {
            path: "snapshot".into(),
            version,
        });
    }

    let mut out = Vec::with_capacity(payload.len() + key.len() + 24);
    out.extend_from_slice(b"REDIS");
    out.extend_from_slice(format!("{version:04}").as_bytes());
    out.push(0xfe); // SELECT the database the snapshot belongs to
    length(&mut out, u64::from(db));
    out.push(payload[0]); // the object type, before the key's name
    length(&mut out, key.len() as u64);
    out.extend_from_slice(key.as_bytes());
    out.extend_from_slice(&payload[1..value_end]);
    out.push(0xff); // EOF
    out.extend_from_slice(&[0u8; 8]);
    Ok(out)
}

/// The length spelling a key name takes in a dump.
fn length(out: &mut Vec<u8>, value: u64) {
    if value < 64 {
        out.push(value as u8);
    } else if value < 16_384 {
        out.push(0x40 | (value >> 8) as u8);
        out.push(value as u8);
    } else {
        out.push(0x80);
        out.extend_from_slice(&(value as u32).to_be_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::RdbIndex;
    use rediscat_sdk::{RdbKeyQuery, StringEncoding, ValuePage};

    fn string_dump(text: &[u8]) -> Vec<u8> {
        let mut payload = vec![0u8, text.len() as u8];
        payload.extend_from_slice(text);
        payload.extend_from_slice(&9u16.to_le_bytes());
        payload.extend_from_slice(&[0u8; 8]);
        payload
    }

    #[test]
    fn a_saved_string_opens_in_the_same_page_reader() {
        let wrapped = rdb_from_dump("demo", &string_dump(b"token")).expect("wrap");
        let index = RdbIndex::from_bytes(wrapped, 0).expect("open");
        let found = index.key_page(&RdbKeyQuery {
            search: Some("demo".into()),
            case_insensitive: false,
            limit: 1,
            ..RdbKeyQuery::default()
        });
        assert_eq!(found.total, 1);
        let value = index.value(found.items[0].offset, 0, 0).expect("value");
        match value.page {
            ValuePage::String {
                data,
                encoding,
                total_bytes,
                ..
            } => {
                assert_eq!(data, "token");
                assert_eq!(encoding, StringEncoding::Utf8);
                assert_eq!(total_bytes, 5);
            }
            other => panic!("expected a string page, got {other:?}"),
        }
    }

    #[test]
    fn a_truncated_snapshot_is_refused() {
        assert!(rdb_from_dump("k", &[0u8, 3]).is_err());
    }

    #[test]
    fn a_snapshot_keeps_its_database_number() {
        let payload = string_dump(b"token");
        for db in [0u8, 1, 2, 63, 64, 200, 255] {
            let wrapped = rdb_from_dump_in_db(u32::from(db), "demo", &payload).expect("wrap");
            let index = RdbIndex::from_bytes(wrapped, 0).expect("open");
            let query = |database: u32| RdbKeyQuery {
                db: Some(database),
                search: Some("demo".into()),
                case_insensitive: false,
                limit: 1,
                ..RdbKeyQuery::default()
            };
            assert_eq!(index.key_page(&query(u32::from(db))).total, 1, "db {db}");
            assert_eq!(
                index.key_page(&query(u32::from(db) + 1)).total,
                0,
                "db {db}"
            );
        }
    }

    #[test]
    fn the_plain_wrapper_still_places_a_key_in_database_zero() {
        let wrapped = rdb_from_dump("demo", &string_dump(b"token")).expect("wrap");
        let index = RdbIndex::from_bytes(wrapped, 0).expect("open");
        let query = |database: u32| RdbKeyQuery {
            db: Some(database),
            search: Some("demo".into()),
            case_insensitive: false,
            limit: 1,
            ..RdbKeyQuery::default()
        };
        assert_eq!(index.key_page(&query(0)).total, 1);
        assert_eq!(index.key_page(&query(1)).total, 0);
    }
}
