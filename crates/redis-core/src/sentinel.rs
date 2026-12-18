//! Reading a sentinel's own account of the master it watches.
//!
//! `SENTINEL MASTER`, `SENTINEL REPLICAS` and `SENTINEL SENTINELS` all answer a
//! flat `key value key value …` list per server. Those lists are turned into the
//! SDK's shapes here, so the panel shows what the sentinel believes right now —
//! including the beliefs that disagree with each other, which is the whole point
//! of asking a sentinel rather than the master.

use std::collections::HashMap;
use std::str::FromStr;

use rediscat_sdk::{SentinelMaster, SentinelPeer, SentinelReplica, SentinelTopology};

/// One server as a sentinel prints it: every field the reply carried.
pub type SentinelRecord = HashMap<String, String>;

/// The flags that mean the sentinel cannot reach this server right now. Redis
/// spells a replica's broken link as a flag too, so it belongs in the same list.
const DOWN_FLAGS: [&str; 3] = ["s_down", "odown", "disconnected"];

/// `SENTINEL <cmd> <name>` complains this way when the name is not one it
/// watches. Every one of the three commands says the same, so it is treated as
/// an empty answer rather than as a connection failure.
pub fn is_unknown_master(error: &redis::RedisError) -> bool {
    error.to_string().contains("No such master with that name")
}

fn text(record: &SentinelRecord, key: &str) -> String {
    record.get(key).cloned().unwrap_or_default()
}

fn number<T: FromStr + Default>(record: &SentinelRecord, key: &str) -> T {
    record
        .get(key)
        .and_then(|value| value.parse::<T>().ok())
        .unwrap_or_default()
}

/// `ip:port`, exactly as the sentinel printed it. With `resolve-hostnames` off
/// that is an address; with it on, a hostname, which is still what to connect to.
fn address(record: &SentinelRecord) -> String {
    format!("{}:{}", text(record, "ip"), text(record, "port"))
}

fn flags(record: &SentinelRecord) -> Vec<String> {
    text(record, "flags")
        .split(',')
        .filter(|flag| !flag.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn link_up(record: &SentinelRecord) -> bool {
    !flags(record)
        .iter()
        .any(|flag| DOWN_FLAGS.contains(&flag.as_str()))
}

/// The leader a peer voted for. `?` — and a missing field — is the sentinel
/// printing that it has voted for nobody.
fn voted_leader(record: &SentinelRecord) -> Option<String> {
    let voted = text(record, "voted-leader");
    if voted.is_empty() || voted == "?" {
        None
    } else {
        Some(voted)
    }
}

/// The master record, as the sentinels currently hold it. `SENTINEL MASTERS`
/// prints the same fields for every group it watches, so a list read from this
/// one record shape is the list of groups.
pub(crate) fn master_of(record: &SentinelRecord) -> SentinelMaster {
    SentinelMaster {
        name: text(record, "name"),
        address: address(record),
        run_id: text(record, "runid"),
        flags: flags(record),
        role_reported: text(record, "role-reported"),
        link_up: link_up(record),
        quorum: number(record, "quorum"),
        down_after_ms: number(record, "down-after-milliseconds"),
        failover_timeout_ms: number(record, "failover-timeout"),
        parallel_syncs: number(record, "parallel-syncs"),
    }
}

/// One server per reply row, in address order — the sentinel's own order follows
/// discovery, which moves between two sentinels and between two reads.
pub fn build_sentinel_topology(
    master_name: &str,
    master: Option<&SentinelRecord>,
    replicas: &[SentinelRecord],
    peers: &[SentinelRecord],
) -> SentinelTopology {
    let mut topology = SentinelTopology {
        master_name: master_name.to_string(),
        master: master.map(master_of),
        replicas: replicas
            .iter()
            .map(|record| SentinelReplica {
                address: address(record),
                run_id: text(record, "runid"),
                flags: flags(record),
                role_reported: text(record, "role-reported"),
                link_up: link_up(record),
                master_link_ok: record
                    .get("master-link-status")
                    .is_some_and(|status| status == "ok"),
            })
            .collect(),
        sentinels: peers
            .iter()
            .map(|record| SentinelPeer {
                address: address(record),
                run_id: text(record, "runid"),
                flags: flags(record),
                link_up: link_up(record),
                voted_leader: voted_leader(record),
            })
            .collect(),
    };
    topology
        .replicas
        .sort_by(|left, right| left.address.cmp(&right.address));
    topology
        .sentinels
        .sort_by(|left, right| left.address.cmp(&right.address));
    topology
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(pairs: &[(&str, &str)]) -> SentinelRecord {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    /// `SENTINEL MASTER mymaster` on a Redis 6.2 sentinel, fields and all.
    fn master_record() -> SentinelRecord {
        record(&[
            ("name", "mymaster"),
            ("ip", "127.0.0.1"),
            ("port", "6380"),
            ("runid", "d476ff4b25adbbbfb8bedb7976815cda5a7a690c"),
            ("flags", "master"),
            ("link-pending-commands", "0"),
            ("link-refcount", "1"),
            ("last-ping-sent", "0"),
            ("last-ok-ping-reply", "882"),
            ("last-ping-reply", "882"),
            ("down-after-milliseconds", "5000"),
            ("info-refresh", "6053"),
            ("role-reported", "master"),
            ("role-reported-time", "6056"),
            ("config-epoch", "0"),
            ("num-slaves", "1"),
            ("num-other-sentinels", "1"),
            ("quorum", "1"),
            ("failover-timeout", "10000"),
            ("parallel-syncs", "1"),
        ])
    }

    fn replica_record() -> SentinelRecord {
        record(&[
            ("name", "127.0.0.1:6381"),
            ("ip", "127.0.0.1"),
            ("port", "6381"),
            ("runid", "6399971ed401e19f7af7e7216396dd673142b7c7"),
            ("flags", "slave"),
            ("down-after-milliseconds", "5000"),
            ("role-reported", "slave"),
            ("master-link-down-time", "0"),
            ("master-link-status", "ok"),
            ("master-host", "127.0.0.1"),
            ("master-port", "6380"),
            ("slave-priority", "100"),
            ("slave-repl-offset", "11839"),
            ("replica-announced", "1"),
        ])
    }

    fn peer_record() -> SentinelRecord {
        record(&[
            ("name", "c615b36cc41f0355421223629b5247db529c9570"),
            ("ip", "127.0.0.1"),
            ("port", "26381"),
            ("runid", "c615b36cc41f0355421223629b5247db529c9570"),
            ("flags", "sentinel"),
            ("down-after-milliseconds", "5000"),
            ("last-hello-message", "1872"),
            ("voted-leader", "?"),
            ("voted-leader-epoch", "0"),
        ])
    }

    #[test]
    fn reads_the_master_with_its_quorum_and_timings() {
        let topology = build_sentinel_topology("mymaster", Some(&master_record()), &[], &[]);
        let master = topology.master.expect("the record was given");
        assert_eq!(master.name, "mymaster");
        assert_eq!(master.address, "127.0.0.1:6380");
        assert_eq!(master.run_id, "d476ff4b25adbbbfb8bedb7976815cda5a7a690c");
        assert_eq!(master.flags, ["master"]);
        assert_eq!(master.role_reported, "master");
        assert!(master.link_up);
        assert_eq!(master.quorum, 1);
        assert_eq!(master.down_after_ms, 5_000);
        assert_eq!(master.failover_timeout_ms, 10_000);
        assert_eq!(master.parallel_syncs, 1);
        assert_eq!(topology.master_name, "mymaster");
    }

    #[test]
    fn a_down_master_stops_being_reported_as_reachable() {
        // The flags arrive as one comma list, and a failover adds to it rather
        // than replacing it.
        let mut record = master_record();
        record.insert("flags".into(), "master,s_down,odown,active-failover".into());
        let topology = build_sentinel_topology("mymaster", Some(&record), &[], &[]);
        let master = topology.master.expect("the record was given");
        assert!(!master.link_up);
        assert_eq!(master.flags.len(), 4);
        assert!(master.flags.iter().any(|flag| flag == "active-failover"));
    }

    #[test]
    fn a_replica_is_read_with_both_links_it_has() {
        let topology =
            build_sentinel_topology("mymaster", None, &[replica_record()], &[peer_record()]);
        assert!(topology.master.is_none());
        let replica = topology.replicas.first().expect("one replica");
        assert_eq!(replica.address, "127.0.0.1:6381");
        assert_eq!(replica.role_reported, "slave");
        assert!(replica.link_up);
        assert!(replica.master_link_ok);
        let peer = topology.sentinels.first().expect("one peer");
        assert_eq!(peer.address, "127.0.0.1:26381");
        assert_eq!(peer.run_id, "c615b36cc41f0355421223629b5247db529c9570");
        assert!(peer.link_up);
        assert_eq!(peer.voted_leader, None);
    }

    #[test]
    fn a_replica_cut_off_from_its_master_says_so() {
        let mut record = replica_record();
        record.insert("master-link-status".into(), "down".into());
        record.insert("flags".into(), "slave,s_down".into());
        let topology = build_sentinel_topology("mymaster", None, &[record], &[]);
        let replica = topology.replicas.first().expect("one replica");
        assert!(!replica.master_link_ok);
        assert!(!replica.link_up);
    }

    #[test]
    fn a_sentinel_that_voted_names_the_leader_it_chose() {
        let mut record = peer_record();
        record.insert(
            "voted-leader".into(),
            "2184f7be133c33e128b0cfc5dfd08cc078953ce1".into(),
        );
        let topology = build_sentinel_topology("mymaster", None, &[], &[record]);
        assert_eq!(
            topology.sentinels[0].voted_leader.as_deref(),
            Some("2184f7be133c33e128b0cfc5dfd08cc078953ce1")
        );
    }

    #[test]
    fn lists_are_read_in_address_order_no_matter_which_way_they_came() {
        let far = record(&[("ip", "127.0.0.1"), ("port", "6390"), ("flags", "slave")]);
        let near = replica_record();
        let topology = build_sentinel_topology("mymaster", None, &[far.clone(), near.clone()], &[]);
        assert_eq!(topology.replicas.len(), 2);
        assert_eq!(topology.replicas[0].address, "127.0.0.1:6381");
        assert_eq!(topology.replicas[1].address, "127.0.0.1:6390");
    }

    #[test]
    fn numbers_that_are_not_there_read_as_zero_rather_than_as_a_guess() {
        let bare = record(&[("ip", "10.0.0.1"), ("port", "6379"), ("flags", "master")]);
        let topology = build_sentinel_topology("mymaster", Some(&bare), &[], &[]);
        let master = topology.master.expect("the record was given");
        assert_eq!(master.address, "10.0.0.1:6379");
        assert_eq!(master.quorum, 0);
        assert_eq!(master.down_after_ms, 0);
        assert_eq!(master.run_id, "");
        assert_eq!(master.role_reported, "");
    }
}
