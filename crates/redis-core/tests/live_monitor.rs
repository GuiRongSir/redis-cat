//! `MONITOR` is a socket mode and a text format no unit test can reach: the line
//! layout is whatever the server decided, and the framing of a status reply is
//! not something a parser can be trusted on from memory. These tests read a real
//! stream. Ignored by default like the other live tests: they need a Redis on
//! `REDISCAT_LIVE_URL` (or `redis://127.0.0.1:6399/0`) that they are free to
//! flush.
//!
//! One thing about `MONITOR` shapes every test below: it reports the whole
//! server, not the database its socket selected. So each test runs its commands
//! in a database of its own and keeps the lines carrying that number — which is
//! also why the interface needs a database column at all.
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no --daemonize yes
//! cargo test -p redis-core --test live_monitor -- --ignored
//! ```

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use redis_core::{MonitorSource, RedisSession, parse_monitor_line};
use rediscat_sdk::MonitorLine;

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

async fn monitor(db: u8) -> MonitorSource {
    MonitorSource::connect_url(&url(db))
        .await
        .expect("a live server that answers MONITOR")
}

async fn run(session: &mut RedisSession, command: &[&str]) {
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

/// Opens the stream, runs `commands` in `db`, and returns the lines that came
/// from that database — every command in `want` included.
async fn capture(db: u8, commands: &[&[&str]], want: &[&str]) -> Vec<MonitorLine> {
    let reported = u16::from(db);
    let mut ordinary = session(db).await;
    run(&mut ordinary, &["FLUSHDB"]).await;

    let mut source = monitor(db).await;
    // The stream is open before the commands run, so everything it reports after
    // this point is something the server was asked to do while it was listening.
    for command in commands {
        run(&mut ordinary, command).await;
    }

    let from_this_database = |line: &MonitorLine| line.db == reported;
    let read = tokio::time::timeout(Duration::from_secs(5), async move {
        let mut ours = Vec::new();
        while let Some(raw) = source.next_line().await {
            let Some(line) = parse_monitor_line(&raw) else {
                continue;
            };
            if !from_this_database(&line) {
                continue;
            }
            // The handshake's own `SELECT` is the first line the server reports;
            // keeping it would make a test pass on a command it never ran.
            if line.command != "SELECT" {
                ours.push(line);
            }
            if want
                .iter()
                .all(|name| ours.iter().any(|line| &line.command == name))
            {
                return ours;
            }
        }
        ours
    })
    .await;
    read.unwrap_or_else(|_| panic!("the server never reported what it was asked to do"))
}

fn find(lines: &[MonitorLine], command: &str) -> MonitorLine {
    lines
        .iter()
        .find(|line| line.command == command)
        .unwrap_or_else(|| panic!("no {command} line in {:?}", names(lines)))
        .clone()
}

fn names(lines: &[MonitorLine]) -> Vec<&str> {
    lines.iter().map(|line| line.command.as_str()).collect()
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn the_stream_reports_the_commands_the_server_ran() {
    let lines = capture(
        9,
        &[
            &["SET", "monitor:key", "hello"],
            &["LPUSH", "monitor:list", "a", "b"],
        ],
        &["SET", "LPUSH"],
    )
    .await;

    let set = find(&lines, "SET");
    assert_eq!(set.args_preview, "monitor:key hello");
    assert_eq!(set.arg_count, 2);
    // The peer address is what tells two clients of the same server apart.
    assert!(
        set.client.contains(':'),
        "address expected, got {}",
        set.client
    );

    let push = find(&lines, "LPUSH");
    assert_eq!(push.args_preview, "monitor:list a b");
    assert_eq!(push.arg_count, 3);
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn the_clock_on_the_line_is_the_clock_the_command_ran_at() {
    let lines = capture(10, &[&["GET", "monitor:key"]], &["GET"]).await;
    let line = find(&lines, "GET");
    // Microseconds, not milliseconds: reading the field one scale off would put
    // the command five decades away from now.
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("a system clock after 1970")
        .as_micros() as i64;
    assert!(
        (now - line.at_us).abs() < 60_000_000,
        "line clock {} is nowhere near now ({now})",
        line.at_us
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn quotes_and_newlines_survive_the_escape_the_server_prints() {
    let lines = capture(11, &[&["SET", "monitor:odd", "a\"b\nc"]], &["SET"]).await;
    let set = find(&lines, "SET");
    // `sdscatrepr` writes `\"` and `\n`; reading them back is the whole point of
    // showing the operand at all.
    assert_eq!(set.args_preview, "monitor:odd a\"b\nc");
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_script_runs_as_the_lua_client() {
    let lines = capture(
        12,
        &[
            &["SET", "monitor:seed", "1"],
            &[
                "EVAL",
                "return redis.call('get', KEYS[1])",
                "1",
                "monitor:seed",
            ],
        ],
        // The server reports `EVAL` before it runs the script, so waiting for the
        // command alone would judge the stream before the line under test exists.
        &["EVAL", "get"],
    )
    .await;
    // The command a script calls is run by the server rather than by a peer
    // address, and saying so is the difference between a mystery client and an
    // explained one.
    let inner = lines
        .iter()
        .find(|line| line.command == "get" && line.client == "lua")
        .unwrap_or_else(|| panic!("no lua line in {:?}", names(&lines)));
    assert_eq!(inner.args_preview, "monitor:seed");
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn the_lines_of_one_session_arrive_in_the_order_the_server_ran_them() {
    let lines = capture(
        13,
        &[
            &["SET", "monitor:a", "1"],
            &["SET", "monitor:b", "2"],
            &["DEL", "monitor:a", "monitor:b"],
        ],
        &["DEL"],
    )
    .await;
    // The intervals the grid shows are only worth drawing if the clock on the
    // lines runs forward.
    assert!(
        lines.windows(2).all(|pair| pair[0].at_us <= pair[1].at_us),
        "the server sent a line from the past: {:?}",
        lines.iter().map(|line| line.at_us).collect::<Vec<_>>()
    );
    // Only the commands this test ordered: a newer library may introduce itself
    // to the server (`CLIENT SETINFO`) and that is not part of the question.
    let ordered: Vec<&str> = names(&lines)
        .into_iter()
        .filter(|name| matches!(*name, "SET" | "DEL"))
        .collect();
    assert_eq!(ordered, ["SET", "SET", "DEL"]);
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn one_stream_covers_the_whole_server_not_the_database_it_selected() {
    let watched = 14;
    let elsewhere = 15;
    let mut source = monitor(watched).await;
    let mut ordinary = session(watched).await;
    let mut other = session(elsewhere).await;
    run(&mut ordinary, &["SET", "monitor:watched", "1"]).await;
    run(&mut other, &["SET", "monitor:elsewhere", "1"]).await;

    let seen = tokio::time::timeout(Duration::from_secs(5), async move {
        let watched = u16::from(watched);
        let elsewhere = u16::from(elsewhere);
        let mut dbs = Vec::new();
        while let Some(raw) = source.next_line().await {
            let Some(line) = parse_monitor_line(&raw) else {
                continue;
            };
            // The rest of this file runs commands against the same server, so
            // only the two databases asked about count as an answer.
            if line.command == "SET" && (line.db == watched || line.db == elsewhere) {
                dbs.push((line.db, line.args_preview));
            }
            if dbs.len() >= 2 {
                return dbs;
            }
        }
        dbs
    })
    .await
    .expect("the stream carried neither command");

    // The database column is what makes this readable rather than misleading:
    // one socket, two databases, and no way to tell them apart without it.
    assert_eq!(
        seen,
        vec![
            (u16::from(watched), "monitor:watched 1".to_string()),
            (u16::from(elsewhere), "monitor:elsewhere 1".to_string()),
        ]
    );
}
