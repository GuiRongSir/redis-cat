use serde::{Deserialize, Serialize};

/// Which end of a replication pair a cluster node is.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClusterRole {
    /// Owns at least one hash slot and can be written to.
    #[default]
    Master,
    /// Copies a master. Reads may go to it, writes never.
    Replica,
}

/// An inclusive run of hash slots, as one master owns it. `start == end` is a
/// single slot; the whole keyspace is `[0, 16383]`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotRange {
    pub start: u16,
    pub end: u16,
}

impl SlotRange {
    pub fn contains(&self, slot: u16) -> bool {
        slot >= self.start && slot <= self.end
    }
}

/// One node as `CLUSTER NODES` reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterNode {
    /// The 40-character node id the cluster uses internally.
    pub node_id: String,
    /// `host:port` clients should reach this node on — the address a scan of
    /// this node has to connect to.
    pub address: String,
    pub role: ClusterRole,
    /// Slots this master owns. Always empty for a replica, which serves its
    /// master's slots rather than owning any.
    pub slot_ranges: Vec<SlotRange>,
    /// The node that answered `CLUSTER NODES`. Every node prints its own line
    /// with the `myself` flag, so this is how the UI marks where it is looking
    /// from.
    pub myself: bool,
    /// Whether the cluster has flagged this node as failing. A failing master
    /// means the slots it owns are currently unservable.
    pub failing: bool,
    /// Whether the node's cluster link is in the `connected` state. A node can
    /// be reachable and still unseen by the rest of the cluster, which is what
    /// this reads as false — and its `pong` timings are then not to be trusted.
    pub link_connected: bool,
}

impl ClusterNode {
    pub fn owns(&self, slot: u16) -> bool {
        self.slot_ranges.iter().any(|range| range.contains(slot))
    }
}

/// The cluster's own account of itself: `CLUSTER INFO` plus `CLUSTER NODES`.
///
/// Both are read from the server rather than derived by the client, so a
/// half-migrated or degraded cluster reports what it really is instead of
/// whatever a local calculation would guess.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterTopology {
    /// `ok` when every slot is servable, `fail` otherwise.
    pub state: String,
    /// Slots that have an owner, out of 16384.
    pub slots_assigned: u16,
    pub slots_ok: u16,
    pub slots_fail: u16,
    /// Nodes the cluster knows about, masters and replicas together.
    pub known_nodes: u16,
    /// Replicas counted out of the node table — `CLUSTER INFO` reports no
    /// replica count, and only the table says which node copies which.
    pub known_replicas: u16,
    /// Masters that own at least one slot.
    pub cluster_size: u16,
    pub current_epoch: u64,
    pub nodes: Vec<ClusterNode>,
}

impl ClusterTopology {
    /// The masters that own at least one slot. These are the nodes holding data;
    /// a master that lost every slot to a reslot reads as empty here.
    pub fn masters(&self) -> impl Iterator<Item = &ClusterNode> {
        self.nodes
            .iter()
            .filter(|node| node.role == ClusterRole::Master && !node.slot_ranges.is_empty())
    }

    /// The master that owns `slot`, or `None` while nothing does.
    pub fn master_for_slot(&self, slot: u16) -> Option<&ClusterNode> {
        self.masters().find(|node| node.owns(slot))
    }
}

/// Where one key lives, asked of the server rather than computed locally.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySlotInfo {
    pub key: String,
    /// The hash slot `CLUSTER KEYSLOT` returned, hash tags already applied.
    pub slot: u16,
    /// The master owning that slot, resolved through the topology. `None`
    /// while a slot has no owner — which is what an unfinished reslotting
    /// looks like from the outside.
    pub address: Option<String>,
    pub node_id: Option<String>,
}

/// One slot a reshard plan hands over, with the keys it held when the plan was
/// read. A slot with no keys still moves: ownership is the unit, not data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotMove {
    pub slot: u16,
    pub keys: u64,
}

/// What a reshard would do, read from the servers before anything is written:
/// which slots leave which master, and how many keys that means moving.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReshardPlan {
    /// `host:port` of the master giving slots up.
    pub source: String,
    /// The source's node id, which the target has to be told it is importing from.
    pub source_id: String,
    pub target: String,
    pub target_id: String,
    pub slots: Vec<SlotMove>,
    /// Keys the plan expects to move, summed from the per-slot counts.
    pub total_keys: u64,
}

/// What one step of a reshard did. A step moves at most one batch of keys of
/// one slot, so a caller can stop between steps and report progress meanwhile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReshardStep {
    pub slot: u16,
    /// Keys this step handed over.
    pub moved: u64,
    /// Keys still on the source in this slot.
    pub remaining: u64,
    /// Whether the slot now belongs to the target. A slot with no keys is
    /// finalized by the first step that finds it empty.
    pub finalized: bool,
}
