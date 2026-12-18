//! Sentinel is the other mode no unit test can cover: which server is the
//! master, how many replicas a failover could promote, and how many votes the
//! sentinels could actually gather are all facts about a running deployment.
//! These tests read them from a real 1-master / 1-replica / 2-sentinel set and
//! check the two properties the app is built on — that a sentinel-mode
//! connection lands on a server which agrees it is the master, and that the
//! panel's questions are answered by a sentinel rather than by that master.
//!
//! Nothing here fails over or shuts anything down: a failover moves the master
//! under the test's feet, and `./scripts/test-sentinel.sh promote` is left as a
//! manual exercise instead.
//!
//! ```text
//! ./scripts/test-sentinel.sh start
//! cargo test -p redis-core --test live_sentinel -- --ignored
//! ./scripts/test-sentinel.sh stop
//! ```

use redis_core::{ConnectSecrets, RedisSession};
use rediscat_sdk::{ConnectionMode, ConnectionProfile};

fn env_address(name: &str, default: &str) -> (String, u16) {
    let value = std::env::var(name).unwrap_or_else(|_| default.to_string());
    let (host, port) = value
        .rsplit_once(':')
        .unwrap_or_else(|| panic!("{name} should be host:port, got {value}"));
    (host.to_string(), port.parse().expect("a numeric port"))
}

/// The sentinel to ask, which is also the sentinel the profile connects through.
fn sentinel_seed() -> (String, u16) {
    env_address("REDISCAT_SENTINEL_SEED", "127.0.0.1:26380")
}

fn master_name() -> String {
    std::env::var("REDISCAT_SENTINEL_MASTER").unwrap_or_else(|_| "mymaster".into())
}

/// The server the test set was built around, so "the sentinel resolved the
/// right master" has something other than its own answer to be checked against.
fn configured_master() -> String {
    std::env::var("REDISCAT_SENTINEL_MASTER_ADDR").unwrap_or_else(|_| "127.0.0.1:6380".into())
}

fn profile(host: String, port: u16) -> ConnectionProfile {
    ConnectionProfile {
        name: "Live sentinel".into(),
        host,
        port,
        mode: ConnectionMode::Sentinel,
        sentinel_master: Some(master_name()),
        ..ConnectionProfile::default()
    }
}

/// A session with the sentinel itself, not with the server it watches.
async fn seed_session() -> RedisSession {
    let (host, port) = sentinel_seed();
    RedisSession::connect_sentinel_seed(&profile(host, port), None)
        .await
        .expect("a sentinel at REDISCAT_SENTINEL_SEED; start one with ./scripts/test-sentinel.sh")
}

#[tokio::test]
#[ignore = "needs a throwaway sentinel set from ./scripts/test-sentinel.sh"]
async fn a_sentinel_connection_lands_on_a_server_that_agrees_it_is_the_master() {
    let (host, port) = sentinel_seed();
    let mut session = RedisSession::connect(&profile(host, port), &ConnectSecrets::default())
        .await
        .expect("the sentinel should resolve a master this client can talk to");
    let described = session
        .describe()
        .await
        .expect("the resolved master should answer PING and INFO");
    assert_eq!(
        described.role.as_deref(),
        Some("master"),
        "redis-rs asks the server it was pointed at whether it is the master, so a \
         sentinel mid-failover cannot hand this client a node it has demoted",
    );

    // And the address the sentinels are sending clients to is the server this
    // connection settled on, not some other node they have taken to preferring.
    let mut seed = seed_session().await;
    let topology = seed
        .sentinel_topology(&master_name())
        .await
        .expect("the sentinel should answer SENTINEL MASTER");
    let master = topology.master.expect("the watched master should be named");
    assert_eq!(master.address, configured_master());
}

#[tokio::test]
#[ignore = "needs a throwaway sentinel set from ./scripts/test-sentinel.sh"]
async fn a_sentinel_names_the_master_its_replicas_and_its_own_peers() {
    let mut session = seed_session().await;
    let topology = session
        .sentinel_topology(&master_name())
        .await
        .expect("SENTINEL MASTER, REPLICAS and SENTINELS should answer");

    assert_eq!(topology.master_name, master_name());
    let Some(master) = topology.master.as_ref() else {
        panic!("the set has a master");
    };
    assert_eq!(master.name, master_name());
    assert_eq!(master.role_reported, "master");
    assert!(master.link_up, "a reachable master is not flagged down");
    assert!(master.flags.iter().any(|flag| flag == "master"));
    assert!(master.quorum >= 1, "the set is configured with a quorum");
    assert!(master.down_after_ms > 0);
    assert!(master.failover_timeout_ms > 0);
    assert!(!master.run_id.is_empty(), "the master has been identified");

    // The replica list is the panel's whole point: it comes from the sentinel,
    // not from asking the master, which answers nothing about its replicas.
    let (replica_host, replica_port) = env_address("REDISCAT_SENTINEL_REPLICA", "127.0.0.1:6381");
    let replica_address = format!("{replica_host}:{replica_port}");
    let replica = topology
        .replicas
        .iter()
        .find(|candidate| candidate.address == replica_address)
        .unwrap_or_else(|| panic!("{replica_address} should be listed: {topology:?}"));
    assert_eq!(replica.role_reported, "slave");
    assert!(replica.link_up, "the sentinel can reach the replica");
    assert!(
        replica.master_link_ok,
        "and the replica's own link to the master is up"
    );

    // The peers are who a failover needs votes from, so their count and their
    // reachability are what the panel has to show honestly.
    let (seed_host, seed_port) = sentinel_seed();
    assert!(
        !topology
            .sentinels
            .iter()
            .any(|peer| peer.address == format!("{seed_host}:{seed_port}")),
        "a sentinel does not list itself among the peers",
    );
    assert!(
        !topology.sentinels.is_empty(),
        "the second sentinel should be discovered: {:?}",
        topology.sentinels,
    );
    for peer in &topology.sentinels {
        assert!(peer.link_up, "{} is reachable", peer.address);
        assert!(
            peer.voted_leader.is_none(),
            "{} has voted for no leader, since no election is running",
            peer.address,
        );
        assert!(
            peer.flags.iter().any(|flag| flag == "sentinel"),
            "a peer is flagged as a sentinel"
        );
    }
}

#[tokio::test]
#[ignore = "needs a throwaway sentinel set from ./scripts/test-sentinel.sh"]
async fn a_name_nobody_watches_reads_as_an_empty_topology_rather_than_as_a_failure() {
    let mut session = seed_session().await;
    // 6.2 answers `SENTINEL MASTER nosuchname` with an error, not with a nil, so
    // the distinction between "nothing watches that" and "I cannot reach you"
    // has to be made by reading the message.
    let topology = session
        .sentinel_topology("rediscat-no-such-master")
        .await
        .expect("an unknown master name is an empty answer, not a broken connection");
    assert_eq!(topology.master_name, "rediscat-no-such-master");
    assert!(topology.master.is_none());
    assert!(topology.replicas.is_empty());
    assert!(topology.sentinels.is_empty());
}

#[tokio::test]
#[ignore = "needs a throwaway sentinel set from ./scripts/test-sentinel.sh"]
async fn a_sentinel_answers_nothing_a_master_would() {
    let session = seed_session().await;
    let outcome = redis::cmd("SELECT")
        .arg(1)
        .query_async::<redis::Value>(&mut session.inner())
        .await;
    assert!(
        outcome.is_err(),
        "the session is a sentinel's, and a sentinel has no databases to select — \
         which is why the seed URL carries none",
    );
}
