//! A reshard and a failover are facts about a running cluster: the slot moves
//! only if the import/migrate handshake is spelled in the order the servers
//! expect, and a replica only takes over if its promotion reaches the rest of
//! the cluster. This test drives both against the 3-master / 3-replica cluster
//! `./scripts/test-cluster.sh` starts, and puts the cluster back the way it
//! found it.
//!
//! Both operations live in one test on purpose: they change the same node
//! table, and running them side by side would make one's topology assertions
//! depend on the other's timing.
//!
//! ```text
//! ./scripts/test-cluster.sh start
//! cargo test -p redis-core --test live_cluster_ops -- --ignored
//! ./scripts/test-cluster.sh stop
//! ```
//!

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use redis_core::{
    ConnectSecrets, MigrateAuth, RedisSession, node_profile, parse_node_address, reshard_step,
};
use rediscat_sdk::{ClusterRole, ClusterTopology, CommandValue, ConnectionMode, ConnectionProfile};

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

async fn node_session(address: &str) -> RedisSession {
    let profile = node_profile(&cluster_profile(), address)
        .unwrap_or_else(|_| panic!("{address} should be a diallable node address"));
    RedisSession::connect(&profile, &ConnectSecrets::default())
        .await
        .unwrap_or_else(|_| panic!("node {address} should answer"))
}

async fn write(session: &mut RedisSession, args: &[&str]) {
    let owned: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
    session
        .execute(&owned)
        .await
        .unwrap_or_else(|error| panic!("{} should be answered: {error}", args[0]));
}

/// Polls a node's own view until that node reports `role` for itself.
///
/// The node that answered is read instead of a cluster connection: `CLUSTER
/// NODES` takes no key, so a cluster connection routes it to whichever node
/// answers first, and that node may still be showing a table from before the
/// handshake.
async fn wait_for_role(address: &str, role: ClusterRole) -> ClusterTopology {
    let mut session = node_session(address).await;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let topology = session
            .cluster_topology()
            .await
            .expect("the node should still answer CLUSTER NODES");
        if topology
            .nodes
            .iter()
            .any(|node| node.myself && node.role == role)
        {
            return topology;
        }
        assert!(
            Instant::now() < deadline,
            "{address} did not become a {role:?} in time"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Reads one `key:value` line out of an `INFO` reply.
fn info_field<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    text.lines()
        .find_map(|line| line.strip_prefix(key)?.strip_prefix(':'))
}

async fn replication_info(session: &mut RedisSession) -> String {
    let info = session
        .execute(&["INFO".to_string(), "replication".to_string()])
        .await
        .expect("INFO replication should answer");
    match info.value {
        CommandValue::String { value } => value,
        other => panic!("INFO should answer as text, got {other:?}"),
    }
}

/// Waits until the master reports the replica as online.
///
/// A graceful `CLUSTER FAILOVER` is a handshake: the replica asks its master to
/// pause the stream and promote it, and the master ignores the request from a
/// replica it has not marked online yet. The replica's own
/// `master_link_status` turns `up` before the master's table agrees, and the
/// command answers `OK` either way, so the master is what has to be asked.
async fn wait_for_replica_online(replica: &str) {
    let mut session = node_session(replica).await;
    let deadline = Instant::now() + Duration::from_secs(20);
    let (host, master_port) = loop {
        let info = replication_info(&mut session).await;
        if let (Some(host), Some(port)) = (
            info_field(&info, "master_host"),
            info_field(&info, "master_port"),
        ) {
            break (host.to_string(), port.to_string());
        }
        assert!(
            Instant::now() < deadline,
            "{replica} never learned which master it copies"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let (_, replica_port) =
        parse_node_address(replica).unwrap_or_else(|| panic!("{replica} should be diallable"));
    let master = format!("{host}:{master_port}");
    let mut master_session = node_session(&master).await;
    let wanted = format!("ip={host},port={replica_port}");
    loop {
        let info = replication_info(&mut master_session).await;
        if info.lines().any(|line| {
            line.starts_with("slave") && line.contains(&wanted) && line.contains("state=online")
        }) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{master} never finished syncing {replica}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Asks a replica to take over, and asks again if the handshake was missed.
///
/// A graceful failover that the master does not honour fails silently: the
/// command answers `OK`, nothing is promoted, and the replica gives up after
/// five seconds. Retrying once the master has seen the replica online is what
/// makes the second promotion land.
async fn take_over(address: &str) -> ClusterTopology {
    let mut session = node_session(address).await;
    for attempt in 1..=3 {
        wait_for_replica_online(address).await;
        session
            .cluster_failover(false)
            .await
            .expect("a graceful failover should be accepted by the replica");
        let deadline = Instant::now() + Duration::from_secs(7);
        loop {
            let topology = session
                .cluster_topology()
                .await
                .expect("the replica should still answer CLUSTER NODES");
            if topology
                .nodes
                .iter()
                .any(|node| node.myself && node.role == ClusterRole::Master)
            {
                return topology;
            }
            if Instant::now() > deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(
            attempt < 3,
            "{address} never took over after {attempt} attempts"
        );
    }
    unreachable!("the loop either returns or gives up")
}

/// Polls a node's own view until `slot` is reported as owned by `expected`.
/// Ownership is agreed through the epoch, so it moves a moment after the
/// failover returns.
async fn wait_for_slot_owner(observer: &str, slot: u16, expected: &str) -> ClusterTopology {
    let mut session = node_session(observer).await;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let topology = session
            .cluster_topology()
            .await
            .expect("the observer should still answer CLUSTER NODES");
        if topology
            .master_for_slot(slot)
            .is_some_and(|node| node.address == expected)
        {
            return topology;
        }
        assert!(
            Instant::now() < deadline,
            "slot {slot} did not return to {expected} in time"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
#[ignore = "needs the cluster from ./scripts/test-cluster.sh"]
async fn a_slot_changes_hands_and_a_replica_takes_over_and_both_are_put_back() {
    let mut cluster = cluster_session().await;
    let topology = cluster
        .cluster_topology()
        .await
        .expect("CLUSTER INFO and CLUSTER NODES");

    // Keys written through the cluster land on whichever master owns their
    // slot; asking the server for each slot is what says which ones to move,
    // rather than a second CRC16 that could disagree with it.
    let mut by_slot: BTreeMap<u16, Vec<String>> = BTreeMap::new();
    for index in 0..120 {
        let key = format!("rediscat:ops:{index}");
        let value = format!("value-{index}");
        let slot = cluster
            .cluster_keyslot(&key)
            .await
            .expect("CLUSTER KEYSLOT should answer");
        write(&mut cluster, &["SET", &key, &value]).await;
        by_slot.entry(slot).or_default().push(key);
    }

    // A master with keys to give up, and another master to take them.
    let mut per_master: BTreeMap<String, Vec<u16>> = BTreeMap::new();
    for slot in by_slot.keys() {
        if let Some(owner) = topology.master_for_slot(*slot) {
            per_master
                .entry(owner.address.clone())
                .or_default()
                .push(*slot);
        }
    }
    let (source, slots) = per_master
        .into_iter()
        .max_by_key(|(_, slots)| slots.len())
        .expect("the keys written should all land on a master with slots");
    let source_node = topology
        .nodes
        .iter()
        .find(|node| node.address == source)
        .expect("the owner of a slot is in the node table")
        .clone();
    let target_node = topology
        .masters()
        .find(|node| node.address != source)
        .expect("a reshard needs a second master to move slots to")
        .clone();
    let (target_host, target_port) =
        parse_node_address(&target_node.address).expect("the target address should be diallable");

    let slots: Vec<u16> = slots.into_iter().take(4).collect();
    assert!(!slots.is_empty(), "there should be slots to move");
    let mut from = node_session(&source_node.address).await;
    let mut to = node_session(&target_node.address).await;
    let before = from
        .cluster_count_keys_in_slots(&slots)
        .await
        .expect("COUNTKEYSINSLOT per planned slot");

    for &slot in &slots {
        // One batch per call, which is what lets a caller stop between them.
        let mut rounds = 0;
        loop {
            let step = reshard_step(
                &mut from,
                &mut to,
                slot,
                &source_node.node_id,
                &target_node.node_id,
                (target_host, target_port),
                MigrateAuth::default(),
            )
            .await
            .unwrap_or_else(|error| panic!("slot {slot} should move: {error}"));
            if step.finalized {
                break;
            }
            rounds += 1;
            assert!(rounds < 50, "slot {slot} never emptied");
        }
    }

    let keys: Vec<&String> = slots
        .iter()
        .flat_map(|slot| by_slot.get(slot).into_iter().flatten())
        .collect();
    assert!(!keys.is_empty(), "the moved slots should have carried keys");
    for key in &keys {
        let read = to
            .execute(&["GET".to_string(), (*key).clone()])
            .await
            .unwrap_or_else(|error| panic!("{key} should have arrived on the target: {error}"));
        match read.value {
            CommandValue::String { value } => {
                assert!(value.starts_with("value-"), "{key} kept its value")
            }
            other => panic!("{key} should still read as a string, got {other:?}"),
        }
    }
    for (index, &slot) in slots.iter().enumerate() {
        assert_eq!(
            from.cluster_count_keys_in_slot(slot)
                .await
                .expect("COUNTKEYSINSLOT on the source"),
            0,
            "slot {slot} left nothing behind"
        );
        assert_eq!(
            to.cluster_count_keys_in_slot(slot)
                .await
                .expect("COUNTKEYSINSLOT on the target"),
            before[index],
            "slot {slot} arrived with every key it held"
        );
    }
    let moved = cluster
        .cluster_topology()
        .await
        .expect("the cluster should answer after the reshard");
    for &slot in &slots {
        assert_eq!(
            moved
                .master_for_slot(slot)
                .map(|node| node.address.as_str()),
            Some(target_node.address.as_str()),
            "slot {slot} is now the target's"
        );
    }

    // Put the data and the slots back, so the suite leaves the cluster as it
    // found it: the keys first, then the same protocol in the other direction.
    for key in &keys {
        write(&mut cluster, &["DEL", key]).await;
    }
    let (source_host, source_port) =
        parse_node_address(&source_node.address).expect("the source address should be diallable");
    for &slot in slots.iter().rev() {
        loop {
            let step = reshard_step(
                &mut to,
                &mut from,
                slot,
                &target_node.node_id,
                &source_node.node_id,
                (source_host, source_port),
                MigrateAuth::default(),
            )
            .await
            .unwrap_or_else(|error| panic!("slot {slot} should move back: {error}"));
            if step.finalized {
                break;
            }
        }
    }
    let restored = node_session(&source_node.address)
        .await
        .cluster_topology()
        .await
        .expect("the cluster should answer after moving back");
    for &slot in &slots {
        assert_eq!(
            restored
                .master_for_slot(slot)
                .map(|node| node.address.as_str()),
            Some(source_node.address.as_str()),
            "slot {slot} is back on the master it came from"
        );
    }

    // ---- a replica takes over, and the old master takes its place back ----
    let replica = restored
        .nodes
        .iter()
        .find(|node| node.role == ClusterRole::Replica && !node.failing)
        .expect("the cluster should have a healthy replica")
        .clone();
    let promoted = take_over(&replica.address).await;

    // The slots the new master holds are the ones its old master owned, so
    // taking one names the node that just lost it.
    let promoted_node = promoted
        .nodes
        .iter()
        .find(|node| node.address == replica.address)
        .expect("the promoted node is in the table");
    let inherited_slot = promoted_node
        .slot_ranges
        .first()
        .expect("a promoted master owns the slots it copied")
        .start;
    let former_master = restored
        .master_for_slot(inherited_slot)
        .expect("the slot had an owner before the failover")
        .address
        .clone();
    wait_for_role(&former_master, ClusterRole::Replica).await;

    // The old master is a replica now; asking it for the slots back restores
    // the arrangement the suite started with.
    take_over(&former_master).await;
    let failed_back = wait_for_slot_owner(&former_master, inherited_slot, &former_master).await;
    assert_eq!(
        failed_back
            .master_for_slot(inherited_slot)
            .map(|node| node.address.as_str()),
        Some(former_master.as_str()),
        "the slot returned to the master that held it"
    );
    assert!(
        failed_back
            .nodes
            .iter()
            .any(|node| node.address == replica.address),
        "the node table still lists every member"
    );
}
