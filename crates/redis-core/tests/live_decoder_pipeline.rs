//! The pipeline is `raw bytes → decoder → text → viewer`, so the frontend can
//! only decode what the value page hands it. These tests pin that hand-off
//! against a real server: each Redis type is written with base64 (and gzip)
//! payloads, `read_value` returns the page, and the base64 fields the frontend
//! picks out must decode back to the text that was written. Ignored by default,
//! like the sniff tests:
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no --daemonize yes
//! cargo test -p redis-core --test live_decoder_pipeline -- --ignored
//! ```

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use redis_codec::{DecoderId, decode, encode};
use redis_core::RedisSession;
use rediscat_sdk::ValuePage;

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

/// The frontend's `extractRaw`, mirrored: only the value side of an entry is
/// decoded — a hash field and a zset score are left as they are.
fn raw_items(page: &ValuePage) -> Vec<String> {
    match page {
        ValuePage::String { data_b64, .. } => vec![data_b64.clone()],
        ValuePage::List { items_b64, .. } | ValuePage::Set { items_b64, .. } => items_b64.clone(),
        ValuePage::Hash { items, .. } => items
            .iter()
            .map(|entry| entry.value_b64.clone().unwrap_or_default())
            .collect(),
        ValuePage::ZSet { items, .. } => items
            .iter()
            .map(|entry| entry.member_b64.clone().unwrap_or_default())
            .collect(),
        ValuePage::Stream { entries, .. } => entries
            .iter()
            .flat_map(|entry| entry.fields.iter())
            .map(|field| field.value_b64.clone().unwrap_or_default())
            .collect(),
        other => panic!("no raw payloads on {other:?}"),
    }
}

fn decode_all(decoder: DecoderId, raw: &[String]) -> Vec<String> {
    raw.iter()
        .map(|item| {
            let bytes = BASE64.decode(item).expect("the page carries valid base64");
            String::from_utf8(decode(decoder, &bytes).expect("the decoder accepts the payload"))
                .expect("the decoded text is utf8")
        })
        .collect()
}

fn b64(text: &str) -> String {
    BASE64.encode(text)
}

#[tokio::test]
#[ignore = "needs a live redis on REDISCAT_LIVE_URL"]
async fn every_payload_type_decodes_back_to_what_was_written() {
    let mut session = session().await;
    let string = b64("hello from the pipeline");
    let first = b64("first item");
    let second = b64("second item");
    let member = b64("set member");
    let hash = b64("hash value");
    let scored = b64("zset member");
    let stream = b64("stream field");
    seed(
        &mut session,
        &[
            &["SET", "pipe:string", string.as_str()],
            &["RPUSH", "pipe:list", first.as_str(), second.as_str()],
            &["SADD", "pipe:set", member.as_str()],
            &["HSET", "pipe:hash", "field1", hash.as_str()],
            &["ZADD", "pipe:zset", "7", scored.as_str()],
            &[
                "XADD",
                "pipe:stream",
                "*",
                "f1",
                stream.as_str(),
                "f2",
                "plain",
            ],
        ],
    )
    .await;

    let text = session
        .read_value("pipe:string", 0, 0, None)
        .await
        .expect("read the string");
    assert_eq!(
        decode_all(DecoderId::Base64, &raw_items(&text.page)),
        vec!["hello from the pipeline".to_string()],
    );

    let list = session
        .read_value("pipe:list", 0, 0, None)
        .await
        .expect("read the list");
    assert_eq!(
        decode_all(DecoderId::Base64, &raw_items(&list.page)),
        vec!["first item".to_string(), "second item".to_string()],
    );

    let set = session
        .read_value("pipe:set", 0, 0, None)
        .await
        .expect("read the set");
    assert_eq!(
        decode_all(DecoderId::Base64, &raw_items(&set.page)),
        vec!["set member".to_string()],
    );

    let hash = session
        .read_value("pipe:hash", 0, 0, None)
        .await
        .expect("read the hash");
    match &hash.page {
        // The field names the entry and is never decoded; only the value is.
        ValuePage::Hash { items, .. } => assert_eq!(items[0].field, "field1"),
        other => panic!("expected a Hash page, got {other:?}"),
    }
    assert_eq!(
        decode_all(DecoderId::Base64, &raw_items(&hash.page)),
        vec!["hash value".to_string()],
    );

    let zset = session
        .read_value("pipe:zset", 0, 0, None)
        .await
        .expect("read the zset");
    match &zset.page {
        ValuePage::ZSet { items, .. } => assert_eq!(items[0].score, 7.0),
        other => panic!("expected a ZSet page, got {other:?}"),
    }
    assert_eq!(
        decode_all(DecoderId::Base64, &raw_items(&zset.page)),
        vec!["zset member".to_string()],
    );

    let stream = session
        .read_value("pipe:stream", 0, 0, None)
        .await
        .expect("read the stream");
    // `f2` was written as plain text, so only `f1` holds a base64 payload.
    assert_eq!(
        decode_all(DecoderId::Base64, &raw_items(&stream.page)[..1]),
        vec!["stream field".to_string()],
    );
}

#[tokio::test]
#[ignore = "needs a live redis on REDISCAT_LIVE_URL"]
async fn a_compressed_payload_reaches_the_decoder_as_the_stored_bytes() {
    let mut session = session().await;
    let original = "compressed 你好，värld";
    let packed = encode(DecoderId::Gzip, original.as_bytes()).expect("gzip the payload");
    {
        // Written as raw bytes: the point is that neither the page's text nor
        // its hex dump is what the gzip decoder needs.
        let mut connection = session.inner();
        let _: () = redis::cmd("SET")
            .arg("pipe:gzip")
            .arg(packed.as_slice())
            .query_async(&mut connection)
            .await
            .expect("set the gzip payload");
    }

    let envelope = session
        .read_value("pipe:gzip", 0, 0, None)
        .await
        .expect("read the gzip payload");
    let raw = raw_items(&envelope.page);
    assert_eq!(
        BASE64.decode(&raw[0]).expect("base64 payload"),
        packed,
        "the page carries the stored bytes, not a re-encoding of its text",
    );
    assert_eq!(
        decode_all(DecoderId::Gzip, &raw),
        vec![original.to_string()],
    );
}
