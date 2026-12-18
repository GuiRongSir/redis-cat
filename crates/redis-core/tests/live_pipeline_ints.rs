//! `pipeline_ints` is what a bulk key action rides on: a chunk of `PEXPIRE` /
//! `COPY` / `RENAMENX` / `UNLINK` commands must come back as one integer per
//! command, in the order they were sent, so the caller can tell which keys the
//! server actually changed. These tests pin that hand-off against a real
//! server. Ignored by default:
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no --daemonize yes
//! REDISCAT_LIVE_URL=redis://127.0.0.1:6399 \
//!   cargo test -p redis-core --test live_pipeline_ints -- --ignored
//! ```

use redis_core::RedisSession;

fn url(db: u8) -> String {
    let base =
        std::env::var("REDISCAT_LIVE_URL").unwrap_or_else(|_| "redis://127.0.0.1:6399".into());
    format!("{base}/{db}")
}

async fn session(db: u8) -> RedisSession {
    let mut session = RedisSession::connect_url(&url(db))
        .await
        .expect("a live server at the URL under test");
    // Each test owns its databases, so they run in parallel and start clean.
    session
        .execute(&["FLUSHDB".to_string()])
        .await
        .expect("flush the database under test");
    session
}

fn args(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|part| part.to_string()).collect()
}

#[tokio::test]
#[ignore = "needs a live Redis on REDISCAT_LIVE_URL"]
async fn one_integer_comes_back_per_command_in_the_order_sent() {
    // A copy stays inside this test's own database pair: db 15 writes, db 14
    // receives, and neither is shared with another test.
    let mut source = session(15).await;
    let mut target = session(14).await;
    for key in ["a", "b", "c"] {
        source
            .execute(&args(&["SET", key, "1"]))
            .await
            .expect("seed a key");
    }

    let replies = source
        .pipeline_ints(&[
            // A cross-database copy answers 1, then 0 for the same target
            // without REPLACE: the destination is already there.
            args(&["COPY", "a", "a", "DB", "14"]),
            args(&["COPY", "a", "a", "DB", "14"]),
            args(&["COPY", "a", "a", "DB", "14", "REPLACE"]),
            // Two names out in one `UNLINK`, with a third that never existed.
            args(&["UNLINK", "a", "b", "missing"]),
            args(&["PEXPIRE", "c", "60000"]),
            args(&["PERSIST", "c"]),
        ])
        .await
        .expect("the pipeline answers");

    assert_eq!(replies, vec![1, 0, 1, 2, 1, 1]);

    target
        .execute(&["FLUSHDB".to_string()])
        .await
        .expect("clean up the target database");
}

#[tokio::test]
#[ignore = "needs a live Redis on REDISCAT_LIVE_URL"]
async fn a_rename_that_lost_its_source_is_a_skip_not_a_failed_chunk() {
    let mut session = session(12).await;
    session
        .execute(&args(&["SET", "live:1", "1"]))
        .await
        .expect("seed a key");

    // The strict pipeline words a vanished source the way the server does.
    let strict = session
        .pipeline_ints(&[args(&["RENAMENX", "missing", "d"])])
        .await;
    assert!(strict.is_err());

    // The lenient one counts that key as skipped and still renames its neighbour.
    let replies = session
        .pipeline_ints_lenient(&[
            args(&["RENAMENX", "missing", "d"]),
            args(&["RENAMENX", "live:1", "live:2"]),
        ])
        .await
        .expect("the pipeline answers");

    assert_eq!(replies, vec![0, 1]);
}

#[tokio::test]
#[ignore = "needs a live Redis on REDISCAT_LIVE_URL"]
async fn one_unlink_takes_a_whole_chunk_of_names() {
    let mut session = session(11).await;
    // Seed the chunk the way the bulk delete receives it: a thousand names.
    let seeding: Vec<Vec<String>> = (0..1_000)
        .map(|index| args(&["SET", &format!("bulk:{index}"), "1"]))
        .collect();
    let seeded = session
        .pipeline_ints(&seeding)
        .await
        .expect("the seed answers");
    assert_eq!(seeded.len(), 1_000);

    // The shape `key_delete_many` sends: every name in one `UNLINK`, one count.
    let mut unlink = vec!["UNLINK".to_string()];
    unlink.extend((0..1_000).map(|index| format!("bulk:{index}")));
    let replies = session
        .pipeline_ints(&[unlink])
        .await
        .expect("the unlink answers");

    assert_eq!(replies, vec![1_000]);
}

#[tokio::test]
#[ignore = "needs a live Redis on REDISCAT_LIVE_URL"]
async fn a_long_chunk_keeps_every_answer() {
    let mut session = session(13).await;
    for key in ["one", "two"] {
        session
            .execute(&args(&["SET", key, "1"]))
            .await
            .expect("seed a key");
    }

    // A thousand commands is the chunk a bulk action sends; the reply count is
    // what the caller walks, so a dropped answer would skip a whole key.
    let commands: Vec<Vec<String>> = (0..1_000)
        .map(|index| match index % 3 {
            0 => args(&["PEXPIRE", "absent", "60000"]),
            1 => args(&["PEXPIRE", "one", "60000"]),
            _ => args(&["PEXPIRE", "two", "60000"]),
        })
        .collect();

    let replies = session
        .pipeline_ints(&commands)
        .await
        .expect("the pipeline answers");

    assert_eq!(replies.len(), 1_000);
    // Two of every three keys exist; the last command names a missing one, so a
    // reply dropped from the tail would leave its 0 unaccounted for.
    assert_eq!(replies.iter().filter(|reply| **reply == 1).count(), 666);
    assert_eq!(replies[999], 0);
}
