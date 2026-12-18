//! What the sentinels believe about the master this connection was resolved from.
//!
//! These questions cannot be asked of the live session. A sentinel-mode
//! connection is resolved down to the master, and a master knows nothing about
//! who watches it, about the replicas it demoted, or about the other sentinels —
//! `SENTINEL` is answered only by a server running in sentinel mode. So each
//! refresh opens one short-lived link to the sentinel the profile names, asks it,
//! and drops the link again.

use redis_core::{ConnectSecrets, RedisSession};
use rediscat_sdk::{ConnectionMode, ErrorCode, IpcError, SentinelMaster, SentinelTopology};
use tauri::State;
use uuid::Uuid;

use super::connection::{ConnectionTestInput, resolve_credentials};
use crate::state::AppState;

/// A session with the profile's sentinel, plus the name it watches. Every
/// sentinel question starts the same way: the live session speaks for the
/// master, and only a sentinel answers `SENTINEL`. A write is refused on a
/// read-only profile here rather than in the panel alone.
async fn sentinel_session(
    state: &AppState,
    id: Uuid,
    write: bool,
) -> Result<(RedisSession, String), IpcError> {
    let (profile, secrets) = resolve_credentials(state, id).await?;
    if write && profile.read_only {
        return Err(IpcError::new(
            ErrorCode::ReadOnly,
            format!(
                "{} is read-only; disable it to change its sentinel group",
                profile.name
            ),
        ));
    }
    if profile.mode != ConnectionMode::Sentinel {
        return Err(IpcError::new(
            ErrorCode::Unsupported,
            format!(
                "{} is not a sentinel connection, so no sentinel describes it",
                profile.name
            ),
        ));
    }
    let master_name = profile
        .sentinel_master
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| {
            IpcError::new(
                ErrorCode::InvalidConfig,
                format!(
                    "{} has no master name set, so there is nothing to ask a sentinel for",
                    profile.name
                ),
            )
        })?
        .to_string();
    let session = RedisSession::connect_sentinel_seed(&profile, secrets.password())
        .await
        .map_err(|error| error.to_ipc())?;
    Ok((session, master_name))
}

/// The groups a sentinel watches, asked before this profile knows which one it
/// is for.
///
/// Driven by the dialog's form rather than by a saved profile: the master name
/// is the field being filled in, so it is the one thing the profile cannot
/// carry yet. The address, credentials and TLS settings come from the form, and
/// a saved profile's stored password fills in whatever the form left blank — the
/// same precedence a connection test uses. A sentinel connection is never
/// tunnelled, so there is no SSH secret to weigh in.
#[tauri::command]
pub async fn sentinel_groups(
    state: State<'_, AppState>,
    input: ConnectionTestInput,
) -> Result<Vec<SentinelMaster>, IpcError> {
    let profile = input.profile;
    if profile.mode != ConnectionMode::Sentinel {
        return Err(IpcError::new(
            ErrorCode::Unsupported,
            format!("{} is not a sentinel connection", profile.name),
        ));
    }
    let mut secrets = if profile.id.is_nil() {
        ConnectSecrets::default()
    } else {
        resolve_credentials(&state, profile.id).await?.1
    };
    if let Some(password) = input.password.filter(|value| !value.is_empty()) {
        secrets.password = Some(password);
    }
    let mut session = RedisSession::connect_sentinel_seed(&profile, secrets.password())
        .await
        .map_err(|error| error.to_ipc())?;
    session
        .sentinel_groups()
        .await
        .map_err(|error| error.to_ipc())
}

/// One sentinel's account of the master it watches, with its replicas and its
/// own peers. Read from a single sentinel, so it is that sentinel's belief —
/// which is the point: a second opinion is what `SENTINEL SENTINELS` lists.
#[tauri::command]
pub async fn sentinel_topology(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<SentinelTopology, IpcError> {
    let (mut session, master_name) = sentinel_session(&state, id, false).await?;
    session
        .sentinel_topology(&master_name)
        .await
        .map_err(|error| error.to_ipc())
}

/// Fails over now, without waiting for a timeout: the sentinel picks the
/// replica with the best offset, promotes it and reconfigures the old master.
/// Answers the topology read right after the request; the rest of the
/// sentinels agree a moment later, so a caller that wants to see the new
/// roles re-reads it.
#[tauri::command]
pub async fn sentinel_failover(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<SentinelTopology, IpcError> {
    let (mut session, master_name) = sentinel_session(&state, id, true).await?;
    session
        .sentinel_failover(&master_name)
        .await
        .map_err(|error| error.to_ipc())?;
    session
        .sentinel_topology(&master_name)
        .await
        .map_err(|error| error.to_ipc())
}

/// Makes this sentinel forget the masters matching the name and rediscover
/// them, which is how a stale view is dropped. Answers how many were reset.
#[tauri::command]
pub async fn sentinel_reset(state: State<'_, AppState>, id: Uuid) -> Result<u32, IpcError> {
    let (mut session, master_name) = sentinel_session(&state, id, true).await?;
    session
        .sentinel_reset(&master_name)
        .await
        .map_err(|error| error.to_ipc())
}
