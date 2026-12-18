//! A sentinel failover is a fact about a running sentinel group: the replica
//! only becomes the master everywhere if the sentinels agree on the new
//! configuration, reconfigure the old master, and let it rejoin as a replica.
//! This test drives one against the pair `./scripts/test-sentinel.sh` starts,
//! puts the original master back, and then asks a sentinel to forget and
//! rediscover the group.
//!
//! ```text
//! ./scripts/test-sentinel.sh start
//! cargo test -p redis-core --test live_sentinel_ops -- --ignored
//! ./scripts/test-sentinel.sh stop
//! ```

use std::time::{Duration, Instant};

use redis_core::RedisSession;
use rediscat_sdk::{ConnectionMode, ConnectionProfile, SentinelTopology};

const MASTER_NAME: &str = "mymaster";

fn sentinel_profile() -> ConnectionProfile {
    let port = std::env::var("REDISCAT_SENTINEL_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(26380);
    ConnectionProfile {
        name: "Live sentinel".into(),
        host: "127.0.0.1".into(),
        port,
        mode: ConnectionMode::Sentinel,
        sentinel_master: Some(MASTER_NAME.into()),
        ..ConnectionProfile::default()
    }
}

async fn sentinel_session() -> RedisSession {
    RedisSession::connect_sentinel_seed(&sentinel_profile(), None)
        .await
        .expect("a sentinel at 127.0.0.1:26380; start one with ./scripts/test-sentinel.sh")
}

/// Polls until the sentinel names `address` the master, and answers with the
/// topology that said so.
async fn wait_for_master(session: &mut RedisSession, address: &str) -> SentinelTopology {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let topology = session
            .sentinel_topology(MASTER_NAME)
            .await
            .expect("SENTINEL MASTER should answer");
        if topology
            .master
            .as_ref()
            .is_some_and(|entry| entry.address == address)
        {
            return topology;
        }
        assert!(
            Instant::now() < deadline,
            "the sentinel never named {address} the master of {MASTER_NAME}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Polls until `address` is listed as a replica whose link is healthy. A
/// demoted master reconnects as a replica after the sentinels reconfigure it,
/// and only then can it be promoted in its turn.
async fn wait_for_replica(session: &mut RedisSession, address: &str) -> SentinelTopology {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let topology = session
            .sentinel_topology(MASTER_NAME)
            .await
            .expect("SENTINEL REPLICAS should answer");
        if topology
            .replicas
            .iter()
            .any(|entry| entry.address == address && entry.link_up && entry.master_link_ok)
        {
            return topology;
        }
        assert!(
            Instant::now() < deadline,
            "{address} never rejoined as a healthy replica of {MASTER_NAME}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

#[tokio::test]
#[ignore = "needs the sentinel group from ./scripts/test-sentinel.sh"]
async fn a_failover_moves_the_master_and_a_reset_rediscovers_it() {
    let mut session = sentinel_session().await;
    let topology = session
        .sentinel_topology(MASTER_NAME)
        .await
        .expect("SENTINEL MASTER should answer");
    let master = topology
        .master
        .expect("the sentinel watches a master")
        .address;
    let replica = topology
        .replicas
        .iter()
        .find(|entry| entry.link_up)
        .expect("the master should have a replica to promote")
        .address
        .clone();
    assert_ne!(master, replica, "a failover needs two distinct servers");

    // Promote the replica: the sentinel picks the best offset, and the old
    // master is reconfigured to copy the new one.
    session
        .sentinel_failover(MASTER_NAME)
        .await
        .expect("SENTINEL FAILOVER should be accepted");
    wait_for_master(&mut session, &replica).await;
    wait_for_replica(&mut session, &master).await;

    // Put the original master back, so the suite leaves the group as it found
    // it and a second run starts from the same arrangement.
    session
        .sentinel_failover(MASTER_NAME)
        .await
        .expect("the old master should be promoted in its turn");
    wait_for_master(&mut session, &master).await;
    wait_for_replica(&mut session, &replica).await;

    // RESET drops the sentinel's own view and rediscovers it from the other
    // sentinels and from INFO; the master it settles on is the same one.
    let reset = session
        .sentinel_reset(MASTER_NAME)
        .await
        .expect("SENTINEL RESET should answer with a count");
    assert!(
        reset >= 1,
        "one master was watched and should have been reset, got {reset}"
    );
    let rediscovered = wait_for_master(&mut session, &master).await;
    assert_eq!(rediscovered.master_name, MASTER_NAME);
    wait_for_replica(&mut session, &replica).await;
}
