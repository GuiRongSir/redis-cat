//! The metric names `INFO` answers with are the whole contract here, and no
//! unit test can check them: a typo in `total_net_input_bytes` reads as a
//! believable zero forever. These tests take a real reading from a real server.
//! Ignored by default like the other live tests: they need a Redis on
//! `REDISCAT_LIVE_URL` (or `redis://127.0.0.1:6399/0`) that they are free to
//! flush.
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no --databases 32 --daemonize yes
//! cargo test -p redis-core --test live_metrics -- --ignored
//! ```
//!
//! The databases below are 16 and 17 because every live suite owns one and
//! databases 0 to 15 are all spoken for, which is why this recipe asks the server
//! for more of them than a default Redis hands out.

use std::time::{SystemTime, UNIX_EPOCH};

use redis_core::{RedisSession, metric_sample};
use rediscat_sdk::MetricSample;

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

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

async fn run(session: &RedisSession, command: &[&str]) {
    let mut cmd = redis::cmd(command[0]);
    for arg in &command[1..] {
        cmd.arg(arg);
    }
    let mut connection = session.inner();
    let _: redis::Value = cmd
        .query_async(&mut connection)
        .await
        .unwrap_or_else(|_| panic!("{} should succeed", command[0]));
}

async fn reading(session: &mut RedisSession) -> MetricSample {
    let info = session.info(None).await.expect("INFO should answer");
    metric_sample(&info, now_ms())
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_real_info_answer_fills_every_field_the_charts_read() {
    // Each live test owns a database: they run in parallel and all of them flush
    // before seeding, so a shared db0 would race itself to pieces.
    let mut session = session(16).await;
    run(&session, &["FLUSHDB"]).await;
    run(&session, &["SET", "probe", "1"]).await;
    for _ in 0..20 {
        run(&session, &["GET", "probe"]).await;
    }

    let sample = reading(&mut session).await;
    assert!(
        sample.used_memory_bytes > 0,
        "the server always knows its size"
    );
    assert!(sample.connected_clients >= 1);
    assert!(
        sample.keyspace_hits >= 20,
        "twenty GETs were answered: {:?}",
        sample.keyspace_hits,
    );
    assert!(sample.net_input_bytes > 0);
    assert!(
        sample.net_output_bytes > 0,
        "answers have crossed the socket by now",
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn two_readings_measure_the_traffic_that_happened_between_them() {
    let mut session = session(17).await;
    run(&session, &["FLUSHDB"]).await;
    run(&session, &["SET", "hot", "1"]).await;

    let before = reading(&mut session).await;
    for _ in 0..5 {
        run(&session, &["GET", "hot"]).await;
    }
    // A miss is a different number from a hit, and the charts divide one by the
    // sum of both.
    run(&session, &["GET", "absent"]).await;
    let after = reading(&mut session).await;

    assert!(after.at_ms >= before.at_ms, "readings never run backwards");
    // `keyspace_hits` counts the whole server, and the other live tests are
    // answering their own commands while this one runs, so the readings can only
    // be held to at least what was sent between them.
    assert!(
        after.keyspace_hits - before.keyspace_hits >= 5,
        "the hits between two readings cover the commands sent: {} then {}",
        before.keyspace_hits,
        after.keyspace_hits,
    );
    assert!(after.keyspace_misses - before.keyspace_misses >= 1);
    assert!(
        after.net_output_bytes > before.net_output_bytes,
        "bytes written are a counter that only grows: {} then {}",
        before.net_output_bytes,
        after.net_output_bytes,
    );
    assert!(after.used_memory_bytes > 0);
}
