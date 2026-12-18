use serde::{Deserialize, Serialize};

/// The master a set of sentinels watches, as those sentinels describe it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentinelMaster {
    /// The name the sentinels know it under — the profile's master name.
    pub name: String,
    /// `ip:port` the sentinels currently send clients to. After a failover this
    /// is the promoted replica, not the address that was configured.
    pub address: String,
    /// Run id of the server currently holding that address.
    pub run_id: String,
    /// The flags as printed: `master`, plus `s_down`, `odown` or
    /// `active-failover` while something is wrong.
    pub flags: Vec<String>,
    /// What the server itself last answered about its role. A master the
    /// sentinels have demoted says `slave` here, which is the disagreement worth
    /// seeing.
    pub role_reported: String,
    /// Whether the sentinels can reach it at all: none of the down flags set.
    pub link_up: bool,
    /// How many sentinels must agree it is down before it is declared so.
    pub quorum: u16,
    /// `down-after-milliseconds`: how long a missed ping counts as down.
    pub down_after_ms: u64,
    /// How long a failover may take before it is abandoned and retried.
    pub failover_timeout_ms: u64,
    /// How many replicas may re-sync at once after a failover.
    pub parallel_syncs: u16,
}

/// A replica of that master, from the same point of view.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentinelReplica {
    pub address: String,
    pub run_id: String,
    pub flags: Vec<String>,
    /// What the server itself last answered. A replica that says `master` is
    /// running free of its master.
    pub role_reported: String,
    /// Whether the sentinels can reach it.
    pub link_up: bool,
    /// Whether its own link to the master is up. A replica can answer `PONG`
    /// and still be copying nothing.
    pub master_link_ok: bool,
}

/// Another sentinel watching the same master.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentinelPeer {
    pub address: String,
    /// The peer's own id, which is also what a leader election is voted for.
    pub run_id: String,
    pub flags: Vec<String>,
    /// Whether this peer is reachable. A downed peer is one of the votes a
    /// failover cannot count on.
    pub link_up: bool,
    /// The leader this sentinel voted for in the last election. `None` while it
    /// has voted for nobody, which is what a quiet cluster prints as `?`.
    pub voted_leader: Option<String>,
}

/// One master and everything the sentinels watching it believe about it, read
/// from a sentinel rather than from the master itself — a master knows nothing
/// about who is watching it, and nothing about who it demoted.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentinelTopology {
    pub master_name: String,
    /// `None` when the sentinel asked watches no master of that name.
    pub master: Option<SentinelMaster>,
    pub replicas: Vec<SentinelReplica>,
    /// The other sentinels, this one's peers. The list is the sentinel's own, so
    /// it says how many votes a failover can actually gather.
    pub sentinels: Vec<SentinelPeer>,
}
