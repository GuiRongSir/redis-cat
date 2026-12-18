//! The reader against a dump a real server wrote.
//!
//! The offline reader never opens a socket, so the only honest way to check its
//! decoding is to hand it a file Redis itself produced. `scripts/test-rdb.sh`
//! seeds a throwaway instance (port 6394), asks it to `SAVE`, and points
//! `REDISCAT_RDB_PATH` at the result:
//!
//! ```text
//! ./scripts/test-rdb.sh test
//! ```
//!
//! The suite is ignored by default, like the other live suites.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use redis_rdb::{ExportFormat, RdbIndex};
use rediscat_sdk::{KeyType, RdbKeyQuery, ValuePage};

fn dump_path() -> Option<PathBuf> {
    match std::env::var("REDISCAT_RDB_PATH") {
        Ok(path) if !path.is_empty() => Some(PathBuf::from(path)),
        _ => {
            eprintln!(
                "skipping: set REDISCAT_RDB_PATH, or run ./scripts/test-rdb.sh test to write one"
            );
            None
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("a clock after 1970")
        .as_millis() as i64
}

fn key_named(index: &RdbIndex, name: &str) -> rediscat_sdk::RdbKey {
    index
        .key_page(&RdbKeyQuery {
            search: Some(name.to_string()),
            ..RdbKeyQuery::default()
        })
        .items
        .into_iter()
        .find(|key| key.key == name)
        .unwrap_or_else(|| panic!("{name} is not in the dump"))
}

#[test]
#[ignore = "needs a dump from scripts/test-rdb.sh in REDISCAT_RDB_PATH"]
fn a_real_dump_reads_back_whole() {
    let Some(path) = dump_path() else {
        return;
    };
    let index = RdbIndex::open(&path, now_ms()).expect("the dump opens");
    let report = index.report();

    assert!(report.version >= 9, "RDB version {}", report.version);
    assert_eq!(report.keys, 13, "the fixture writes thirteen keys");
    assert!(report.unsupported.is_empty());
    assert_eq!(report.incomplete, None);
    assert!(!report.truncated);
    assert_eq!(
        report.expiry.within_hour, 1,
        "one key expires in half an hour"
    );
    assert_eq!(report.expiry.none, 12);

    let db0 = report
        .databases
        .iter()
        .find(|database| database.db == 0)
        .expect("db 0 is in the dump");
    assert_eq!(db0.keys, 12);
    assert!(report.databases.iter().any(|database| database.db == 2));

    let hash = report
        .types
        .iter()
        .find(|entry| entry.key_type == KeyType::Hash)
        .expect("hashes are in the dump");
    assert_eq!(hash.keys, 2);
    assert!(hash.elements >= 602);
}

#[test]
#[ignore = "needs a dump from scripts/test-rdb.sh in REDISCAT_RDB_PATH"]
fn every_key_decodes_without_a_complaint() {
    let Some(path) = dump_path() else {
        return;
    };
    let index = RdbIndex::open(&path, now_ms()).expect("the dump opens");
    let page = index.key_page(&RdbKeyQuery::default());
    assert_eq!(page.total, page.items.len() as u64);
    for key in &page.items {
        index
            .value(key.offset, 0, 1_000)
            .unwrap_or_else(|error| panic!("{} did not decode: {error}", key.key));
    }
}

#[test]
#[ignore = "needs a dump from scripts/test-rdb.sh in REDISCAT_RDB_PATH"]
fn the_encodings_a_server_chooses_all_decode() {
    let Some(path) = dump_path() else {
        return;
    };
    let index = RdbIndex::open(&path, now_ms()).expect("the dump opens");

    // Small string, large LZF-compressed string, and an integer kept inline.
    let string = key_named(&index, "rdb:string");
    assert_eq!(string.key_type, KeyType::String);
    match index.value(string.offset, 0, 0).unwrap().page {
        ValuePage::String { data, .. } => assert_eq!(data, "hello"),
        other => panic!("expected a string page, got {other:?}"),
    }

    let lzf = key_named(&index, "rdb:lzf");
    assert_eq!(lzf.elements, 2_000);
    match index.value(lzf.offset, 0, 0).unwrap().page {
        ValuePage::String { data, .. } => assert_eq!(data, "ab".repeat(1_000)),
        other => panic!("expected a string page, got {other:?}"),
    }

    let integer = key_named(&index, "rdb:int");
    match index.value(integer.offset, 0, 0).unwrap().page {
        ValuePage::String { data, .. } => assert_eq!(data, "42"),
        other => panic!("expected a string page, got {other:?}"),
    }

    // The same type at both ends of its encoding range.
    let small_hash = key_named(&index, "rdb:hash:small");
    assert!(
        matches!(small_hash.encoding.as_str(), "ziplist" | "listpack"),
        "{}",
        small_hash.encoding
    );
    match index.value(small_hash.offset, 0, 0).unwrap().page {
        ValuePage::Hash { items, total, .. } => {
            assert_eq!(total, 2);
            assert!(
                items
                    .iter()
                    .any(|item| item.field == "f1" && item.value == "v1")
            );
        }
        other => panic!("expected a hash page, got {other:?}"),
    }

    let big_hash = key_named(&index, "rdb:hash:big");
    assert_eq!(big_hash.encoding, "hashtable");
    match index.value(big_hash.offset, 0, 1_000).unwrap().page {
        ValuePage::Hash { items, total, .. } => {
            assert_eq!(total, 600);
            assert!(
                items
                    .iter()
                    .any(|item| item.field == "field600" && item.value == "value600")
            );
        }
        other => panic!("expected a hash page, got {other:?}"),
    }

    let list = key_named(&index, "rdb:list");
    assert!(list.encoding.starts_with("quicklist"), "{}", list.encoding);
    match index.value(list.offset, 0, 1_000).unwrap().page {
        ValuePage::List { items, total, .. } => {
            assert_eq!(total, 300);
            assert_eq!(items.first().map(String::as_str), Some("item1"));
            assert_eq!(items.last().map(String::as_str), Some("item300"));
        }
        other => panic!("expected a list page, got {other:?}"),
    }

    let integers = key_named(&index, "rdb:set:int");
    assert_eq!(integers.encoding, "intset");
    match index.value(integers.offset, 0, 0).unwrap().page {
        ValuePage::Set { items, .. } => assert_eq!(items, vec!["1", "2", "3"]),
        other => panic!("expected a set page, got {other:?}"),
    }

    let members = key_named(&index, "rdb:set:big");
    assert_eq!(members.encoding, "hashtable");
    let page = index.value(members.offset, 0, 1_000).unwrap();
    match page.page {
        ValuePage::Set { items, total, .. } => {
            assert_eq!(total, 200);
            assert!(items.iter().any(|item| item == "member7"));
        }
        other => panic!("expected a set page, got {other:?}"),
    }

    let small_zset = key_named(&index, "rdb:zset:small");
    assert!(
        matches!(small_zset.encoding.as_str(), "ziplist" | "listpack"),
        "{}",
        small_zset.encoding
    );
    match index.value(small_zset.offset, 0, 0).unwrap().page {
        ValuePage::ZSet { items, total, .. } => {
            assert_eq!(total, 2);
            let ada = items.iter().find(|item| item.member == "ada").unwrap();
            assert_eq!(ada.score, 1.5);
        }
        other => panic!("expected a sorted set page, got {other:?}"),
    }

    let big_zset = key_named(&index, "rdb:zset:big");
    assert_eq!(big_zset.encoding, "skiplist");
    match index.value(big_zset.offset, 0, 1_000).unwrap().page {
        ValuePage::ZSet { items, total, .. } => {
            assert_eq!(total, 600);
            let member = items
                .iter()
                .find(|item| item.member == "member600")
                .unwrap();
            assert_eq!(member.score, 600.0);
        }
        other => panic!("expected a sorted set page, got {other:?}"),
    }

    // A stream with a consumer group: the entries are shown, the group state is
    // walked past so the next key still lands on its own type byte.
    let stream = key_named(&index, "rdb:stream");
    assert!(
        stream.encoding.starts_with("listpacks"),
        "{}",
        stream.encoding
    );
    match index.value(stream.offset, 0, 1_000).unwrap().page {
        ValuePage::Stream { entries, .. } => {
            assert_eq!(entries.len(), 2);
            assert!(entries.iter().all(|entry| entry.fields.len() == 1));
            assert_eq!(entries[0].fields[0].field, "name");
            assert_eq!(entries[0].fields[0].value, "ada");
            assert_eq!(entries[1].fields[0].value, "bob");
        }
        other => panic!("expected a stream page, got {other:?}"),
    }
}

#[test]
#[ignore = "needs a dump from scripts/test-rdb.sh in REDISCAT_RDB_PATH"]
fn the_export_matches_the_index() {
    let Some(path) = dump_path() else {
        return;
    };
    let index = RdbIndex::open(&path, now_ms()).expect("the dump opens");
    let destination = path.with_extension("ndjson");
    let written = index
        .export(ExportFormat::Ndjson, &destination)
        .expect("the export writes");
    assert_eq!(written, index.report().keys);

    let body = std::fs::read_to_string(&destination).expect("the export is readable");
    let lines: Vec<&str> = body.lines().collect();
    assert_eq!(lines.len() as u64, written);
    let first: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
    assert!(first.get("key").is_some());
    assert!(first.get("type").is_some());
    let _ = std::fs::remove_file(&destination);
}
