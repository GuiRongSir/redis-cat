//! Cluster topology, slot lookup, and the two operations that change a cluster
//! rather than describe it: resharding slots between masters and promoting a
//! replica.
//!
//! Topology and lookup are read from the server rather than reconstructed
//! locally: `CLUSTER INFO` and `CLUSTER NODES` say what the cluster thinks it
//! is, including the parts that are broken, and `CLUSTER KEYSLOT` is the only
//! slot function that counts. A client-side CRC16 would be a second
//! implementation free to drift from the server's.

use redis_core::{
    ConnectSecrets, MigrateAuth, RedisSession, move_candidates, node_profile, parse_node_address,
    pick_slots, reshard_step,
};
use rediscat_sdk::{
    ClusterRole, ClusterTopology, ConnectionProfile, ErrorCode, IpcError, KeySlotInfo, ReshardPlan,
    ReshardStep, SlotMove,
};
use tauri::State;
use uuid::Uuid;

use super::connection::resolve_credentials;
use crate::state::AppState;

fn live_session(
    state: &State<'_, AppState>,
    id: Uuid,
) -> Result<redis_core::RedisSession, IpcError> {
    state.sessions.any_session(id).ok_or_else(|| {
        IpcError::new(
            ErrorCode::NotFound,
            format!("no live session for connection {id}; connect first"),
        )
    })
}

/// What a cluster-wide write needs beyond a topology read: the credentials a
/// node session is opened with, and a connection that may change the cluster.
struct OpsContext {
    profile: ConnectionProfile,
    secrets: ConnectSecrets,
}

async fn ops_context(state: &AppState, id: Uuid) -> Result<OpsContext, IpcError> {
    let (profile, secrets) = resolve_credentials(state, id).await?;
    if profile.mode != rediscat_sdk::ConnectionMode::Cluster {
        return Err(IpcError::new(
            ErrorCode::Unsupported,
            "cluster operations need a cluster connection".to_string(),
        ));
    }
    if profile.read_only {
        return Err(IpcError::new(
            ErrorCode::ReadOnly,
            "connection is in read-only mode; disable it to change the cluster".to_string(),
        ));
    }
    if state.sessions.any_session(id).is_none() {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            format!("no live session for connection {id}; connect first"),
        ));
    }
    Ok(OpsContext { profile, secrets })
}

/// A session that speaks for one node only. `CLUSTER SETSLOT` and `MIGRATE`
/// carry no key, so a cluster connection would hand them to whichever node it
/// pleases — and a slot is moved by talking to the two nodes that hold it.
async fn open_node(context: &OpsContext, address: &str) -> Result<RedisSession, IpcError> {
    let profile = node_profile(&context.profile, address).map_err(|error| error.to_ipc())?;
    RedisSession::connect(&profile, &context.secrets)
        .await
        .map_err(|error| error.to_ipc())
}

/// The cluster's own view of itself: state counters plus every node it knows.
/// Answered the same from any node, since they all share the config epoch.
#[tauri::command]
pub async fn cluster_topology(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<ClusterTopology, IpcError> {
    let mut session = live_session(&state, id)?;
    session
        .cluster_topology()
        .await
        .map_err(|error| error.to_ipc())
}

/// Which master a key belongs to. The slot comes from the server; the owner is
/// looked up in the topology the server just described, so a slot mid-migration
/// reports the node that is actually answering for it.
#[tauri::command]
pub async fn cluster_key_slot(
    state: State<'_, AppState>,
    id: Uuid,
    key: String,
) -> Result<KeySlotInfo, IpcError> {
    let mut session = live_session(&state, id)?;
    let slot = session
        .cluster_keyslot(&key)
        .await
        .map_err(|error| error.to_ipc())?;
    let topology = session
        .cluster_topology()
        .await
        .map_err(|error| error.to_ipc())?;
    let owner = topology.master_for_slot(slot);
    Ok(KeySlotInfo {
        key,
        slot,
        address: owner.map(|node| node.address.clone()),
        node_id: owner.map(|node| node.node_id.clone()),
    })
}

/// What a reshard would do, read before anything is written: the highest slots
/// the source owns, and how many keys each of them holds right now.
///
/// The key counts come from the source itself, because that is the node the
/// keys have to leave.
#[tauri::command]
pub async fn cluster_reshard_plan(
    state: State<'_, AppState>,
    id: Uuid,
    source: String,
    target: String,
    slots: u16,
) -> Result<ReshardPlan, IpcError> {
    let context = ops_context(&state, id).await?;
    let mut seed = live_session(&state, id)?;
    let topology = seed
        .cluster_topology()
        .await
        .map_err(|error| error.to_ipc())?;
    let (source_node, target_node) =
        move_candidates(&topology, &source, &target).map_err(|error| error.to_ipc())?;
    let picked = pick_slots(source_node, slots);
    if picked.is_empty() {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "a reshard needs at least one slot".to_string(),
        ));
    }
    let mut node = open_node(&context, &source_node.address).await?;
    let counts = node
        .cluster_count_keys_in_slots(&picked)
        .await
        .map_err(|error| error.to_ipc())?;
    let moves: Vec<SlotMove> = picked
        .into_iter()
        .zip(counts)
        .map(|(slot, keys)| SlotMove { slot, keys })
        .collect();
    Ok(ReshardPlan {
        source: source_node.address.clone(),
        source_id: source_node.node_id.clone(),
        target: target_node.address.clone(),
        target_id: target_node.node_id.clone(),
        total_keys: moves.iter().map(|entry| entry.keys).sum(),
        slots: moves,
    })
}

/// Moves one batch of one slot, and finalizes the slot once it is empty.
///
/// A step is idempotent: asking again for a slot that already changed hands
/// answers "finalized" instead of moving anything twice, and a step that
/// failed halfway can be repeated — the slot is still importing and migrating,
/// and the keys that already left are no longer on the source.
#[tauri::command]
pub async fn cluster_reshard_step(
    state: State<'_, AppState>,
    id: Uuid,
    source: String,
    target: String,
    slot: u16,
) -> Result<ReshardStep, IpcError> {
    let context = ops_context(&state, id).await?;
    let mut seed = live_session(&state, id)?;
    let topology = seed
        .cluster_topology()
        .await
        .map_err(|error| error.to_ipc())?;
    let (source_node, target_node) =
        move_candidates(&topology, &source, &target).map_err(|error| error.to_ipc())?;
    match topology.master_for_slot(slot) {
        Some(node) if node.address == source_node.address => {}
        Some(node) if node.address == target_node.address => {
            return Ok(ReshardStep {
                slot,
                moved: 0,
                remaining: 0,
                finalized: true,
            });
        }
        _ => {
            return Err(IpcError::new(
                ErrorCode::InvalidConfig,
                format!(
                    "slot {slot} belongs to neither {source} nor {target}, so it is not in this plan"
                ),
            ));
        }
    }
    let (target_host, target_port) = parse_node_address(&target_node.address).ok_or_else(|| {
        IpcError::new(
            ErrorCode::InvalidConfig,
            format!(
                "the target address {} is not diallable, so no key can be sent to it",
                target_node.address
            ),
        )
    })?;

    let mut from = open_node(&context, &source_node.address).await?;
    let mut to = open_node(&context, &target_node.address).await?;
    reshard_step(
        &mut from,
        &mut to,
        slot,
        &source_node.node_id,
        &target_node.node_id,
        (target_host, target_port),
        MigrateAuth {
            username: context.profile.username.as_deref(),
            password: context.secrets.password(),
        },
    )
    .await
    .map_err(|error| error.to_ipc())
}

/// Promotes one replica, then answers with the topology the cluster reports
/// afterwards. The promotion itself is asynchronous on the servers' side, so a
/// caller that wants to see the roles swapped re-reads the topology.
#[tauri::command]
pub async fn cluster_failover(
    state: State<'_, AppState>,
    id: Uuid,
    address: String,
    force: bool,
) -> Result<ClusterTopology, IpcError> {
    let context = ops_context(&state, id).await?;
    let mut seed = live_session(&state, id)?;
    let topology = seed
        .cluster_topology()
        .await
        .map_err(|error| error.to_ipc())?;
    let node = topology
        .nodes
        .iter()
        .find(|node| node.address == address)
        .ok_or_else(|| {
            IpcError::new(
                ErrorCode::NotFound,
                format!("{address} is not a node of this cluster"),
            )
        })?;
    if node.role != ClusterRole::Replica {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            format!("{address} is a master; a failover starts from one of its replicas"),
        ));
    }
    let mut replica = open_node(&context, &address).await?;
    replica
        .cluster_failover(force)
        .await
        .map_err(|error| error.to_ipc())?;
    seed.cluster_topology()
        .await
        .map_err(|error| error.to_ipc())
}
