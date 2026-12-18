//! A cluster is the one mode no unit test can cover: the node table, the slot
//! ownership and where a key actually land are all facts about a running
//! server. These tests read them from a real 3-master / 3-replica cluster and
//! check the two properties the app is built on — that `CLUSTER NODES` can be
//! parsed into a complete, non-overlapping slot map, and that a key is found by
//! scanning the master that owns its slot, which is what makes a per-master
//! fan-out the only way to see a whole cluster keyspace.
//!
//! Nothing here flushes or deletes: the suites run in parallel against the same
//! throwaway cluster and each only asserts about the keys it wrote itself.
//!
//! ```text
//! ./scripts/test-cluster.sh start
//! cargo test -p redis-core --test live_cluster -- --ignored
//! ./scripts/test-cluster.sh stop
//! ```

use std::collections::{BTreeMap, HashSet};

use redis_core::{ConnectSecrets, RedisSession, node_profile};
use rediscat_sdk::{ClusterRole, ConnectionMode, ConnectionProfile};

fn seed() -> (String, u16) {
    let value = std::env::var("REDISCAT_CLUSTER_SEED").unwrap_or_else(|_| "127.0.0.1:7001".into());
    let (host, port) = value
        .rsplit_once(':')
        .unwrap_or_else(|| panic!("REDISCAT_CLUSTER_SEED should be host:port, got {value}"));
    (
        host.to_string(),
        port.parse().expect("seed port should be a number"),
    )
}

fn cluster_profile() -> ConnectionProfile {
    let (host, port) = seed();
    ConnectionProfile {
        name: "Live cluster".into(),
        host,
        port,
        mode: ConnectionMode::Cluster,
        ..ConnectionProfile::default()
    }
}

async fn cluster_session() -> RedisSession {
    RedisSession::connect(&cluster_profile(), &ConnectSecrets::default())
        .await
        .expect("a cluster at REDISCAT_CLUSTER_SEED; start one with ./scripts/test-cluster.sh")
}

/// A session pinned to one node, so `SCAN` walks that node's own keyspace.
async fn node_session(address: &str) -> RedisSession {
    let profile = node_profile(&cluster_profile(), address)
        .unwrap_or_else(|_| panic!("{address} should be a diallable node address"));
    RedisSession::connect(&profile, &ConnectSecrets::default())
        .await
        .unwrap_or_else(|_| panic!("node {address} should answer"))
}

async fn write(session: &mut RedisSession, key: &str) {
    let _: redis::Value = redis::cmd("SET")
        .arg(key)
        .arg("1")
        .query_async(&mut session.inner())
        .await
        .unwrap_or_else(|_| panic!("SET {key} should be answered"));
}

/// Every key one node holds, by its own cursor walk.
async fn keys_of(session: &mut RedisSession) -> HashSet<String> {
    let mut keys = HashSet::new();
    let mut cursor = 0u64;
    loop {
        let batch = session
            .scan(cursor, 500)
            .await
            .expect("SCAN should be answered");
        keys.extend(batch.keys);
        cursor = batch.cursor;
        if cursor == 0 {
            return keys;
        }
    }
}

#[tokio::test]
#[ignore = "needs a throwaway cluster from ./scripts/test-cluster.sh"]
async fn a_live_cluster_reports_every_member_and_the_slots_it_owns() {
    let mut session = cluster_session().await;
    let topology = session
        .cluster_topology()
        .await
        .expect("CLUSTER INFO and NODES should answer");

    assert_eq!(topology.state, "ok", "a formed cluster says so");
    assert_eq!(topology.slots_fail, 0);
    assert_eq!(
        topology.slots_assigned, 16384,
        "the test cluster covers the whole range",
    );

    assert_eq!(topology.nodes.len() as u16, topology.known_nodes);
    let masters = topology.masters().count() as u16;
    let replicas = topology
        .nodes
        .iter()
        .filter(|node| node.role == ClusterRole::Replica)
        .count() as u16;
    assert_eq!(masters, topology.cluster_size, "size counts masters only");
    assert_eq!(replicas, topology.known_replicas);
    assert_eq!(
        topology.nodes.iter().filter(|node| node.myself).count(),
        1,
        "one node is the one being asked",
    );
    for replica in topology
        .nodes
        .iter()
        .filter(|node| node.role == ClusterRole::Replica)
    {
        assert!(
            replica.slot_ranges.is_empty(),
            "{} serves no slots itself",
            replica.address,
        );
    }

    // The map is only usable for routing if no slot is orphaned and none is
    // claimed twice, so both are checked over all 16384 of them.
    let mut owners = vec![0u32; 16384];
    for master in topology.masters() {
        for range in &master.slot_ranges {
            for slot in range.start..=range.end {
                owners[usize::from(slot)] += 1;
            }
        }
    }
    assert!(
        owners.iter().all(|count| *count == 1),
        "every slot has exactly one master: {:?}",
        owners.iter().filter(|count| **count != 1).count(),
    );
}

#[tokio::test]
#[ignore = "needs a throwaway cluster from ./scripts/test-cluster.sh"]
async fn every_key_is_found_on_the_master_that_owns_its_slot() {
    let mut session = cluster_session().await;
    let topology = session
        .cluster_topology()
        .await
        .expect("CLUSTER INFO and NODES should answer");

    let keys: Vec<String> = (0..12)
        .map(|index| format!("rediscat-live-{index}"))
        .chain(["rediscat-tagged-{fixed}".into()])
        .collect();
    for key in &keys {
        write(&mut session, key).await;
    }

    // Ask the server where each key goes, then group by that answer: a hash tag
    // must pull its keys onto one master, and the rest must spread out.
    let mut by_owner: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for key in &keys {
        let slot = session
            .cluster_keyslot(key)
            .await
            .unwrap_or_else(|_| panic!("CLUSTER KEYSLOT should answer for {key}"));
        let owner = topology
            .master_for_slot(slot)
            .unwrap_or_else(|| panic!("slot {slot} should have a master"));
        by_owner
            .entry(owner.address.clone())
            .or_default()
            .push(key.clone());
    }
    assert!(
        by_owner.len() > 1,
        "plain keys should spread over masters: {by_owner:?}",
    );
    assert_eq!(
        by_owner
            .values()
            .filter(|owned| owned.iter().any(|key| key.contains("{fixed}")))
            .count(),
        1,
        "a hash tag pins its keys to one master",
    );

    // Each master is scanned on its own connection — the only way that sees its
    // keys at all — and every key written must turn up exactly once across them:
    // once on the master owning its slot and nowhere else.
    let mut scanned: BTreeMap<&str, HashSet<String>> = BTreeMap::new();
    for address in by_owner.keys() {
        let mut node = node_session(address).await;
        scanned.insert(address.as_str(), keys_of(&mut node).await);
    }
    for key in &keys {
        let holders: Vec<&&str> = scanned
            .iter()
            .filter(|(_, found)| found.contains(key))
            .map(|(address, _)| address)
            .collect();
        assert_eq!(
            holders.len(),
            1,
            "{key} should live on exactly one master, found on {holders:?}",
        );
        let expected = by_owner
            .iter()
            .find(|(_, owned)| owned.contains(key))
            .map(|(address, _)| address.clone())
            .expect("the slot map assigned every key to a master");
        assert_eq!(
            holders[0].to_string(),
            expected,
            "{key} was found on a node other than its slot's owner",
        );
    }

    let total: usize = by_owner.values().map(Vec::len).sum();
    assert_eq!(total, keys.len(), "no key lost between slot and owner");
}
