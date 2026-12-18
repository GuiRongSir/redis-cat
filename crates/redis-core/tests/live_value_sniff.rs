//! `TYPE` calls a HyperLogLog and a bitmap a `string`, so `read_value` has to
//! look at the payload to name them. That decision is only worth anything
//! against a real server writing real encodings. Ignored by default, like the
//! archive round trip: it needs a Redis on `REDISCAT_LIVE_URL` (or
//! `redis://127.0.0.1:6399/0`) that it is free to flush.
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no --daemonize yes
//! cargo test -p redis-core --test live_value_sniff -- --ignored
//! ```

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use redis_core::RedisSession;
use rediscat_sdk::{KeyType, StringEncoding, ValuePage};

fn url(db: u8) -> String {
    let base =
        std::env::var("REDISCAT_LIVE_URL").unwrap_or_else(|_| "redis://127.0.0.1:6399".into());
    format!("{base}/{db}")
}

async fn session() -> RedisSession {
    RedisSession::connect_url(&url(0))
        .await
        .expect("a live server at the URL under test")
}

async fn seed(session: &mut RedisSession, commands: &[&[&str]]) {
    let mut connection = session.inner();
    let _: () = redis::cmd("FLUSHDB")
        .query_async(&mut connection)
        .await
        .expect("flush the test database");
    for command in commands {
        let mut cmd = redis::cmd(command[0]);
        for arg in &command[1..] {
            cmd.arg(arg);
        }
        let _: redis::Value = cmd
            .query_async(&mut connection)
            .await
            .unwrap_or_else(|error| panic!("{command:?} failed: {error}"));
    }
}

#[tokio::test]
#[ignore = "needs a live redis on REDISCAT_LIVE_URL"]
async fn hyperloglog_is_named_and_counted() {
    let mut session = session().await;
    seed(&mut session, &[&["PFADD", "sniff:hll", "a", "b", "c"]]).await;

    let envelope = session
        .read_value("sniff:hll", 0, 0, None)
        .await
        .expect("read the hll");
    assert_eq!(envelope.key_type, KeyType::Hll);
    assert_eq!(envelope.meta.key_type, KeyType::Hll);
    match envelope.page {
        ValuePage::Hll { count } => assert_eq!(count, 3, "PFCOUNT of three members"),
        other => panic!("expected an Hll page, got {other:?}"),
    }
}

#[tokio::test]
#[ignore = "needs a live redis on REDISCAT_LIVE_URL"]
async fn sparse_bitmap_hits_the_sniffer() {
    let mut session = session().await;
    seed(
        &mut session,
        &[
            // Bit 7 is the low bit of byte 0, so every byte comes out `0x01` —
            // the only shape this heuristic accepts.
            &["SETBIT", "sniff:bitmap", "7", "1"],
            &["SETBIT", "sniff:bitmap", "15", "1"],
            &["SETBIT", "sniff:bitmap", "23", "1"],
        ],
    )
    .await;

    let envelope = session
        .read_value("sniff:bitmap", 0, 0, None)
        .await
        .expect("read the bitmap");
    assert_eq!(envelope.key_type, KeyType::Bitmap);
    assert_eq!(envelope.meta.key_type, KeyType::Bitmap);
    assert_eq!(envelope.total_bytes, Some(3));
    match envelope.page {
        ValuePage::Bitmap {
            data_b64,
            total_bytes,
        } => {
            assert_eq!(total_bytes, 3);
            let bytes = BASE64.decode(data_b64).expect("base64 payload");
            assert_eq!(bytes, vec![0x01, 0x01, 0x01]);
        }
        other => panic!("expected a Bitmap page, got {other:?}"),
    }
}

/// The heuristic's known ceiling, pinned so it cannot quietly be believed
/// broader: a real bitmap, with more than one bit in a byte, keeps the string
/// page. `0x0c` is two bits, so nothing here looks like `0x00`/`0x01`.
#[tokio::test]
#[ignore = "needs a live redis on REDISCAT_LIVE_URL"]
async fn dense_bitmap_keeps_the_string_page() {
    let mut session = session().await;
    seed(
        &mut session,
        &[
            &["SETBIT", "sniff:dense", "100", "1"],
            &["SETBIT", "sniff:dense", "101", "1"],
        ],
    )
    .await;

    let envelope = session
        .read_value("sniff:dense", 0, 0, None)
        .await
        .expect("read the dense bitmap");
    assert_eq!(envelope.key_type, KeyType::String);
    assert_eq!(envelope.total_bytes, Some(13));
    match envelope.page {
        // Still readable, as text — the value is never hidden, only unnamed. All
        // thirteen bytes (`0x00` runs plus `0x0c`) happen to be valid UTF-8, so
        // it lands on the text page and reads as blank control characters. The
        // bitmap grid in the panel is how a human makes sense of it.
        ValuePage::String { encoding, .. } => assert_eq!(encoding, StringEncoding::Utf8),
        other => panic!("expected the string page, got {other:?}"),
    }
}

#[tokio::test]
#[ignore = "needs a live redis on REDISCAT_LIVE_URL"]
async fn ordinary_strings_keep_their_own_pages() {
    let mut session = session().await;
    seed(
        &mut session,
        &[&["SET", "sniff:text", "hello"], &["SET", "sniff:empty", ""]],
    )
    .await;
    {
        // Raw bytes on purpose: a Rust string would reach Redis UTF-8 encoded,
        // and the case under test is a payload that is not valid UTF-8 and not
        // a bitmap either.
        let mut connection = session.inner();
        let _: () = redis::cmd("SET")
            .arg("sniff:binary")
            .arg([0xffu8, 0x00, 0xfe].as_slice())
            .query_async(&mut connection)
            .await
            .expect("set the binary value");
    }

    let text = session
        .read_value("sniff:text", 0, 0, None)
        .await
        .expect("text");
    assert_eq!(text.key_type, KeyType::String);
    match text.page {
        ValuePage::String { data, encoding, .. } => {
            assert_eq!(data, "hello");
            assert_eq!(encoding, StringEncoding::Utf8);
        }
        other => panic!("expected a String page, got {other:?}"),
    }

    let empty = session
        .read_value("sniff:empty", 0, 0, None)
        .await
        .expect("empty");
    assert_eq!(empty.key_type, KeyType::String);
    assert!(matches!(empty.page, ValuePage::String { .. }));

    let binary = session
        .read_value("sniff:binary", 0, 0, None)
        .await
        .expect("binary");
    assert_eq!(binary.key_type, KeyType::String);
    match binary.page {
        ValuePage::String { data, encoding, .. } => {
            assert_eq!(encoding, StringEncoding::Hex);
            assert_eq!(data, "ff00fe");
        }
        other => panic!("expected a hex String page, got {other:?}"),
    }
}
