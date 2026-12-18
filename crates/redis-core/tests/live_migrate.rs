//! Moving keys between two live databases, one `DUMP` chunk at a time.
//!
//! Nothing in the engine's unit tests can say whether a payload survives the
//! trip, whether `RESTORE` accepts the expiry that was carried over, or whether
//! a walk really picks up where its cursor left off. Those are questions a real
//! server answers, so they are asked here.
//!
//! The tests in one binary run in parallel, and a migration counts whole
//! databases — so each of them owns a pair of them, flushed only by itself.
//! The server under test is configured with 32 databases; 10 through 31 are
//! theirs, and the other live suites stay clear of that range.
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no --daemonize yes
//! cargo test -p redis-core --test live_migrate -- --ignored
//! ```

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use redis_core::{MigrationOptions, RedisSession};
use rediscat_sdk::{MigrationConflict, MigrationMode};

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

/// A pair of sessions with both databases emptied first.
async fn pair(source_db: u8, target_db: u8) -> (RedisSession, RedisSession) {
    let mut source = session(source_db).await;
    let mut target = session(target_db).await;
    for session in [&mut source, &mut target] {
        let mut connection = session.inner();
        let _: () = redis::cmd("FLUSHDB")
            .query_async(&mut connection)
            .await
            .expect("flush the database under test");
    }
    (source, target)
}

async fn seed(session: &mut RedisSession, commands: &[&[&str]]) {
    let mut connection = session.inner();
    for command in commands {
        let mut cmd = redis::cmd(command[0]);
        for arg in &command[1..] {
            cmd.arg(arg);
        }
        let _: redis::Value = cmd
            .query_async(&mut connection)
            .await
            .unwrap_or_else(|_| panic!("{} should succeed", command[0]));
    }
}

/// One key of every type the reader counts, plus one that expires.
const EVERY_TYPE: &[&[&str]] = &[
    &["SET", "live:migrate:text", "hello"],
    &["HSET", "live:migrate:hash", "name", "ada", "role", "admin"],
    &["RPUSH", "live:migrate:list", "one", "two", "three"],
    &["SADD", "live:migrate:set", "red", "green"],
    &["ZADD", "live:migrate:zset", "1", "one", "2", "two"],
    &["XADD", "live:migrate:stream", "*", "field", "value"],
    &["SET", "live:migrate:expiring", "gone soon", "EX", "600"],
];

fn options(conflict: MigrationConflict) -> MigrationOptions {
    MigrationOptions {
        pattern: None,
        conflict,
        ..MigrationOptions::default()
    }
}

/// Ask the server how much one key holds, in the unit its type counts in.
async fn count(session: &mut RedisSession, command: &str, key: &str) -> i64 {
    let mut connection = session.inner();
    redis::cmd(command)
        .arg(key)
        .query_async::<i64>(&mut connection)
        .await
        .unwrap_or_else(|_| panic!("{command} {key} should answer"))
}

async fn pttl(session: &mut RedisSession, key: &str) -> i64 {
    let mut connection = session.inner();
    redis::cmd("PTTL")
        .arg(key)
        .query_async::<i64>(&mut connection)
        .await
        .expect("PTTL should answer")
}

async fn read(session: &mut RedisSession, key: &str) -> String {
    let mut connection = session.inner();
    redis::cmd("GET")
        .arg(key)
        .query_async::<Option<String>>(&mut connection)
        .await
        .expect("GET should answer")
        .unwrap_or_default()
}

/// One command's answer for one key, as text.
async fn text(session: &mut RedisSession, command: &str, key: &str, extra: &[&str]) -> String {
    let mut connection = session.inner();
    let mut cmd = redis::cmd(command);
    cmd.arg(key);
    for arg in extra {
        cmd.arg(arg);
    }
    cmd.query_async::<String>(&mut connection)
        .await
        .unwrap_or_else(|_| panic!("{command} {key} should answer"))
}

/// Everything one command answers with for one key, as text.
async fn list(session: &mut RedisSession, command: &str, key: &str, extra: &[&str]) -> Vec<String> {
    let mut connection = session.inner();
    let mut cmd = redis::cmd(command);
    cmd.arg(key);
    for arg in extra {
        cmd.arg(arg);
    }
    cmd.query_async::<Vec<String>>(&mut connection)
        .await
        .unwrap_or_else(|_| panic!("{command} {key} should answer"))
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn every_type_arrives_with_what_it_held() {
    let (mut source, mut target) = pair(10, 11).await;
    seed(&mut source, EVERY_TYPE).await;

    let tally = source
        .migrate(
            &mut target,
            &options(MigrationConflict::Skip),
            0,
            &AtomicBool::new(false),
            |_| {},
        )
        .await
        .expect("the walk should finish");

    assert!(tally.done, "the walk came around to the start");
    assert_eq!(tally.scanned, EVERY_TYPE.len() as u64);
    assert_eq!(tally.moved, EVERY_TYPE.len() as u64);
    assert_eq!(tally.failed, 0, "a verified copy that differs is a failure");
    assert!(tally.failures.is_empty(), "{:?}", tally.failures);
    assert!(tally.bytes > 0, "payload bytes are counted");

    assert_eq!(
        read(&mut target, "live:migrate:text").await,
        "hello",
        "a string keeps its body",
    );
    assert_eq!(count(&mut target, "HLEN", "live:migrate:hash").await, 2);
    assert_eq!(count(&mut target, "LLEN", "live:migrate:list").await, 3);
    assert_eq!(count(&mut target, "SCARD", "live:migrate:set").await, 2);
    assert_eq!(count(&mut target, "ZCARD", "live:migrate:zset").await, 2);
    assert_eq!(count(&mut target, "XLEN", "live:migrate:stream").await, 1);
    let remaining = pttl(&mut target, "live:migrate:expiring").await;
    assert!(
        (590_000..=600_000).contains(&remaining),
        "the expiry is carried over, not restarted: {remaining} ms left",
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_name_already_taken_is_kept_written_over_or_copied() {
    // Skipping leaves the occupant alone.
    let (mut source, mut target) = pair(12, 13).await;
    seed(
        &mut source,
        &[&["SET", "live:migrate:clash", "from the source"]],
    )
    .await;
    seed(
        &mut target,
        &[&["SET", "live:migrate:clash", "already here"]],
    )
    .await;
    let tally = source
        .migrate(
            &mut target,
            &options(MigrationConflict::Skip),
            0,
            &AtomicBool::new(false),
            |_| {},
        )
        .await
        .expect("skip should not fail the run");
    assert_eq!(tally.skipped, 1);
    assert_eq!(tally.moved, 0);
    assert_eq!(tally.conflicts, ["live:migrate:clash"]);
    assert_eq!(
        read(&mut target, "live:migrate:clash").await,
        "already here",
        "nothing was written over it",
    );

    // Replacing writes the payload and its expiry straight over the occupant.
    let (mut source, mut target) = pair(12, 13).await;
    seed(
        &mut source,
        &[&["SET", "live:migrate:clash", "from the source"]],
    )
    .await;
    seed(
        &mut target,
        &[&["SET", "live:migrate:clash", "already here"]],
    )
    .await;
    let tally = source
        .migrate(
            &mut target,
            &options(MigrationConflict::Replace),
            0,
            &AtomicBool::new(false),
            |_| {},
        )
        .await
        .expect("replace should not fail the run");
    assert_eq!(tally.moved, 1);
    assert_eq!(tally.skipped, 0);
    assert_eq!(
        read(&mut target, "live:migrate:clash").await,
        "from the source"
    );

    // Suffixing keeps both, and the copy is findable by name.
    let (mut source, mut target) = pair(12, 13).await;
    seed(
        &mut source,
        &[&["SET", "live:migrate:clash", "from the source"]],
    )
    .await;
    seed(
        &mut target,
        &[&["SET", "live:migrate:clash", "already here"]],
    )
    .await;
    let tally = source
        .migrate(
            &mut target,
            &options(MigrationConflict::Suffix),
            0,
            &AtomicBool::new(false),
            |_| {},
        )
        .await
        .expect("suffix should not fail the run");
    assert_eq!(tally.moved, 1);
    assert_eq!(
        read(&mut target, "live:migrate:clash").await,
        "already here",
        "the original is untouched",
    );
    assert_eq!(
        read(&mut target, "live:migrate:clash-copy").await,
        "from the source",
        "the copy landed beside it",
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_walk_that_is_told_to_crawl_does_crawl() {
    let (mut source, mut target) = pair(14, 15).await;
    let keys: Vec<String> = (0..40)
        .map(|nth| format!("live:migrate:slow:{nth}"))
        .collect();
    for key in &keys {
        seed(&mut source, &[&["SET", key.as_str(), "x"]]).await;
    }

    let mut crawl = options(MigrationConflict::Skip);
    crawl.keys_per_second = 20;
    crawl.scan_count = 500;
    crawl.chunk = 10;

    let started = Instant::now();
    let tally = source
        .migrate(&mut target, &crawl, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("the slow walk should finish");
    let elapsed = started.elapsed();

    assert_eq!(tally.moved, keys.len() as u64);
    // Forty keys at twenty a second is two seconds of budget. A run that beat
    // it is not holding to the rate the caller asked for.
    assert!(
        elapsed.as_millis() >= 1_900,
        "40 keys at 20/s took {} ms, which is faster than the budget",
        elapsed.as_millis(),
    );

    // The same walk with no rate at all is allowed to be quick.
    let (mut source, mut target) = pair(14, 15).await;
    for key in &keys {
        seed(&mut source, &[&["SET", key.as_str(), "x"]]).await;
    }
    let mut flat = options(MigrationConflict::Skip);
    flat.keys_per_second = 0;
    let started = Instant::now();
    let tally = source
        .migrate(&mut target, &flat, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("an unthrottled walk should finish");
    assert_eq!(tally.moved, keys.len() as u64);
    assert!(
        started.elapsed() < elapsed,
        "with no budget to keep, the run should finish sooner than the throttled one",
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_stopped_walk_picks_up_at_its_cursor_and_finishes_the_job() {
    let (mut source, mut target) = pair(16, 17).await;
    for nth in 0..30 {
        let key = format!("live:migrate:resume:{nth}");
        seed(&mut source, &[&["SET", key.as_str(), "x"]]).await;
    }

    let mut walk = options(MigrationConflict::Skip);
    walk.scan_count = 10;
    walk.chunk = 10;

    // Stop after the first chunk has been reported.
    let stopped = AtomicBool::new(false);
    let mut reports = 0u64;
    let first = source
        .migrate(&mut target, &walk, 0, &stopped, |_| {
            reports += 1;
            if reports == 1 {
                stopped.store(true, Ordering::Relaxed);
            }
        })
        .await
        .expect("a cancelled walk still reports what it did");

    assert!(first.cancelled, "the run says it was stopped");
    assert!(!first.done, "and it did not reach the end of the keyspace");
    assert!(
        first.moved > 0 && first.moved < 30,
        "it moved some but not all: {}",
        first.moved,
    );
    assert!(
        first.cursor != 0,
        "a stopped walk leaves a cursor to resume from: {}",
        first.cursor,
    );
    let moved_before = first.moved;

    // Resume from that cursor. The names already moved are behind it, so the
    // same keys are not copied twice.
    let tally = source
        .migrate(
            &mut target,
            &walk,
            first.cursor,
            &AtomicBool::new(false),
            |_| {},
        )
        .await
        .expect("the resumed walk should finish");

    assert!(tally.done);
    // A resumed pass is allowed to be handed a name it already moved — SCAN
    // promises every key at least once, not exactly once — so the tally that
    // matters is that the destination ends up holding all thirty of them.
    assert!(
        tally.moved + tally.skipped >= 30 - moved_before,
        "the rest of the keyspace was walked: {} moved, {} skipped",
        tally.moved,
        tally.skipped,
    );
    assert_eq!(
        target.dbsize().await.expect("dbsize should answer"),
        30,
        "every key is across, none twice",
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_rebuilt_key_arrives_element_by_element_and_keeps_its_expiry() {
    let (mut source, mut target) = pair(20, 21).await;
    seed(&mut source, EVERY_TYPE).await;

    let mut rebuild = options(MigrationConflict::Skip);
    rebuild.mode = MigrationMode::Rebuild;

    let tally = source
        .migrate(&mut target, &rebuild, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("the rebuilt walk should finish");

    assert!(tally.done, "the walk came around to the start");
    assert_eq!(tally.scanned, EVERY_TYPE.len() as u64);
    assert_eq!(tally.moved, EVERY_TYPE.len() as u64);
    assert_eq!(tally.failed, 0, "a rebuilt key that differs is a failure");
    assert!(tally.failures.is_empty(), "{:?}", tally.failures);
    assert!(tally.bytes > 0, "the elements carried are counted");

    assert_eq!(read(&mut target, "live:migrate:text").await, "hello");
    let mut fields = list(&mut target, "HKEYS", "live:migrate:hash", &[]).await;
    fields.sort();
    assert_eq!(
        fields,
        ["name", "role"],
        "every field crossed with its value"
    );
    assert_eq!(
        list(&mut target, "LRANGE", "live:migrate:list", &["0", "-1"]).await,
        ["one", "two", "three"],
        "a list keeps its order",
    );
    let mut members = list(&mut target, "SMEMBERS", "live:migrate:set", &[]).await;
    members.sort();
    assert_eq!(members, ["green", "red"]);
    assert_eq!(
        list(
            &mut target,
            "ZRANGE",
            "live:migrate:zset",
            &["0", "-1", "WITHSCORES"],
        )
        .await,
        ["one", "1", "two", "2"],
        "a sorted set keeps its scores",
    );
    assert_eq!(count(&mut target, "XLEN", "live:migrate:stream").await, 1);
    let remaining = pttl(&mut target, "live:migrate:expiring").await;
    assert!(
        (590_000..=600_000).contains(&remaining),
        "the expiry is carried over, not restarted: {remaining} ms left",
    );

    // A larger batch: enough keys for several concurrent slices, collections
    // longer than one rebuild page, and a non-string expiry.
    let (mut source, mut target) = pair(20, 21).await;
    let bulk: Vec<String> = (0..650)
        .map(|nth| format!("live:rebuild:bulk:{nth}"))
        .collect();
    for key in &bulk {
        seed(&mut source, &[&["SET", key.as_str(), "value"]]).await;
    }
    let fields: Vec<String> = (0..250).map(|nth| format!("field:{nth}")).collect();
    let values: Vec<String> = (0..250).map(|nth| format!("value:{nth}")).collect();
    let mut hset: Vec<&str> = vec!["HSET", "live:rebuild:hash"];
    for (field, value) in fields.iter().zip(&values) {
        hset.push(field.as_str());
        hset.push(value.as_str());
    }
    seed(&mut source, &[hset.as_slice()]).await;

    let items: Vec<String> = (0..250).map(|nth| format!("item:{nth}")).collect();
    let mut rpush: Vec<&str> = vec!["RPUSH", "live:rebuild:list"];
    rpush.extend(items.iter().map(String::as_str));
    seed(&mut source, &[rpush.as_slice()]).await;

    let members: Vec<String> = (0..250).map(|nth| format!("member:{nth}")).collect();
    let mut sadd: Vec<&str> = vec!["SADD", "live:rebuild:set"];
    sadd.extend(members.iter().map(String::as_str));
    seed(&mut source, &[sadd.as_slice()]).await;

    let scores: Vec<String> = (0..250).map(|nth| nth.to_string()).collect();
    let mut zadd: Vec<&str> = vec!["ZADD", "live:rebuild:zset"];
    for (member, score) in members.iter().zip(&scores) {
        zadd.push(score.as_str());
        zadd.push(member.as_str());
    }
    seed(&mut source, &[zadd.as_slice()]).await;

    for nth in 0..250 {
        let field = format!("field:{nth}");
        let value = format!("value:{nth}");
        seed(
            &mut source,
            &[&[
                "XADD",
                "live:rebuild:stream",
                "*",
                field.as_str(),
                value.as_str(),
            ]],
        )
        .await;
    }
    seed(
        &mut source,
        &[
            &["HSET", "live:rebuild:expiring-hash", "field", "value"],
            &["PEXPIRE", "live:rebuild:expiring-hash", "600000"],
        ],
    )
    .await;

    let tally = source
        .migrate(&mut target, &rebuild, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("the batch rebuild should finish");
    let total = (bulk.len() + 6) as u64;
    assert!(tally.done);
    assert_eq!(tally.scanned, total);
    assert_eq!(tally.moved, total);
    assert_eq!(tally.failed, 0, "{:?}", tally.failures);
    assert_eq!(
        target.dbsize().await.expect("dbsize should answer"),
        total,
        "every key of the batch is across, none twice",
    );
    assert_eq!(read(&mut target, &bulk[0]).await, "value");
    assert_eq!(read(&mut target, &bulk[bulk.len() - 1]).await, "value");
    assert_eq!(count(&mut target, "HLEN", "live:rebuild:hash").await, 250);
    assert_eq!(count(&mut target, "LLEN", "live:rebuild:list").await, 250);
    assert_eq!(count(&mut target, "SCARD", "live:rebuild:set").await, 250);
    assert_eq!(count(&mut target, "ZCARD", "live:rebuild:zset").await, 250);
    assert_eq!(count(&mut target, "XLEN", "live:rebuild:stream").await, 250);
    assert_eq!(
        text(
            &mut target,
            "HGET",
            "live:rebuild:hash",
            &[fields[249].as_str()]
        )
        .await,
        values[249],
        "every page of a hash crosses with its values",
    );
    assert_eq!(
        text(&mut target, "LINDEX", "live:rebuild:list", &["249"]).await,
        items[249],
        "a list longer than one page keeps its order",
    );
    assert_eq!(
        text(
            &mut target,
            "ZSCORE",
            "live:rebuild:zset",
            &[members[249].as_str()]
        )
        .await,
        scores[249],
        "a sorted set longer than one page keeps its scores",
    );
    let remaining = pttl(&mut target, "live:rebuild:expiring-hash").await;
    assert!(
        (590_000..=600_000).contains(&remaining),
        "a non-string expiry crosses too: {remaining} ms left",
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_rebuild_over_an_occupied_name_replaces_it_rather_than_merging() {
    let (mut source, mut target) = pair(22, 23).await;
    seed(
        &mut source,
        &[&["RPUSH", "live:migrate:merge", "one", "two", "three"]],
    )
    .await;
    let mut rebuild = options(MigrationConflict::Replace);
    rebuild.mode = MigrationMode::Rebuild;
    source
        .migrate(&mut target, &rebuild, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("the first rebuild should finish");
    assert_eq!(count(&mut target, "LLEN", "live:migrate:merge").await, 3);

    // A shorter list in the source must replace the longer copy, not be
    // appended to it: a rebuild writes with RPUSH, so the old value has to go.
    seed(
        &mut source,
        &[
            &["DEL", "live:migrate:merge"],
            &["RPUSH", "live:migrate:merge", "only"],
        ],
    )
    .await;
    source
        .migrate(&mut target, &rebuild, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("the replacing rebuild should finish");
    assert_eq!(
        list(&mut target, "LRANGE", "live:migrate:merge", &["0", "-1"]).await,
        ["only"],
        "the occupant was dropped before the copy was appended",
    );

    // Skip leaves the occupant and moves the rest; Suffix lands beside it.
    let (mut source, mut target) = pair(22, 23).await;
    seed(
        &mut source,
        &[
            &["SET", "live:migrate:clash", "from source"],
            &["RPUSH", "live:migrate:list", "one", "two"],
        ],
    )
    .await;
    seed(
        &mut target,
        &[&["SET", "live:migrate:clash", "already here"]],
    )
    .await;
    let mut skip = options(MigrationConflict::Skip);
    skip.mode = MigrationMode::Rebuild;
    let tally = source
        .migrate(&mut target, &skip, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("the skipping rebuild should finish");
    assert_eq!(tally.skipped, 1);
    assert_eq!(tally.conflicts, ["live:migrate:clash"]);
    assert_eq!(tally.moved, 1);
    assert_eq!(
        read(&mut target, "live:migrate:clash").await,
        "already here",
        "the occupant is left alone",
    );
    assert_eq!(count(&mut target, "LLEN", "live:migrate:list").await, 2);

    let (mut source, mut target) = pair(22, 23).await;
    seed(
        &mut source,
        &[&["SET", "live:migrate:clash", "from source"]],
    )
    .await;
    seed(
        &mut target,
        &[&["SET", "live:migrate:clash", "already here"]],
    )
    .await;
    let mut suffix = options(MigrationConflict::Suffix);
    suffix.mode = MigrationMode::Rebuild;
    let tally = source
        .migrate(&mut target, &suffix, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("the suffixing rebuild should finish");
    assert_eq!(tally.moved, 1);
    assert_eq!(tally.skipped, 0);
    assert_eq!(
        read(&mut target, "live:migrate:clash").await,
        "already here",
    );
    assert_eq!(
        read(&mut target, "live:migrate:clash-copy").await,
        "from source",
        "the rebuilt copy landed beside the occupant",
    );

    // An expiry deliberately left behind is not written for a rebuilt key.
    let (mut source, mut target) = pair(22, 23).await;
    seed(
        &mut source,
        &[&["SET", "live:migrate:fresh", "value", "EX", "600"]],
    )
    .await;
    let mut fresh = options(MigrationConflict::Replace);
    fresh.mode = MigrationMode::Rebuild;
    fresh.keep_ttl = false;
    source
        .migrate(&mut target, &fresh, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("the fresh rebuild should finish");
    assert_eq!(read(&mut target, "live:migrate:fresh").await, "value");
    assert_eq!(
        pttl(&mut target, "live:migrate:fresh").await,
        -1,
        "the expiry was dropped as asked",
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_copied_key_arrives_while_its_payload_stays_in_the_server() {
    let (mut source, mut target) = pair(26, 27).await;
    seed(&mut source, EVERY_TYPE).await;

    let tally = source
        .copy_to_db(
            &mut target,
            27,
            &options(MigrationConflict::Skip),
            0,
            &AtomicBool::new(false),
            |_| {},
        )
        .await
        .expect("the copy should finish");

    assert!(tally.done, "the walk came around to the start");
    assert_eq!(tally.scanned, EVERY_TYPE.len() as u64);
    assert_eq!(tally.moved, EVERY_TYPE.len() as u64);
    assert_eq!(tally.failed, 0, "a copied key that differs is a failure");
    assert!(tally.failures.is_empty(), "{:?}", tally.failures);
    assert_eq!(
        tally.bytes, 0,
        "the server copied: no payload was read here"
    );

    assert_eq!(read(&mut target, "live:migrate:text").await, "hello");
    assert_eq!(count(&mut target, "HLEN", "live:migrate:hash").await, 2);
    assert_eq!(count(&mut target, "LLEN", "live:migrate:list").await, 3);
    assert_eq!(count(&mut target, "SCARD", "live:migrate:set").await, 2);
    assert_eq!(count(&mut target, "ZCARD", "live:migrate:zset").await, 2);
    assert_eq!(count(&mut target, "XLEN", "live:migrate:stream").await, 1);
    let remaining = pttl(&mut target, "live:migrate:expiring").await;
    assert!(
        (590_000..=600_000).contains(&remaining),
        "a copy carries the expiry it found: {remaining} ms left",
    );

    // An occupant is left alone where the task asked to skip it, and a copy
    // asked not to carry its expiry is made permanent.
    let (mut source, mut target) = pair(26, 27).await;
    seed(
        &mut source,
        &[
            &["SET", "live:migrate:expiring", "gone soon", "EX", "600"],
            &["SET", "live:migrate:taken", "from the source"],
        ],
    )
    .await;
    seed(
        &mut target,
        &[&["SET", "live:migrate:taken", "already here"]],
    )
    .await;
    let mut fresh = options(MigrationConflict::Skip);
    fresh.keep_ttl = false;
    let tally = source
        .copy_to_db(&mut target, 27, &fresh, 0, &AtomicBool::new(false), |_| {})
        .await
        .expect("the copy should finish");
    assert_eq!(tally.skipped, 1);
    assert_eq!(tally.conflicts, ["live:migrate:taken"]);
    assert_eq!(
        read(&mut target, "live:migrate:taken").await,
        "already here",
        "nothing was written over it",
    );
    assert_eq!(
        pttl(&mut target, "live:migrate:expiring").await,
        -1,
        "the expiry was dropped as asked",
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_ticked_selection_copies_by_the_server_or_by_payload() {
    let (mut source, mut target) = pair(24, 25).await;
    seed(&mut source, EVERY_TYPE).await;
    let keys: Vec<String> = EVERY_TYPE
        .iter()
        .map(|command| command[1].to_string())
        .collect();
    let stopped = || false;

    // One server duplicating a value inside itself: nothing crosses this
    // process, and the source keeps every key it had.
    let tally = source
        .copy_keys_to_db(
            &mut target,
            25,
            &keys,
            &options(MigrationConflict::Replace),
            stopped,
            |_| {},
        )
        .await
        .expect("the server should copy the selection");
    assert_eq!(tally.moved, keys.len() as u64);
    assert_eq!(
        tally.bytes, 0,
        "the server copied: no payload was read here"
    );
    assert_eq!(read(&mut target, "live:migrate:text").await, "hello");
    assert_eq!(count(&mut target, "XLEN", "live:migrate:stream").await, 1);
    assert_eq!(
        count(&mut source, "LLEN", "live:migrate:list").await,
        3,
        "a copy leaves the source alone",
    );
    let remaining = pttl(&mut target, "live:migrate:expiring").await;
    assert!(
        (590_000..=600_000).contains(&remaining),
        "a copy carries the expiry it found: {remaining} ms left",
    );

    // Emptying the destination and going again through the other road: here the
    // payload travels, which is what two servers would have to do.
    let mut connection = target.inner();
    let _: () = redis::cmd("FLUSHDB")
        .query_async(&mut connection)
        .await
        .expect("flush the destination");
    drop(connection);

    let tally = source
        .copy_keys_into(
            &mut target,
            &keys,
            &options(MigrationConflict::Replace),
            stopped,
            |_| {},
        )
        .await
        .expect("the payload should cross");
    assert_eq!(tally.moved, keys.len() as u64);
    assert!(tally.bytes > 0, "a payload copy carries its bytes");
    assert_eq!(read(&mut target, "live:migrate:text").await, "hello");
    assert_eq!(count(&mut target, "LLEN", "live:migrate:list").await, 3);
    assert!(
        pttl(&mut target, "live:migrate:expiring").await > 0,
        "the expiry crossed with the payload",
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_ticked_selection_stops_between_chunks_and_keeps_what_landed() {
    let (mut source, mut target) = pair(28, 29).await;
    let keys: Vec<String> = (0..300)
        .map(|index| format!("live:ticked:{index}"))
        .collect();
    {
        let mut connection = source.inner();
        for key in &keys {
            let _: () = redis::cmd("SET")
                .arg(key)
                .arg("v")
                .query_async(&mut connection)
                .await
                .expect("seed one key of the selection");
        }
    }

    // A chunk is smaller than the selection, and the stop is asked between
    // chunks: the first one has already landed when the rest is called off.
    let mut small = options(MigrationConflict::Replace);
    small.chunk = 100;
    let asked = AtomicUsize::new(0);
    let tally = source
        .copy_keys_to_db(
            &mut target,
            29,
            &keys,
            &small,
            || asked.fetch_add(1, Ordering::Relaxed) >= 1,
            |_| {},
        )
        .await
        .expect("the copy should stop, not fail");

    assert!(tally.cancelled, "the run reports the stop it was asked for");
    assert_eq!(tally.moved, 100, "only the chunks before the stop crossed");
    let mut connection = target.inner();
    let present: i64 = redis::cmd("DBSIZE")
        .query_async(&mut connection)
        .await
        .expect("DBSIZE should answer");
    assert_eq!(present, 100, "what landed before the stop stayed landed");
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_moved_selection_leaves_the_source_and_arrives_whole() {
    let (mut source, mut target) = pair(30, 31).await;
    seed(&mut source, EVERY_TYPE).await;
    // One of the names is already taken where the selection is going, and the
    // task asks for the occupant to be skipped: that key has to stay behind.
    seed(
        &mut target,
        &[&["SET", "live:migrate:text", "already here"]],
    )
    .await;
    let keys: Vec<String> = EVERY_TYPE
        .iter()
        .map(|command| command[1].to_string())
        .collect();

    let mut landed: Vec<String> = Vec::new();
    let tally = source
        .move_keys_to_db(
            &mut target,
            31,
            &keys,
            &options(MigrationConflict::Skip),
            || false,
            |names| landed.extend_from_slice(names),
            |_| {},
        )
        .await
        .expect("the move should finish");

    assert_eq!(tally.moved, keys.len() as u64 - 1);
    assert_eq!(tally.conflicts, ["live:migrate:text"]);
    assert_eq!(tally.bytes, 0, "the server moved each value inside itself");
    assert_eq!(
        landed.len(),
        tally.moved as usize,
        "the names handed over are the ones the source gave up",
    );
    assert!(!landed.contains(&"live:migrate:text".to_string()));

    // The source kept the one the destination would not overwrite, and gave up
    // everything else.
    assert_eq!(read(&mut source, "live:migrate:text").await, "hello");
    assert_eq!(count(&mut source, "LLEN", "live:migrate:list").await, 0);
    assert_eq!(count(&mut source, "XLEN", "live:migrate:stream").await, 0);
    // The destination holds what crossed, expiry included, and left its own
    // occupant alone.
    assert_eq!(read(&mut target, "live:migrate:text").await, "already here");
    assert_eq!(count(&mut target, "HLEN", "live:migrate:hash").await, 2);
    assert_eq!(count(&mut target, "LLEN", "live:migrate:list").await, 3);
    let remaining = pttl(&mut target, "live:migrate:expiring").await;
    assert!(
        (590_000..=600_000).contains(&remaining),
        "a move carries the expiry it found: {remaining} ms left",
    );

    // A stop takes effect between chunks, and the slices already carried over
    // have had their originals dropped: each key is on exactly one side.
    let (mut source, mut target) = pair(30, 31).await;
    let keys: Vec<String> = (0..300)
        .map(|index| format!("live:moved:{index}"))
        .collect();
    {
        let mut connection = source.inner();
        for key in &keys {
            let _: () = redis::cmd("SET")
                .arg(key)
                .arg("v")
                .query_async(&mut connection)
                .await
                .expect("seed one key of the selection");
        }
    }
    let mut small = options(MigrationConflict::Replace);
    small.chunk = 100;
    let asked = AtomicUsize::new(0);
    let mut stopped_names = 0usize;
    let tally = source
        .move_keys_to_db(
            &mut target,
            31,
            &keys,
            &small,
            || asked.fetch_add(1, Ordering::Relaxed) >= 1,
            |names| stopped_names += names.len(),
            |_| {},
        )
        .await
        .expect("the move should stop, not fail");

    assert!(tally.cancelled);
    assert_eq!(tally.moved, 100);
    assert_eq!(stopped_names, 100);
    let mut source_connection = source.inner();
    let left: i64 = redis::cmd("DBSIZE")
        .query_async(&mut source_connection)
        .await
        .expect("DBSIZE should answer");
    let mut target_connection = target.inner();
    let arrived: i64 = redis::cmd("DBSIZE")
        .query_async(&mut target_connection)
        .await
        .expect("DBSIZE should answer");
    assert_eq!(
        left, 200,
        "the chunks after the stop are still on the source"
    );
    assert_eq!(arrived, 100, "the chunk before it had already landed");
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn the_estimate_counts_what_would_move_and_names_both_servers() {
    let (mut source, mut target) = pair(18, 19).await;
    seed(&mut source, EVERY_TYPE).await;
    seed(
        &mut target,
        &[
            &["SET", "live:migrate:text", "already here"],
            &["SET", "live:migrate:hash", "already here"],
        ],
    )
    .await;

    let estimate = source
        .estimate_migration(&mut target, &options(MigrationConflict::Skip))
        .await
        .expect("the estimate should answer");

    assert_eq!(
        estimate.keys,
        EVERY_TYPE.len() as u64,
        "a whole database counts exactly"
    );
    assert_eq!(
        estimate.sampled,
        EVERY_TYPE.len() as u64,
        "and is sampled in full"
    );
    assert!(estimate.bytes > 0, "a size is scaled from the sample");
    assert_eq!(
        estimate.occupied, 2,
        "the two names the destination holds are named as collisions",
    );
    assert!(
        !estimate.source_version.is_empty() && !estimate.target_version.is_empty(),
        "both servers are named by version: {} -> {}",
        estimate.source_version,
        estimate.target_version,
    );
    assert!(
        !estimate.target_too_old(),
        "the same server on both sides cannot be too old for itself",
    );

    // A glob is counted by walking, rather than read off DBSIZE.
    let mut scoped = options(MigrationConflict::Skip);
    scoped.pattern = Some("live:migrate:*".into());
    let estimate = source
        .estimate_migration(&mut target, &scoped)
        .await
        .expect("a pattern walk should finish");
    assert_eq!(
        estimate.keys,
        EVERY_TYPE.len() as u64,
        "every key in the database matches this glob, so the walk counts what DBSIZE reports",
    );
}
