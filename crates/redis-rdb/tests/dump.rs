//! What a dump written by hand should read back as.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use redis_rdb::{ExportFormat, RdbError, RdbIndex};
use rediscat_sdk::{KeyType, RdbKeyQuery, RdbTreeQuery, StringEncoding, ValuePage};

/// A dump on disk that removes itself once the test is done with it.
struct Scratch {
    path: PathBuf,
}

impl Scratch {
    fn new(name: &str, bytes: &[u8]) -> Self {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("rediscat-rdb-{}-{id}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{name}.rdb"));
        std::fs::write(&path, bytes).unwrap();
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn beside(&self, name: &str) -> PathBuf {
        self.path.parent().unwrap().join(name)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(self.path.parent().unwrap());
    }
}

static NEXT: AtomicU32 = AtomicU32::new(0);

/// A fixed moment the expiry buckets are measured against.
const NOW: i64 = 1_700_000_000_000;

fn header(version: u32) -> Vec<u8> {
    let mut out = b"REDIS".to_vec();
    out.extend_from_slice(format!("{version:04}").as_bytes());
    out
}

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

fn text(out: &mut Vec<u8>, value: &[u8]) {
    length(out, value.len() as u64);
    out.extend_from_slice(value);
}

fn small_int(out: &mut Vec<u8>, value: i8) {
    out.push(0xc0);
    out.push(value as u8);
}

fn aux(out: &mut Vec<u8>, name: &str, value: &str) {
    out.push(0xfa);
    text(out, name.as_bytes());
    text(out, value.as_bytes());
}

fn select(out: &mut Vec<u8>, db: u64) {
    out.push(0xfe);
    length(out, db);
}

fn resize(out: &mut Vec<u8>, keys: u64, expires: u64) {
    out.push(0xfb);
    length(out, keys);
    length(out, expires);
}

fn expires_at(out: &mut Vec<u8>, at: i64) {
    out.push(0xfc);
    out.extend_from_slice(&(at as u64).to_le_bytes());
}

fn key(out: &mut Vec<u8>, type_code: u8, name: &str) {
    out.push(type_code);
    text(out, name.as_bytes());
}

fn end(out: &mut Vec<u8>) {
    out.push(0xff);
    out.extend_from_slice(&[0u8; 8]);
}

/// One listpack entry, and the back-length that follows it.
fn packed(entry: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    if entry.len() < 64 {
        out.push(0x80 | entry.len() as u8);
    } else if entry.len() < 4096 {
        out.push(0xe0 | (entry.len() >> 8) as u8);
        out.push(entry.len() as u8);
    } else {
        out.push(0xf0);
        out.extend_from_slice(&(entry.len() as u32).to_le_bytes());
    }
    out.extend_from_slice(entry);

    let mut left = out.len();
    loop {
        let byte = (left & 0x7f) as u8;
        left >>= 7;
        if left == 0 {
            out.push(byte);
            break;
        }
        out.push(byte | 0x80);
    }
    out
}

fn listpack(entries: &[&[u8]]) -> Vec<u8> {
    let mut body = Vec::new();
    for entry in entries {
        body.extend_from_slice(&packed(entry));
    }
    let total = 6 + body.len() + 1;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&(total as u32).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&body);
    out.push(0xff);
    out
}

fn intset(members: &[i16]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&(members.len() as u32).to_le_bytes());
    for member in members {
        out.extend_from_slice(&member.to_le_bytes());
    }
    out
}

/// A dump with one key of every encoding this reader decodes, across two
/// databases, one of them expiring soon after `NOW`.
fn sample() -> Vec<u8> {
    let mut out = header(9);
    aux(&mut out, "redis-ver", "7.2.0");
    aux(&mut out, "redis-bits", "64");

    select(&mut out, 0);
    resize(&mut out, 4, 1);
    expires_at(&mut out, NOW + 30 * 60_000);
    key(&mut out, 0, "session");
    text(&mut out, b"token-42");

    key(&mut out, 0, "answer");
    small_int(&mut out, 42);

    key(&mut out, 16, "user:1");
    text(&mut out, &listpack(&[b"name", b"Ada", b"role", b"admin"]));

    key(&mut out, 17, "scores");
    text(&mut out, &listpack(&[b"ada", b"9.5", b"bob", b"7"]));

    select(&mut out, 1);
    key(&mut out, 18, "queue");
    length(&mut out, 2);
    length(&mut out, 1);
    text(&mut out, b"first");
    length(&mut out, 2);
    text(&mut out, &listpack(&[b"second", b"third"]));

    key(&mut out, 11, "ports");
    text(&mut out, &intset(&[6379, 6380]));

    end(&mut out);
    out
}

fn open(bytes: &[u8]) -> (Scratch, RdbIndex) {
    let scratch = Scratch::new("dump", bytes);
    let index = RdbIndex::open(scratch.path(), NOW).unwrap();
    (scratch, index)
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
fn a_dump_reads_back_with_its_totals() {
    let (_scratch, index) = open(&sample());
    let report = index.report();

    assert_eq!(report.version, 9);
    assert_eq!(report.keys, 6);
    assert_eq!(report.aux.len(), 2);
    assert_eq!(report.databases.len(), 2);
    assert_eq!(report.databases[0].db, 0);
    assert_eq!(report.databases[0].keys, 4);
    assert_eq!(report.databases[0].expires, 1);
    assert_eq!(report.databases[1].db, 1);
    assert_eq!(report.databases[1].keys, 2);
    assert_eq!(report.expiry.within_hour, 1);
    assert_eq!(report.expiry.none, 5);
    assert_eq!(report.largest.len(), 6);
    assert!(!report.truncated);
    assert_eq!(report.incomplete, None);
    assert!(report.unsupported.is_empty());

    let strings = report
        .types
        .iter()
        .find(|entry| entry.key_type == KeyType::String)
        .unwrap();
    assert_eq!(strings.keys, 2);
    assert_eq!(strings.encodings, vec!["string".to_string()]);

    let hash = report
        .types
        .iter()
        .find(|entry| entry.key_type == KeyType::Hash)
        .unwrap();
    assert_eq!(hash.encodings, vec!["listpack".to_string()]);
    assert_eq!(hash.elements, 2);

    let mut sizes: Vec<u64> = report.largest.iter().map(|key| key.bytes).collect();
    sizes.sort_unstable_by(|left, right| right.cmp(left));
    let reported: Vec<u64> = report.largest.iter().map(|key| key.bytes).collect();
    assert_eq!(reported, sizes);
}

/// `RESTORE` reads a payload's first byte as the object type. A copy that starts
/// at the value bytes instead is decoded as whatever type that byte happens to
/// spell — a length prefix reads as a stream — and refused as bad data.
#[test]
fn a_restore_payload_leads_with_the_object_type() {
    let (_scratch, index) = open(&sample());
    let mut handed = Vec::new();
    index
        .dump_entries(|entry| {
            handed.push((entry.key, entry.payload));
            true
        })
        .unwrap();

    let payload_of = |name: &str| {
        handed
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, payload)| payload.clone())
            .unwrap_or_else(|| panic!("{name} was not handed over"))
    };

    // A string: the type byte, its length prefix and text, the version, the
    // checksum.
    let session = payload_of("session");
    assert_eq!(session.len(), 1 + 9 + 2 + 8);
    assert_eq!(&session[..10], b"\x00\x08token-42");
    assert_eq!(&session[10..12], &9u16.to_le_bytes());

    // The encodings a 6.2 receiver only knows by their type byte.
    assert_eq!(payload_of("user:1")[0], 16);
    assert_eq!(payload_of("scores")[0], 17);
    assert_eq!(payload_of("queue")[0], 18);
    assert_eq!(payload_of("ports")[0], 11);
}

#[test]
fn every_encoding_decodes_into_its_page() {
    let (_scratch, index) = open(&sample());

    let session = key_named(&index, "session");
    assert_eq!(session.key_type, KeyType::String);
    assert_eq!(session.encoding, "string");
    assert!(session.expire_at_ms.is_some());
    match index.value(session.offset, 0, 0).unwrap().page {
        ValuePage::String {
            data,
            encoding,
            total_bytes,
            ..
        } => {
            assert_eq!(data, "token-42");
            assert_eq!(encoding, StringEncoding::Utf8);
            assert_eq!(total_bytes, 8);
        }
        other => panic!("expected a string page, got {other:?}"),
    }

    // A small integer is stored inline and still reads back as text.
    let answer = key_named(&index, "answer");
    assert_eq!(answer.elements, 2);
    match index.value(answer.offset, 0, 0).unwrap().page {
        ValuePage::String { data, .. } => assert_eq!(data, "42"),
        other => panic!("expected a string page, got {other:?}"),
    }

    let user = key_named(&index, "user:1");
    match index.value(user.offset, 0, 0).unwrap().page {
        ValuePage::Hash { items, total, .. } => {
            assert_eq!(total, 2);
            assert_eq!(items[0].field, "name");
            assert_eq!(items[0].value, "Ada");
            assert_eq!(items[1].field, "role");
        }
        other => panic!("expected a hash page, got {other:?}"),
    }

    let scores = key_named(&index, "scores");
    match index.value(scores.offset, 0, 0).unwrap().page {
        ValuePage::ZSet { items, .. } => {
            assert_eq!(items[0].member, "ada");
            assert_eq!(items[0].score, 9.5);
            assert_eq!(items[1].score, 7.0);
        }
        other => panic!("expected a sorted set page, got {other:?}"),
    }

    let queue = key_named(&index, "queue");
    assert_eq!(queue.encoding, "quicklist2");
    match index.value(queue.offset, 0, 0).unwrap().page {
        ValuePage::List { items, total, .. } => {
            assert_eq!(total, 3);
            assert_eq!(items, vec!["first", "second", "third"]);
        }
        other => panic!("expected a list page, got {other:?}"),
    }

    let ports = key_named(&index, "ports");
    assert_eq!(ports.encoding, "intset");
    match index.value(ports.offset, 0, 0).unwrap().page {
        ValuePage::Set { items, .. } => assert_eq!(items, vec!["6379", "6380"]),
        other => panic!("expected a set page, got {other:?}"),
    }
}

#[test]
fn the_key_page_filters_and_counts() {
    let (_scratch, index) = open(&sample());

    let all = index.key_page(&RdbKeyQuery::default());
    assert_eq!(all.total, 6);
    assert_eq!(all.items.len(), 6);
    let names: Vec<&str> = all.items.iter().map(|key| key.key.as_str()).collect();
    assert_eq!(
        names,
        vec!["answer", "scores", "session", "user:1", "ports", "queue"]
    );

    let first_db = index.key_page(&RdbKeyQuery {
        db: Some(0),
        ..RdbKeyQuery::default()
    });
    assert_eq!(first_db.total, 4);

    let found = index.key_page(&RdbKeyQuery {
        search: Some("SESSION".to_string()),
        ..RdbKeyQuery::default()
    });
    assert_eq!(found.total, 1);
    assert_eq!(found.items[0].key, "session");

    let exact_case = index.key_page(&RdbKeyQuery {
        search: Some("SESSION".to_string()),
        case_insensitive: false,
        ..RdbKeyQuery::default()
    });
    assert_eq!(exact_case.total, 0);

    let sets = index.key_page(&RdbKeyQuery {
        key_type: Some(KeyType::Set),
        ..RdbKeyQuery::default()
    });
    assert_eq!(sets.total, 1);
    assert_eq!(sets.items[0].key, "ports");

    let second_page = index.key_page(&RdbKeyQuery {
        offset: 4,
        limit: 2,
        ..RdbKeyQuery::default()
    });
    assert_eq!(second_page.total, 6);
    assert_eq!(second_page.items.len(), 2);
    assert_eq!(second_page.items[0].key, "ports");
}

#[test]
fn a_window_pages_a_string_and_a_collection() {
    let mut out = header(9);
    select(&mut out, 0);
    key(&mut out, 0, "letters");
    text(&mut out, b"abcdefghij");
    key(&mut out, 0, "raw");
    text(&mut out, &[0xff, 0x00, 0x01]);
    key(&mut out, 16, "pair");
    text(
        &mut out,
        &listpack(&[b"a", b"1", b"b", b"2", b"c", b"3", b"d", b"4", b"e", b"5"]),
    );
    end(&mut out);

    let (_scratch, index) = open(&out);

    let letters = key_named(&index, "letters");
    match index.value(letters.offset, 2, 3).unwrap().page {
        ValuePage::String {
            data,
            offset,
            next_offset,
            total_bytes,
            ..
        } => {
            assert_eq!(data, "cde");
            assert_eq!(offset, 2);
            assert_eq!(next_offset, 5);
            assert_eq!(total_bytes, 10);
        }
        other => panic!("expected a string page, got {other:?}"),
    }
    assert!(index.value(letters.offset, 2, 3).unwrap().truncated);
    assert!(!index.value(letters.offset, 8, 3).unwrap().truncated);

    let raw = key_named(&index, "raw");
    match index.value(raw.offset, 0, 0).unwrap().page {
        ValuePage::String { data, encoding, .. } => {
            assert_eq!(encoding, StringEncoding::Base64);
            assert_eq!(data, "/wAB");
        }
        other => panic!("expected a string page, got {other:?}"),
    }

    let pair = key_named(&index, "pair");
    let value = index.value(pair.offset, 2, 2).unwrap();
    assert!(value.truncated);
    match value.page {
        ValuePage::Hash {
            items,
            start,
            end,
            total,
        } => {
            assert_eq!(total, 5);
            assert_eq!(start, 2);
            assert_eq!(end, 3);
            assert_eq!(items.len(), 2);
            assert_eq!(items[0].field, "c");
            assert_eq!(items[1].field, "d");
        }
        other => panic!("expected a hash page, got {other:?}"),
    }
}

#[test]
fn an_unknown_row_stops_the_walk_but_keeps_what_it_read() {
    let mut out = header(9);
    select(&mut out, 0);
    key(&mut out, 0, "before");
    text(&mut out, b"fine");
    key(&mut out, 22, "with-field-ttl");
    end(&mut out);

    let (_scratch, index) = open(&out);
    let report = index.report();
    assert_eq!(report.keys, 1);
    assert_eq!(report.unsupported.len(), 1);
    assert_eq!(report.unsupported[0].key, "with-field-ttl");
    assert_eq!(report.unsupported[0].type_code, 22);
    let reason = report.incomplete.clone().unwrap();
    assert!(reason.contains("with-field-ttl"), "{reason}");
}

#[test]
fn a_file_that_is_not_a_dump_is_refused() {
    let scratch = Scratch::new("plain", b"this is not a dump");
    assert!(matches!(
        RdbIndex::open(scratch.path(), NOW),
        Err(RdbError::NotRdb { .. })
    ));
}

#[test]
fn a_newer_layout_is_refused() {
    let mut out = header(99);
    end(&mut out);
    let scratch = Scratch::new("newer", &out);
    assert!(matches!(
        RdbIndex::open(scratch.path(), NOW),
        Err(RdbError::Version { version: 99, .. })
    ));
}

#[test]
fn a_file_that_stops_early_is_marked_incomplete() {
    let mut out = header(9);
    select(&mut out, 0);
    key(&mut out, 0, "only");
    text(&mut out, b"value");
    // No end marker: the walk reports what it read and says it stopped short.
    let (_scratch, index) = open(&out);
    assert_eq!(index.report().keys, 1);
    assert!(index.report().incomplete.is_some());
}

#[test]
fn the_key_tree_folds_a_level_by_delimiter() {
    let (_scratch, index) = open(&sample());

    let root = index.key_tree(&RdbTreeQuery {
        delimiter: ":".to_string(),
        ..RdbTreeQuery::default()
    });
    assert!(!root.has_more);
    let segments: Vec<&str> = root
        .nodes
        .iter()
        .map(|node| node.segment.as_str())
        .collect();
    // The folder comes first, then the plain keys in byte order.
    assert_eq!(segments, vec!["user", "answer", "scores", "session"]);

    let folder = &root.nodes[0];
    assert!(!folder.is_key);
    assert_eq!(folder.prefix, "user");
    assert_eq!(folder.key_count, 1);
    assert_eq!(folder.key, None);

    let plain = &root.nodes[1];
    assert!(plain.is_key);
    assert_eq!(plain.key_type, Some(KeyType::String));
    assert_eq!(plain.key.as_ref().unwrap().key, "answer");

    let inside = index.key_tree(&RdbTreeQuery {
        prefix: "user:".to_string(),
        delimiter: ":".to_string(),
        ..RdbTreeQuery::default()
    });
    assert_eq!(inside.nodes.len(), 1);
    assert_eq!(inside.nodes[0].segment, "1");
    assert_eq!(inside.nodes[0].prefix, "user:1");
    assert!(inside.nodes[0].is_key);
    assert_eq!(inside.nodes[0].key_type, Some(KeyType::Hash));

    // A second database keeps its own level.
    let second = index.key_tree(&RdbTreeQuery {
        db: 1,
        delimiter: ":".to_string(),
        ..RdbTreeQuery::default()
    });
    let segments: Vec<&str> = second
        .nodes
        .iter()
        .map(|node| node.segment.as_str())
        .collect();
    assert_eq!(segments, vec!["ports", "queue"]);

    // With no delimiter every key is a row of its own, folders never appear.
    let flat = index.key_tree(&RdbTreeQuery {
        delimiter: String::new(),
        ..RdbTreeQuery::default()
    });
    assert_eq!(flat.nodes.len(), 4);
    assert!(flat.nodes.iter().all(|node| node.is_key));
}

#[test]
fn the_key_tree_pages_a_level_and_takes_the_list_filters() {
    let (_scratch, index) = open(&sample());

    let first = index.key_tree(&RdbTreeQuery {
        delimiter: ":".to_string(),
        limit: 2,
        ..RdbTreeQuery::default()
    });
    assert_eq!(first.nodes.len(), 2);
    assert!(first.has_more);
    assert_eq!(first.offset, 0);

    let rest = index.key_tree(&RdbTreeQuery {
        delimiter: ":".to_string(),
        offset: 2,
        limit: 2,
        ..RdbTreeQuery::default()
    });
    assert_eq!(rest.nodes.len(), 2);
    assert!(!rest.has_more);
    let segments: Vec<&str> = rest
        .nodes
        .iter()
        .map(|node| node.segment.as_str())
        .collect();
    assert_eq!(segments, vec!["scores", "session"]);

    let found = index.key_tree(&RdbTreeQuery {
        delimiter: ":".to_string(),
        search: Some("USER".to_string()),
        ..RdbTreeQuery::default()
    });
    let segments: Vec<&str> = found
        .nodes
        .iter()
        .map(|node| node.segment.as_str())
        .collect();
    assert_eq!(segments, vec!["user"]);

    let strings = index.key_tree(&RdbTreeQuery {
        delimiter: ":".to_string(),
        key_type: Some(KeyType::String),
        ..RdbTreeQuery::default()
    });
    let segments: Vec<&str> = strings
        .nodes
        .iter()
        .map(|node| node.segment.as_str())
        .collect();
    assert_eq!(segments, vec!["answer", "session"]);
}

#[test]
fn the_key_tree_keeps_a_double_separator_as_its_own_row() {
    let mut out = header(9);
    select(&mut out, 0);
    key(&mut out, 0, "a::b");
    text(&mut out, b"v");
    end(&mut out);
    let (_scratch, index) = open(&out);

    let root = index.key_tree(&RdbTreeQuery {
        delimiter: ":".to_string(),
        ..RdbTreeQuery::default()
    });
    assert_eq!(root.nodes.len(), 1);
    assert_eq!(root.nodes[0].segment, "a");
    assert!(!root.nodes[0].is_key);

    // The empty segment is a row rather than a dropped key: the name is odd,
    // but nothing in the dump may become unreachable through the tree.
    let inside = index.key_tree(&RdbTreeQuery {
        prefix: "a:".to_string(),
        delimiter: ":".to_string(),
        ..RdbTreeQuery::default()
    });
    assert_eq!(inside.nodes.len(), 1);
    assert_eq!(inside.nodes[0].segment, "");
    assert!(!inside.nodes[0].is_key);

    let leaf = index.key_tree(&RdbTreeQuery {
        prefix: "a::".to_string(),
        delimiter: ":".to_string(),
        ..RdbTreeQuery::default()
    });
    assert_eq!(leaf.nodes.len(), 1);
    assert_eq!(leaf.nodes[0].segment, "b");
    assert!(leaf.nodes[0].is_key);
    assert_eq!(leaf.nodes[0].prefix, "a::b");
}

#[test]
fn exports_cover_every_format() {
    let (scratch, index) = open(&sample());

    let json_path = scratch.beside("keys.json");
    assert_eq!(index.export(ExportFormat::Json, &json_path).unwrap(), 6);
    let document: Vec<serde_json::Value> =
        serde_json::from_str(&std::fs::read_to_string(&json_path).unwrap()).unwrap();
    assert_eq!(document.len(), 6);
    // The export follows the file, so the first row is the first key written.
    assert_eq!(document[0]["key"], "session");
    assert_eq!(document[0]["type"], "string");

    let ndjson_path = scratch.beside("keys.ndjson");
    assert_eq!(index.export(ExportFormat::Ndjson, &ndjson_path).unwrap(), 6);
    let lines = std::fs::read_to_string(&ndjson_path).unwrap();
    assert_eq!(lines.lines().count(), 6);

    let csv_path = scratch.beside("keys.csv");
    assert_eq!(index.export(ExportFormat::Csv, &csv_path).unwrap(), 6);
    let sheet = std::fs::read_to_string(&csv_path).unwrap();
    assert_eq!(
        sheet.lines().next().unwrap(),
        "db,key,type,encoding,bytes,elements,expireAtMs"
    );
    assert_eq!(sheet.lines().count(), 7);
    assert!(sheet.contains("0,session,string,string,18,8,1700001800000"));
}
