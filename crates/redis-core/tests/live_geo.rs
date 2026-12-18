//! A geo index *is* a sorted set: `TYPE` answers `zset`, and the only way to tell
//! the two apart is to ask the server for coordinates and see whether the scores
//! decode. That question is worth answering against a real server, so these
//! tests seed real `GEOADD` positions. Ignored by default like the other live
//! tests: they need a Redis on `REDISCAT_LIVE_URL` (or
//! `redis://127.0.0.1:6399/0`) that they are free to flush.
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no --daemonize yes
//! cargo test -p redis-core --test live_geo -- --ignored
//! ```

use redis_core::RedisSession;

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
            .unwrap_or_else(|_| panic!("{} should succeed", command[0]));
    }
}

/// Beijing, Shanghai and Guangzhou as the server stores them.
const CITY_MEMBERS: [&str; 3] = ["beijing", "shanghai", "guangzhou"];

fn cities() -> Vec<String> {
    CITY_MEMBERS
        .iter()
        .map(|name| (*name).to_string())
        .collect()
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn geo_rows_decode_the_positions_a_geo_index_stores() {
    let mut session = session(4).await;
    seed(
        &mut session,
        &[
            &["GEOADD", "geo:shops", "116.4074", "39.9042", "beijing"],
            &["GEOADD", "geo:shops", "121.4737", "31.2304", "shanghai"],
            &["GEOADD", "geo:shops", "113.2644", "23.1291", "guangzhou"],
        ],
    )
    .await;

    let rows = session
        .geo_rows("geo:shops", &cities(), None)
        .await
        .expect("positions should read back");

    assert_eq!(rows.len(), 3, "one row per member asked for");
    assert_eq!(rows[0].member, "beijing");
    // The geohash score keeps roughly a millimetre of accuracy, so a thousandth
    // of a degree is well inside what the round trip should survive.
    assert!((rows[0].longitude.unwrap() - 116.4074).abs() < 0.001);
    assert!((rows[0].latitude.unwrap() - 39.9042).abs() < 0.001);
    assert!(rows[1].distance_m.is_none(), "no reference was named");
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn geo_rows_measure_distance_from_the_reference_member() {
    let mut session = session(6).await;
    seed(
        &mut session,
        &[
            &["GEOADD", "geo:shops", "116.4074", "39.9042", "beijing"],
            &["GEOADD", "geo:shops", "121.4737", "31.2304", "shanghai"],
            &["GEOADD", "geo:shops", "113.2644", "23.1291", "guangzhou"],
        ],
    )
    .await;

    let rows = session
        .geo_rows("geo:shops", &cities(), Some("beijing"))
        .await
        .expect("distances should read back");

    let metres = |name: &str| {
        rows.iter()
            .find(|row| row.member == name)
            .unwrap_or_else(|| panic!("{name} should be in the reply"))
            .distance_m
            .unwrap_or_else(|| panic!("{name} should have a distance from beijing"))
    };
    assert_eq!(metres("beijing"), 0.0, "a city is not far from itself");
    // Beijing to Shanghai is roughly 1067 km along a great circle; the server's
    // own haversine is close enough that a few kilometres is the real tolerance.
    assert!((metres("shanghai") - 1_067_000.0).abs() < 30_000.0);
    assert!(
        metres("guangzhou") > metres("shanghai"),
        "Guangzhou sits further south"
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn a_plain_sorted_set_reports_what_the_server_decodes() {
    let mut session = session(5).await;
    seed(
        &mut session,
        &[
            &["ZADD", "board:scores", "1", "alice", "2", "bob"],
            &["GEOADD", "geo:shops", "116.4074", "39.9042", "beijing"],
        ],
    )
    .await;

    // A leaderboard's scores are small integers, and Redis happily treats any
    // score below 2^52 as geohash bits. The reply therefore says where those
    // members are, and it is up to the grid to keep the raw score on screen so
    // the operator can see the "position" is an artefact, not a place.
    let members: Vec<String> = ["alice", "bob"]
        .iter()
        .map(|name| (*name).to_string())
        .collect();
    let rows = session
        .geo_rows("board:scores", &members, Some("alice"))
        .await
        .expect("a zset is not an error, just unlocatable");

    assert_eq!(rows.len(), 2);
    assert!(
        rows[0].longitude.is_some() && rows[0].latitude.is_some(),
        "score 1 decodes to a corner position, which is why the grid shows the score: {:?}",
        rows[0]
    );
    assert_eq!(rows[0].distance_m, Some(0.0), "measured from itself");
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn an_unknown_member_is_a_row_without_a_position() {
    let mut session = session(7).await;
    seed(
        &mut session,
        &[&["GEOADD", "geo:shops", "116.4074", "39.9042", "beijing"]],
    )
    .await;

    let unknown = vec!["nobody".to_string()];
    let missing = session
        .geo_rows("geo:shops", &unknown, Some("beijing"))
        .await
        .expect("an unknown member is a row, not a failure");
    assert_eq!(missing.len(), 1);
    assert_eq!(missing[0].member, "nobody");
    // A member the index does not hold is the one case the server answers nil
    // for, so the grid has a genuine "no position" to render as a dash.
    assert!(
        missing[0].longitude.is_none() && missing[0].latitude.is_none(),
        "a member that does not exist cannot be located: {:?}",
        missing[0]
    );
    assert!(
        missing[0].distance_m.is_none(),
        "and has no distance from anything"
    );
}

#[tokio::test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
async fn no_members_means_no_round_trip() {
    let mut session = session(8).await;
    let rows = session
        .geo_rows("geo:shops", &[], Some("beijing"))
        .await
        .expect("an empty page is not an error");
    assert!(rows.is_empty());
}
