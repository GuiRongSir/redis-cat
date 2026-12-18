//! Resharding and failing over a cluster.
//!
//! A slot moves in four commands, and the order is the whole protocol: the
//! target is told it is importing from the source, the source that it is
//! migrating to the target, the keys are handed over in batches, and only then
//! does the slot change hands — target first, so the node that takes it raises
//! its config epoch above the one it is taking it from.
//!
//! The plan is computed here rather than in the interface so the slots a
//! preview shows and the slots a run touches come from one function, and the
//! selection is deterministic: the highest slots the source owns, so the same
//! request always previews the same plan.

use std::time::Duration;

use rediscat_sdk::{ClusterNode, ClusterRole, ClusterTopology, ReshardStep};

use crate::{CoreError, RedisSession};

/// Keys per `GETKEYSINSLOT` / `MIGRATE` pair. Small enough that a caller that
/// stops between steps stops within a moment, large enough that a slot of
/// ordinary size is a handful of steps.
pub const MIGRATE_BATCH: u16 = 100;

/// How long the source may spend reaching the target for one `MIGRATE`. The
/// source opens the connection, so the client's own timeout does not apply.
const MIGRATE_TIMEOUT_MS: u64 = 10_000;

/// Tries per batch, because `MIGRATE` answers `TRYAGAIN` while one of the keys
/// is locked by another command. The lock is momentary by definition.
const MIGRATE_TRIES: u32 = 3;

/// The credentials `MIGRATE` may have to present to the target. They are the
/// target's, not the source's: the source is the one opening that connection.
#[derive(Debug, Clone, Copy, Default)]
pub struct MigrateAuth<'a> {
    pub username: Option<&'a str>,
    pub password: Option<&'a str>,
}

/// The slots a handover takes from the source: the top of its address space
/// first, so a plan can be read, redone and checked against the same slots.
pub fn pick_slots(source: &ClusterNode, count: u16) -> Vec<u16> {
    let wanted = usize::from(count);
    if wanted == 0 {
        return Vec::new();
    }
    let mut ranges = source.slot_ranges.clone();
    ranges.sort_by_key(|range| std::cmp::Reverse(range.start));
    let mut slots = Vec::with_capacity(wanted);
    for range in ranges {
        let mut slot = range.end;
        loop {
            slots.push(slot);
            if slots.len() >= wanted || slot == range.start {
                break;
            }
            slot -= 1;
        }
        if slots.len() >= wanted {
            break;
        }
    }
    slots
}

/// The two masters a reshard runs between, or the reason it cannot.
///
/// Both have to be masters the node table still lists as healthy: a failing
/// node would take the keys it received out of the cluster with it.
pub fn move_candidates<'a>(
    topology: &'a ClusterTopology,
    source: &str,
    target: &str,
) -> Result<(&'a ClusterNode, &'a ClusterNode), CoreError> {
    if source == target {
        return Err(CoreError::InvalidConfig(
            "a reshard needs two different masters".into(),
        ));
    }
    let find = |address: &str| -> Result<&'a ClusterNode, CoreError> {
        topology
            .nodes
            .iter()
            .find(|node| node.address == address)
            .ok_or_else(|| {
                CoreError::InvalidConfig(format!("{address} is not a node of this cluster"))
            })
    };
    let source_node = find(source)?;
    let target_node = find(target)?;
    if source_node.role != ClusterRole::Master || source_node.slot_ranges.is_empty() {
        return Err(CoreError::InvalidConfig(format!(
            "{source} is not a master holding slots, so it has none to give"
        )));
    }
    if target_node.role != ClusterRole::Master {
        return Err(CoreError::InvalidConfig(format!(
            "{target} is a replica, and only a master can take slots"
        )));
    }
    if source_node.failing || target_node.failing {
        return Err(CoreError::InvalidConfig(
            "a failing node cannot take part in a reshard".into(),
        ));
    }
    Ok((source_node, target_node))
}

/// One step of a slot handover, over sessions already pinned to the two nodes.
///
/// The order is the protocol: the target is told it is importing, the source
/// that it is migrating, a batch of keys is handed over, and once the slot has
/// nothing left it changes hands — target first, so the node that takes it
/// raises its config epoch above the source's.
///
/// Asking again for a slot that changed hands would restart an import the
/// target already owns, so callers check where the slot lives before a step.
pub async fn reshard_step(
    from: &mut RedisSession,
    to: &mut RedisSession,
    slot: u16,
    source_id: &str,
    target_id: &str,
    target: (&str, u16),
    auth: MigrateAuth<'_>,
) -> Result<ReshardStep, CoreError> {
    to.cluster_setslot_importing(slot, source_id).await?;
    from.cluster_setslot_migrating(slot, target_id).await?;
    let keys = from.cluster_keys_in_slot(slot, MIGRATE_BATCH).await?;
    let moved = from
        .cluster_migrate_keys(target.0, target.1, &keys, auth.username, auth.password)
        .await?;
    let remaining = from.cluster_count_keys_in_slot(slot).await?;
    let finalized = remaining == 0;
    if finalized {
        to.cluster_setslot_node(slot, target_id).await?;
        from.cluster_setslot_node(slot, target_id).await?;
    }
    Ok(ReshardStep {
        slot,
        moved,
        remaining,
        finalized,
    })
}

impl RedisSession {
    /// How many keys one slot holds on the node this session is pinned to.
    pub async fn cluster_count_keys_in_slot(&mut self, slot: u16) -> Result<u64, CoreError> {
        let count: u64 = redis::cmd("CLUSTER")
            .arg("COUNTKEYSINSLOT")
            .arg(slot)
            .query_async(&mut self.connection)
            .await?;
        Ok(count)
    }

    /// Counts for a whole plan. Pipelined in chunks so a plan of a few thousand
    /// slots is a few round trips rather than a few thousand.
    pub async fn cluster_count_keys_in_slots(
        &mut self,
        slots: &[u16],
    ) -> Result<Vec<u64>, CoreError> {
        let mut counts = Vec::with_capacity(slots.len());
        for chunk in slots.chunks(500) {
            let mut pipe = redis::pipe();
            for slot in chunk {
                pipe.cmd("CLUSTER").arg("COUNTKEYSINSLOT").arg(*slot);
            }
            let chunk_counts: Vec<u64> = pipe.query_async(&mut self.connection).await?;
            counts.extend(chunk_counts);
        }
        Ok(counts)
    }

    /// Up to `count` keys the node holds in one slot.
    pub async fn cluster_keys_in_slot(
        &mut self,
        slot: u16,
        count: u16,
    ) -> Result<Vec<String>, CoreError> {
        let keys: Vec<String> = redis::cmd("CLUSTER")
            .arg("GETKEYSINSLOT")
            .arg(slot)
            .arg(count)
            .query_async(&mut self.connection)
            .await?;
        Ok(keys)
    }

    /// Moves keys to another node and answers how many arrived.
    ///
    /// The destination database is always zero: a cluster has one keyspace.
    /// `username` and `password` are the credentials the *target* accepts,
    /// because the source is the one opening that connection.
    pub async fn cluster_migrate_keys(
        &mut self,
        target_host: &str,
        target_port: u16,
        keys: &[String],
        username: Option<&str>,
        password: Option<&str>,
    ) -> Result<u64, CoreError> {
        if keys.is_empty() {
            return Ok(0);
        }
        let mut command = redis::cmd("MIGRATE");
        command
            .arg(target_host)
            .arg(target_port)
            .arg("")
            .arg(0)
            .arg(MIGRATE_TIMEOUT_MS);
        if let Some(password) = password.filter(|password| !password.is_empty()) {
            match username.filter(|username| !username.is_empty()) {
                // ACL calls this form AUTH2: the username is the account, and
                // the password alone would authenticate whoever owns it.
                Some(username) => {
                    command.arg("AUTH2").arg(username).arg(password);
                }
                None => {
                    command.arg("AUTH").arg(password);
                }
            }
        }
        command.arg("KEYS");
        for key in keys {
            command.arg(key);
        }

        for attempt in 1..=MIGRATE_TRIES {
            match command
                .query_async::<redis::Value>(&mut self.connection)
                .await
            {
                Ok(reply) => return Ok(migrated_count(&reply)),
                // A key another command holds is not a failed migration: the
                // next attempt usually finds it free, and the slot stays in a
                // state the caller can retry from either way.
                Err(error) if is_try_again(&error) && attempt < MIGRATE_TRIES => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(error) => return Err(error.into()),
            }
        }
        unreachable!("the retry loop returns on its last attempt")
    }

    pub async fn cluster_setslot_importing(
        &mut self,
        slot: u16,
        source_id: &str,
    ) -> Result<(), CoreError> {
        self.setslot(slot, "IMPORTING", source_id).await
    }

    pub async fn cluster_setslot_migrating(
        &mut self,
        slot: u16,
        target_id: &str,
    ) -> Result<(), CoreError> {
        self.setslot(slot, "MIGRATING", target_id).await
    }

    pub async fn cluster_setslot_node(
        &mut self,
        slot: u16,
        owner_id: &str,
    ) -> Result<(), CoreError> {
        self.setslot(slot, "NODE", owner_id).await
    }

    async fn setslot(&mut self, slot: u16, state: &str, node_id: &str) -> Result<(), CoreError> {
        let _: redis::Value = redis::cmd("CLUSTER")
            .arg("SETSLOT")
            .arg(slot)
            .arg(state)
            .arg(node_id)
            .query_async(&mut self.connection)
            .await?;
        Ok(())
    }

    /// Asks the replica this session is pinned to to take its master's place.
    ///
    /// `force` is for a master that is gone: the replica promotes without the
    /// master's agreement, which is the only mode that can lose writes that
    /// had not reached it yet.
    pub async fn cluster_failover(&mut self, force: bool) -> Result<(), CoreError> {
        let mut command = redis::cmd("CLUSTER");
        command.arg("FAILOVER");
        if force {
            command.arg("FORCE");
        }
        let _: redis::Value = command.query_async(&mut self.connection).await?;
        Ok(())
    }
}

/// `MIGRATE` answers `NOKEY` when none of the named keys was there, which is a
/// finished batch rather than a failure; anything else is read as a count.
fn migrated_count(reply: &redis::Value) -> u64 {
    match reply {
        redis::Value::Int(moved) => u64::try_from(*moved).unwrap_or_default(),
        _ => 0,
    }
}

fn is_try_again(error: &redis::RedisError) -> bool {
    error.to_string().contains("TRYAGAIN")
}

#[cfg(test)]
mod tests {
    use super::*;
    use rediscat_sdk::SlotRange;

    fn master(address: &str, ranges: &[(u16, u16)]) -> ClusterNode {
        ClusterNode {
            node_id: format!("id-{address}"),
            address: address.into(),
            role: ClusterRole::Master,
            slot_ranges: ranges
                .iter()
                .map(|(start, end)| SlotRange {
                    start: *start,
                    end: *end,
                })
                .collect(),
            myself: false,
            failing: false,
            link_connected: true,
        }
    }

    fn replica(address: &str) -> ClusterNode {
        ClusterNode {
            role: ClusterRole::Replica,
            slot_ranges: Vec::new(),
            ..master(address, &[])
        }
    }

    #[test]
    fn a_plan_takes_the_top_of_the_source() {
        let node = master("10.0.0.1:7000", &[(0, 9)]);
        // Highest first, so the slots shown are the ones adjacent to the
        // neighbour that owns the next range.
        assert_eq!(pick_slots(&node, 3), vec![9, 8, 7]);
    }

    #[test]
    fn a_plan_carries_on_into_the_next_run_downwards() {
        let node = master("10.0.0.1:7000", &[(0, 3), (10, 12)]);
        assert_eq!(pick_slots(&node, 4), vec![12, 11, 10, 3]);
    }

    #[test]
    fn asking_for_more_than_there_is_moves_what_there_is() {
        let node = master("10.0.0.1:7000", &[(0, 1)]);
        assert_eq!(pick_slots(&node, 10), vec![1, 0]);
        assert!(pick_slots(&node, 0).is_empty());
    }

    #[test]
    fn a_reshard_between_two_healthy_masters_is_allowed() {
        let topology = ClusterTopology {
            nodes: vec![
                master("10.0.0.1:7000", &[(0, 5460)]),
                master("10.0.0.2:7001", &[(5461, 16383)]),
            ],
            ..ClusterTopology::default()
        };
        let (source, target) =
            move_candidates(&topology, "10.0.0.1:7000", "10.0.0.2:7001").expect("two masters");
        assert_eq!(source.address, "10.0.0.1:7000");
        assert_eq!(target.address, "10.0.0.2:7001");
    }

    #[test]
    fn a_replica_a_stranger_and_the_same_node_twice_are_all_refused() {
        let topology = ClusterTopology {
            nodes: vec![
                master("10.0.0.1:7000", &[(0, 5460)]),
                master("10.0.0.2:7001", &[(5461, 16383)]),
                replica("10.0.0.3:7002"),
            ],
            ..ClusterTopology::default()
        };
        for (source, target) in [
            ("10.0.0.1:7000", "10.0.0.1:7000"),
            ("10.0.0.1:7000", "10.0.0.3:7002"),
            ("10.0.0.3:7002", "10.0.0.1:7000"),
            ("10.0.0.1:7000", "10.0.0.9:7000"),
        ] {
            assert!(
                matches!(
                    move_candidates(&topology, source, target),
                    Err(CoreError::InvalidConfig(_))
                ),
                "{source} -> {target} should be refused"
            );
        }
    }

    #[test]
    fn a_failing_node_is_left_out_of_a_reshard() {
        let mut sick = master("10.0.0.2:7001", &[(5461, 16383)]);
        sick.failing = true;
        let topology = ClusterTopology {
            nodes: vec![master("10.0.0.1:7000", &[(0, 5460)]), sick],
            ..ClusterTopology::default()
        };
        assert!(move_candidates(&topology, "10.0.0.1:7000", "10.0.0.2:7001").is_err());
    }

    #[test]
    fn a_migrate_reply_reads_as_a_count_and_nothing_else() {
        assert_eq!(migrated_count(&redis::Value::Int(4)), 4);
        assert_eq!(
            migrated_count(&redis::Value::SimpleString("NOKEY".into())),
            0
        );
        assert_eq!(migrated_count(&redis::Value::Nil), 0);
    }
}
