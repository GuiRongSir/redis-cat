//! One round trip against a live server, because the archive's promise is that
//! what comes back is what went out. Ignored by default: it needs a Redis
//! listening on `REDISCAT_LIVE_URL` (or `redis://127.0.0.1:6399/0`).
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no
//! cargo test -p redis-core --test live_archive_roundtrip -- --ignored
//! ```

use redis_codec::{
    ArchiveFormat, ArchiveMeta, KeyExportFormat, KeyExportWriter, KeyRecord, command_key,
    parse_archive, parse_import, to_archive,
};
use redis_core::{KeyDump, RedisSession};
use rediscat_sdk::{KeyType, ValueBundle};

fn url(db: u8) -> String {
    let base =
        std::env::var("REDISCAT_LIVE_URL").unwrap_or_else(|_| "redis://127.0.0.1:6399".into());
    format!("{base}/{db}")
}

async fn session(db: u8) -> RedisSession {
    RedisSession::connect_url(&url(db))
        .await
        .expect("a live server at the URL under test")
}

async fn wipe(db: u8) -> RedisSession {
    let session = session(db).await;
    let mut connection = session.inner();
    let _: () = redis::cmd("FLUSHDB")
        .query_async(&mut connection)
        .await
        .expect("flush the destination database");
    session
}

async fn seed() {
    let session = wipe(0).await;
    let mut connection = session.inner();
    for command in [
        vec!["SET", "live:string", "hello"],
        vec!["HSET", "live:hash", "field", "value", "other", "second"],
        vec!["RPUSH", "live:list", "first", "second", "third"],
        vec!["SADD", "live:set", "one", "two"],
        vec!["PEXPIRE", "live:string", "300000"],
    ] {
        let _: () = redis::Cmd::new()
            .arg(&command)
            .query_async(&mut connection)
            .await
            .expect("seed a key");
    }
}

/// The same keys the export would have been asked for, one of them already gone.
const KEYS: [&str; 5] = [
    "live:string",
    "live:hash",
    "live:list",
    "live:set",
    "live:vanished",
];

#[tokio::test]
#[ignore = "needs a live Redis; see the module comment"]
async fn an_archive_written_from_a_live_server_restores_the_same_values() {
    seed().await;
    let mut source = session(0).await;

    // A name that is not there must not sink the batch it travelled with.
    let keys: Vec<String> = KEYS.iter().map(ToString::to_string).collect();
    let dumps = source.dump_keys(&keys).await.expect("dump the seeded keys");
    assert_eq!(dumps.len(), 4, "the vanished key is left out, not fatal");
    assert_eq!(
        source
            .count_existing(&keys)
            .await
            .expect("count the names already taken"),
        4,
    );

    // Out to the file shape the app writes, and back from it, byte for byte.
    let records: Vec<KeyRecord> = dumps
        .iter()
        .map(|dump| KeyRecord {
            key: dump.key.clone(),
            key_type: dump.key_type.as_str().to_string(),
            ttl_ms: dump.ttl_ms,
            payload: dump.payload.clone(),
        })
        .collect();
    let meta = ArchiveMeta {
        created_at: "2026-10-27T00:00:00Z".into(),
        host: "127.0.0.1".into(),
        port: 6399,
        db: 0,
    };
    for format in [
        ArchiveFormat::Json,
        ArchiveFormat::Ndjson,
        ArchiveFormat::Csv,
    ] {
        let text = to_archive(format, meta.clone(), &records).expect("write the archive");
        let parsed = parse_archive(&text).expect("read the archive back");
        assert_eq!(parsed.format, format);
        assert_eq!(parsed.records, records, "{format:?} changed a payload");
    }

    // Restore the file that was just read back, into a database of its own.
    let mut destination = wipe(3).await;
    let restored: Vec<KeyDump> =
        parse_archive(&to_archive(ArchiveFormat::Json, meta, &records).expect("write the archive"))
            .expect("read the archive back")
            .records
            .into_iter()
            .map(|record| KeyDump {
                key: record.key,
                key_type: KeyType::from_redis_type(&record.key_type),
                ttl_ms: record.ttl_ms,
                payload: record.payload,
            })
            .collect();
    let outcome = destination
        .restore_many(&restored, true)
        .await
        .expect("restore the archive");
    assert_eq!(outcome.restored, 4);
    assert!(outcome.conflicts.is_empty());

    // Same names, same types, same contents.
    let mut connection = destination.inner();
    let text: String = redis::cmd("GET")
        .arg("live:string")
        .query_async(&mut connection)
        .await
        .expect("read the string back");
    assert_eq!(text, "hello");
    let hash: Vec<(String, String)> = redis::cmd("HGETALL")
        .arg("live:hash")
        .query_async(&mut connection)
        .await
        .expect("read the hash back");
    assert_eq!(hash.len(), 2);
    let list: Vec<String> = redis::cmd("LRANGE")
        .arg("live:list")
        .arg("0")
        .arg("-1")
        .query_async(&mut connection)
        .await
        .expect("read the list back");
    assert_eq!(list, ["first", "second", "third"]);
    let set: Vec<String> = redis::cmd("SMEMBERS")
        .arg("live:set")
        .query_async(&mut connection)
        .await
        .expect("read the set back");
    assert_eq!(set.len(), 2);

    // The ttl came along too, still counting down from what the source had.
    let ttl: i64 = redis::cmd("PTTL")
        .arg("live:string")
        .query_async(&mut connection)
        .await
        .expect("read the ttl back");
    assert!(ttl > 0 && ttl <= 300_000, "ttl survived as {ttl}ms");

    // Without REPLACE an occupied name is refused and named, not silently kept.
    let again = destination
        .restore_many(&restored, false)
        .await
        .expect("restore over the names just written");
    assert_eq!(again.restored, 0);
    assert_eq!(again.conflicts.len(), 4);
}

/// One key of every shape an export can carry, all six formats written from
/// them, and each file read back by `parse_import` and landed again.
///
/// A record file goes back through `RESTORE`; a command file is replayed as it
/// stands. Either way the destination must end up holding the source's own
/// payloads, which is the promise importing a newer format rests on.
#[tokio::test]
#[ignore = "needs a live Redis; see the module comment"]
async fn every_written_format_reads_back_and_restores_the_same_values() {
    const SHAPES: [&str; 6] = [
        "fmt:string",
        "fmt:hash",
        "fmt:list",
        "fmt:set",
        "fmt:zset",
        "fmt:stream",
    ];
    let source = wipe(0).await;
    let mut connection = source.inner();
    for command in [
        vec!["SET", "fmt:string", "hello"],
        vec!["PEXPIRE", "fmt:string", "600000"],
        vec!["HSET", "fmt:hash", "field", "value"],
        vec!["RPUSH", "fmt:list", "first", "second"],
        vec!["SADD", "fmt:set", "one"],
        vec!["ZADD", "fmt:zset", "1", "member"],
        vec!["XADD", "fmt:stream", "1-1", "field", "value"],
    ] {
        let _: () = redis::Cmd::new()
            .arg(&command)
            .query_async(&mut connection)
            .await
            .expect("seed a key");
    }
    let mut source = session(0).await;
    let keys: Vec<String> = SHAPES.iter().map(ToString::to_string).collect();
    let dumps = source.dump_keys(&keys).await.expect("dump the seeded keys");
    assert_eq!(dumps.len(), SHAPES.len());
    let records: Vec<KeyRecord> = dumps
        .iter()
        .map(|dump| KeyRecord {
            key: dump.key.clone(),
            key_type: dump.key_type.as_str().to_string(),
            ttl_ms: dump.ttl_ms,
            payload: dump.payload.clone(),
        })
        .collect();

    for format in [
        KeyExportFormat::Json,
        KeyExportFormat::Ndjson,
        KeyExportFormat::Csv,
        KeyExportFormat::Dump,
        KeyExportFormat::Resp,
        KeyExportFormat::Command,
    ] {
        // The command shapes write SET/HSET/…, so they need the value's
        // elements. Here the string is the one worth expressing; the archive
        // shapes carry the rest as payloads.
        let bundle = ValueBundle::String(b"hello".to_vec());
        let commands_only = matches!(format, KeyExportFormat::Resp | KeyExportFormat::Command);
        let mut writer = KeyExportWriter::new(format, ArchiveMeta::default());
        let mut bytes = writer.prologue().expect("prologue");
        for record in &records {
            let value = if commands_only && record.key == "fmt:string" {
                Some(&bundle)
            } else {
                None
            };
            bytes.extend(writer.append(record, value).expect("one key"));
        }
        bytes.extend(writer.epilogue());

        let parsed = parse_import(&bytes).unwrap_or_else(|error| {
            panic!(
                "{format:?} did not read back: {error}\n{}",
                String::from_utf8_lossy(&bytes)
            )
        });
        assert_eq!(
            parsed.format, format,
            "{format:?} came back as another shape"
        );
        let wanted: Vec<&KeyDump> = if commands_only {
            dumps
                .iter()
                .filter(|dump| dump.key == "fmt:string")
                .collect()
        } else {
            dumps.iter().collect()
        };
        assert_eq!(parsed.keys(), wanted.len() as u64, "{format:?} key count");

        // A database of its own: the other live test restores into 3 at the
        // same time, and wiping would race.
        let mut destination = wipe(5).await;
        if parsed.commands.is_empty() {
            let restored: Vec<KeyDump> = parsed
                .records
                .iter()
                .map(|record| KeyDump {
                    key: record.key.clone(),
                    key_type: KeyType::from_redis_type(&record.key_type),
                    ttl_ms: record.ttl_ms,
                    payload: record.payload.clone(),
                })
                .collect();
            let outcome = destination
                .restore_many(&restored, true)
                .await
                .expect("restore the file");
            assert_eq!(outcome.restored, wanted.len() as u64, "{format:?} restored");
            assert!(outcome.refusals.is_empty(), "{format:?}: {outcome:?}");
        } else {
            assert!(
                parsed
                    .commands
                    .iter()
                    .any(|command| command_key(command).is_some()),
                "{format:?} names no key",
            );
            let replies = destination
                .replay_many(&parsed.commands)
                .await
                .unwrap_or_else(|error| panic!("{format:?} replay: {error}"));
            assert_eq!(replies.len(), parsed.commands.len(), "{format:?} replies");
            assert!(
                replies.iter().all(Option::is_none),
                "{format:?} had a command refused: {replies:?}",
            );
        }

        // Wiping the destination between formats keeps this honest: a name
        // that only looks right because a previous round left it there would
        // show up as a payload the source never had.
        let landed = destination.dump_keys(&keys).await.expect("dump the copies");
        assert_eq!(landed.len(), wanted.len(), "{format:?} landed");
        for (want, got) in wanted.iter().zip(landed.iter()) {
            assert_eq!(got.key, want.key, "{format:?} name");
            assert_eq!(
                got.payload, want.payload,
                "{format:?}: {} payload",
                want.key
            );
            if want.key == "fmt:string" {
                assert!(
                    (got.ttl_ms - want.ttl_ms).abs() < 5_000,
                    "{format:?}: ttl {} vs {}",
                    got.ttl_ms,
                    want.ttl_ms,
                );
            } else {
                assert_eq!(got.ttl_ms, 0, "{format:?}: {} gained a ttl", want.key);
            }
        }
    }
}
