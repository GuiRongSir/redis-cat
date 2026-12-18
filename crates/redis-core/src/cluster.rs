//! Reading a cluster's account of itself.
//!
//! `CLUSTER INFO` and `CLUSTER NODES` answer as plain text, and the whole
//! topology — who is a master, which slots it owns, which node is failing — has
//! to come off that text. Parsing it here rather than in the interface keeps
//! the format testable against captured server output, and keeps the client
//! from re-deriving slot ownership with its own CRC16, which would be a second
//! implementation free to drift from the server's.

use rediscat_sdk::{
    ClusterNode, ClusterRole, ClusterTopology, ConnectionMode, ConnectionProfile, SlotRange,
};

use crate::CoreError;

/// Fields before the slot list in a `CLUSTER NODES` line: node id, address,
/// flags, master, ping, pong, epoch, link state.
const NODE_FIXED_FIELDS: usize = 8;

/// One `CLUSTER NODES` reply, in the order the server printed it.
pub fn parse_cluster_nodes(raw: &str) -> Vec<ClusterNode> {
    raw.lines().filter_map(parse_cluster_node_line).collect()
}

/// A node's flag list carries one state under several names over the versions
/// Redis speaks, so every flag is matched against the names it may answer with.
fn has_flag(flags: &[&str], names: &[&str]) -> bool {
    flags.iter().any(|flag| names.contains(flag))
}

fn parse_cluster_node_line(line: &str) -> Option<ClusterNode> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.len() < NODE_FIXED_FIELDS {
        return None;
    }
    let flags: Vec<&str> = fields[2].split(',').collect();
    if has_flag(&flags, &["noaddr"]) || fields[1].starts_with(':') {
        // A node that has not exchanged addresses yet has no line a client can
        // act on, only a node id and a handshake state.
        return None;
    }
    let address = fields[1]
        .split('@')
        .next()
        .unwrap_or(fields[1])
        .split(',')
        .next()
        .unwrap_or(fields[1])
        .to_string();
    let role = if has_flag(&flags, &["slave", "replica"]) {
        ClusterRole::Replica
    } else {
        ClusterRole::Master
    };
    Some(ClusterNode {
        node_id: fields[0].to_string(),
        myself: has_flag(&flags, &["myself"]),
        failing: has_flag(&flags, &["fail", "fail?"]),
        address,
        slot_ranges: if role == ClusterRole::Replica {
            Vec::new()
        } else {
            parse_slot_ranges(&fields[NODE_FIXED_FIELDS..])
        },
        role,
        link_connected: fields[7] == "connected",
    })
}

/// Slots a master owns. Migration markers — `[5461-<-nodeid]`, `[5461->-nodeid]`,
/// `[5461-<->nodeid]` — are skipped on purpose: during a reslot the old master
/// still answers for the slot, so listing it twice would show an owner that is
/// not serving anything yet.
fn parse_slot_ranges(fields: &[&str]) -> Vec<SlotRange> {
    let mut ranges = Vec::new();
    for &field in fields {
        if field.starts_with('[') || field == "-" {
            continue;
        }
        // `0-5460` is a run, `5461` a single slot.
        let (start, end) = match field.split_once('-') {
            Some((start, end)) => (start, end),
            None => (field, field),
        };
        if let (Ok(start), Ok(end)) = (start.parse::<u16>(), end.parse::<u16>()) {
            ranges.push(SlotRange { start, end });
        }
    }
    ranges
}

/// `CLUSTER INFO` plus `CLUSTER NODES`, exactly as the two commands answer,
/// folded into one topology view.
pub fn build_cluster_topology(info: &str, nodes: &str) -> ClusterTopology {
    let mut topology = ClusterTopology {
        nodes: parse_cluster_nodes(nodes),
        ..ClusterTopology::default()
    };
    for line in info.lines() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        match key.trim() {
            "cluster_state" => topology.state = value.to_string(),
            "cluster_slots_assigned" => topology.slots_assigned = value.parse().unwrap_or_default(),
            "cluster_slots_ok" => topology.slots_ok = value.parse().unwrap_or_default(),
            "cluster_slots_fail" => topology.slots_fail = value.parse().unwrap_or_default(),
            "cluster_known_nodes" => topology.known_nodes = value.parse().unwrap_or_default(),
            "cluster_size" => topology.cluster_size = value.parse().unwrap_or_default(),
            "cluster_current_epoch" => topology.current_epoch = value.parse().unwrap_or_default(),
            _ => {}
        }
    }
    // `CLUSTER INFO` counts no replicas, so the replica total comes from the
    // table that identifies them.
    topology.known_replicas = topology
        .nodes
        .iter()
        .filter(|node| node.role == ClusterRole::Replica)
        .count() as u16;
    topology
}

/// Split a `CLUSTER NODES` address into the host and port to dial.
///
/// IPv6 arrives bracketed (`[::1]:7000`) and the brackets are dropped here,
/// because the URL builder puts them back where they belong.
pub fn parse_node_address(address: &str) -> Option<(&str, u16)> {
    let (host, port) = address.rsplit_once(':')?;
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    if host.is_empty() {
        return None;
    }
    Some((host, port.parse().ok()?))
}

/// A profile for reaching one node of the cluster directly.
///
/// Scanning a cluster cannot ride the cluster connection: `SCAN` carries no key,
/// so it lands on one node at random and reports only that node's keyspace.
/// Each master is therefore walked over its own session, which is why the mode
/// becomes standalone — a cluster client pointed at one node would go back to
/// routing the cursor somewhere else — and the database becomes the only one a
/// cluster has.
pub fn node_profile(
    profile: &ConnectionProfile,
    address: &str,
) -> Result<ConnectionProfile, CoreError> {
    let (host, port) = parse_node_address(address).ok_or_else(|| {
        CoreError::InvalidConfig(format!("cluster node address {address} is not diallable"))
    })?;
    Ok(ConnectionProfile {
        host: host.to_string(),
        port,
        db: 0,
        mode: ConnectionMode::Standalone,
        ..profile.clone()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Captured from a real three-master, three-replica cluster.
    const NODES: &str = concat!(
        "cfc8f222c24cdb25b9c42e5f7df5f77b49ec5f5b 127.0.0.1:7000@17000 myself,master - 0 0 1 connected 0-5460\n",
        "6a447a96f0e1d2c3b4a5968778695a4b3c2d1e0f 127.0.0.1:7001@17001 master - 0 412 2 connected 5461-10922\n",
        "09eab8cd1f2e3d4c5b6a798897a6b5c4d3e2f100 127.0.0.1:7002@17002 master - 0 388 3 connected 10923-16383\n",
        "f1e2d3c4b5a69788796a5b4c3d2e1f0091827364 127.0.0.1:7003@17003 slave cfc8f222c24cdb25b9c42e5f7df5f77b49ec5f5b 0 401 4 connected\n",
        "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 127.0.0.1:7004@17004 slave 6a447a96f0e1d2c3b4a5968778695a4b3c2d1e0f 0 377 5 connected\n",
        "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3 127.0.0.1:7005@17005 slave 09eab8cd1f2e3d4c5b6a798897a6b5c4d3e2f100 0 366 6 connected\n",
    );

    const INFO: &str = concat!(
        "cluster_state:ok\r\n",
        "cluster_slots_assigned:16384\r\n",
        "cluster_slots_ok:16384\r\n",
        "cluster_slots_pfail:0\r\n",
        "cluster_slots_fail:0\r\n",
        "cluster_known_nodes:6\r\n",
        "cluster_size:3\r\n",
        "cluster_current_epoch:6\r\n",
        "cluster_my_epoch:1\r\n",
        "cluster_stats_messages_ping_sent:1204\r\n",
    );

    #[test]
    fn reads_every_node_with_its_role_and_slots() {
        let nodes = parse_cluster_nodes(NODES);
        assert_eq!(nodes.len(), 6);
        let first = &nodes[0];
        assert_eq!(first.address, "127.0.0.1:7000");
        assert_eq!(first.node_id.len(), 40);
        assert!(first.myself);
        assert_eq!(first.role, ClusterRole::Master);
        assert!(first.link_connected);
        assert_eq!(
            first.slot_ranges[0],
            SlotRange {
                start: 0,
                end: 5460
            }
        );
        assert!(!nodes[1].myself);
        // A replica copies a master rather than owning slots of its own.
        let replica = &nodes[3];
        assert_eq!(replica.role, ClusterRole::Replica);
        assert!(replica.slot_ranges.is_empty());
        assert!(!replica.myself);
    }

    #[test]
    fn a_hostname_or_a_broken_link_does_not_lose_the_node() {
        let nodes = parse_cluster_nodes(
            "abcd 10.0.0.7:6379@16379,node-7 master - 0 12 1 connected 0-100\n\
             ef01 10.0.0.8:6379@16379 slave,losing_link abcd 4 2 1 connected\n",
        );
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].address, "10.0.0.7:6379");
        assert_eq!(nodes[1].role, ClusterRole::Replica);
    }

    #[test]
    fn a_single_slot_and_a_migration_marker_are_told_apart() {
        let nodes = parse_cluster_nodes(
            "abcd 10.0.0.1:7000@17000 myself,master - 0 0 1 connected 5461 [100-<-ef01] 10923-16383\n",
        );
        assert_eq!(
            nodes[0].slot_ranges,
            [
                SlotRange {
                    start: 5461,
                    end: 5461
                },
                SlotRange {
                    start: 10923,
                    end: 16383
                }
            ]
        );
    }

    #[test]
    fn a_failing_master_is_marked_and_kept() {
        let nodes = parse_cluster_nodes(
            "abcd 10.0.0.1:7000@17000 master,fail - 1700 1690 2 disconnected 0-5460\n",
        );
        assert!(nodes[0].failing);
        assert!(!nodes[0].link_connected);
        assert_eq!(nodes[0].slot_ranges[0].end, 5460);
    }

    #[test]
    fn a_node_still_in_handshake_has_nothing_to_scan() {
        let nodes = parse_cluster_nodes("abcd :@0 handshake - 0 0 0 disconnected\n");
        assert!(nodes.is_empty());
    }

    #[test]
    fn a_short_or_blank_line_is_not_a_node() {
        assert!(parse_cluster_nodes("").is_empty());
        assert!(parse_cluster_nodes("only two fields").is_empty());
    }

    #[test]
    fn info_fills_the_counters_the_view_heads_with() {
        let topology = build_cluster_topology(INFO, NODES);
        assert_eq!(topology.state, "ok");
        assert_eq!(topology.slots_assigned, 16384);
        assert_eq!(topology.slots_ok, 16384);
        assert_eq!(topology.slots_fail, 0);
        assert_eq!(topology.known_nodes, 6);
        assert_eq!(topology.known_replicas, 3);
        assert_eq!(topology.cluster_size, 3);
        assert_eq!(topology.current_epoch, 6);
        assert_eq!(topology.nodes.len(), 6);
    }

    #[test]
    fn a_missing_or_unparsable_field_reads_as_zero() {
        let topology =
            build_cluster_topology("cluster_state:fail\ncluster_size:not-a-number\n", "");
        assert_eq!(topology.state, "fail");
        assert_eq!(topology.cluster_size, 0);
        assert_eq!(topology.slots_assigned, 0);
    }

    #[test]
    fn a_slot_resolves_to_the_master_owning_it() {
        let topology = build_cluster_topology(INFO, NODES);
        assert_eq!(
            topology
                .master_for_slot(0)
                .map(|node| node.address.as_str()),
            Some("127.0.0.1:7000")
        );
        assert_eq!(
            topology
                .master_for_slot(5461)
                .map(|node| node.address.as_str()),
            Some("127.0.0.1:7001")
        );
        assert_eq!(
            topology
                .master_for_slot(16383)
                .map(|node| node.address.as_str()),
            Some("127.0.0.1:7002")
        );
        // A replica never answers for a slot, and neither does a gap between runs.
        let partial = build_cluster_topology(
            "",
            "abcd 10.0.0.1:7000@17000 master - 0 0 1 connected 0-100\n\
             ef01 10.0.0.2:7001@17001 slave abcd 0 0 2 connected\n",
        );
        assert!(partial.master_for_slot(1000).is_none());
    }

    #[test]
    fn addresses_split_into_host_and_port() {
        assert_eq!(
            parse_node_address("127.0.0.1:7000"),
            Some(("127.0.0.1", 7000))
        );
        assert_eq!(parse_node_address("[::1]:7001"), Some(("::1", 7001)));
        assert_eq!(
            parse_node_address("redis-0.redis:6379"),
            Some(("redis-0.redis", 6379))
        );
        assert_eq!(parse_node_address("127.0.0.1"), None);
        assert_eq!(parse_node_address(":7000"), None);
        assert_eq!(parse_node_address("host:notaport"), None);
    }

    #[test]
    fn a_node_profile_dials_the_node_and_only_database_zero() {
        let base = ConnectionProfile {
            name: "Lab".into(),
            host: "10.0.0.1".into(),
            port: 7000,
            db: 5,
            mode: ConnectionMode::Cluster,
            ..ConnectionProfile::default()
        };
        let node = node_profile(&base, "10.0.0.9:7005").expect("node profile");
        assert_eq!(node.host, "10.0.0.9");
        assert_eq!(node.port, 7005);
        assert_eq!(node.db, 0);
        // One node is reached as a plain session: a cluster client built on a
        // single node would go back to sending the cursor to a random one.
        assert_eq!(node.mode, ConnectionMode::Standalone);
        assert_eq!(node.name, "Lab");
    }

    #[test]
    fn an_undiallable_address_is_refused_rather_than_guessed() {
        let base = ConnectionProfile {
            name: "Lab".into(),
            host: "10.0.0.1".into(),
            ..ConnectionProfile::default()
        };
        assert!(matches!(
            node_profile(&base, ":"),
            Err(CoreError::InvalidConfig(_))
        ));
    }
}
