//! Server-side operations: slow log, clients, the instance's own `INFO` report,
//! plus persistence triggers.
//!
//! These commands are instance-wide, so they reuse any live session rather than
//! opening a per-database one. Mutating operations honour the profile's
//! read-only flag here in Rust — the UI can be tricked, this layer cannot.

use std::time::Duration;

use redis_core::RedisSession;
use rediscat_sdk::{ClientInfo, ErrorCode, IpcError, SlowlogEntry};
use tauri::State;
use uuid::Uuid;

use super::connection::resolve_credentials;
use crate::state::AppState;

/// How many slow-log entries to fetch at once.
const SLOWLOG_LIMIT: i64 = 128;

/// How long a liveness probe may take. Short on purpose: a probe is not a
/// report, and a socket the server has quietly closed would otherwise keep the
/// caller waiting through every TCP retransmission before it gives up.
const PROBE_BUDGET_MS: u64 = 5_000;

/// A live session for server-wide work, with the read-only flag enforced for
/// mutating callers (`allow_write = true`).
pub(crate) async fn admin_session(
    state: &AppState,
    id: Uuid,
    allow_write: bool,
) -> Result<RedisSession, IpcError> {
    let (profile, _) = resolve_credentials(state, id).await?;
    if profile.read_only && allow_write {
        return Err(IpcError::new(
            ErrorCode::ReadOnly,
            "connection is in read-only mode; disable it to change server state",
        ));
    }
    state.sessions.any_session(id).ok_or_else(|| {
        IpcError::new(
            ErrorCode::NotFound,
            format!("no live session for connection {id}; connect first"),
        )
    })
}

#[tauri::command]
pub async fn server_slowlog_list(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<SlowlogEntry>, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    session
        .slowlog_get(SLOWLOG_LIMIT)
        .await
        .map_err(|error| error.to_ipc())
}

#[tauri::command]
pub async fn server_slowlog_reset(state: State<'_, AppState>, id: Uuid) -> Result<(), IpcError> {
    let mut session = admin_session(&state, id, true).await?;
    session.slowlog_reset().await.map_err(|e| e.to_ipc())
}

#[tauri::command]
pub async fn server_clients_list(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<ClientInfo>, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    session.client_list().await.map_err(|e| e.to_ipc())
}

#[tauri::command]
pub async fn server_client_kill(
    state: State<'_, AppState>,
    id: Uuid,
    client_id: String,
) -> Result<(), IpcError> {
    let mut session = admin_session(&state, id, true).await?;
    match session.client_kill(&client_id).await {
        Ok(()) => Ok(()),
        // When the target is this app's own connection, `CLIENT KILL` closes the
        // socket its answer would have travelled on: the reply is lost although
        // the server did drop the client. The session reconnects itself, so ask
        // for the list again — an id that is gone means the kill stood.
        Err(error) => {
            let gone = match session.client_list().await {
                Ok(clients) => !clients.iter().any(|client| client.id == client_id),
                Err(_) => false,
            };
            if gone { Ok(()) } else { Err(error.to_ipc()) }
        }
    }
}

/// One round trip, for a caller that has to know a connection is still there
/// before asking it for a whole report: `INFO` on a socket the server closed
/// costs a timeout, while `PING` costs a millisecond and answers the same
/// question. Returns how long the round trip took.
#[tauri::command]
pub async fn server_ping(state: State<'_, AppState>, id: Uuid) -> Result<u64, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    let budget = Duration::from_millis(PROBE_BUDGET_MS);
    match tokio::time::timeout(budget, session.ping()).await {
        Ok(result) => result.map_err(|error| error.to_ipc()),
        Err(_) => Err(IpcError::new(
            ErrorCode::Timeout,
            format!(
                "no answer to PING within {}s; the connection is gone",
                PROBE_BUDGET_MS / 1000
            ),
        )),
    }
}

/// The whole of `INFO`, in the shape the server printed it — every section,
/// every field, blank lines and all.
///
/// `INFO` is what the instance is actually doing: its version and mode, the
/// memory split, the counters, replication, persistence, keyspace. `CONFIG GET`
/// lists only what a config file could set, which is a different question. The
/// text is handed over verbatim rather than re-encoded as a table, so the
/// comparison page can either take it apart by section or diff the two answers
/// as they stand.
#[tauri::command]
pub async fn server_info_text(state: State<'_, AppState>, id: Uuid) -> Result<String, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    session
        .info(None)
        .await
        .map(|snapshot| snapshot.raw)
        .map_err(|error| error.to_ipc())
}

/// Blocking `SAVE`. The server stops serving every client until the snapshot
/// reaches disk, so this is the one persistence trigger the UI arms behind a
/// second click.
#[tauri::command]
pub async fn server_save(state: State<'_, AppState>, id: Uuid) -> Result<(), IpcError> {
    let mut session = admin_session(&state, id, true).await?;
    session.save().await.map_err(|error| error.to_ipc())
}

#[tauri::command]
pub async fn server_bgsave(state: State<'_, AppState>, id: Uuid) -> Result<(), IpcError> {
    let mut session = admin_session(&state, id, true).await?;
    session.bgsave().await.map_err(|e| e.to_ipc())
}

#[tauri::command]
pub async fn server_bgrewriteaof(state: State<'_, AppState>, id: Uuid) -> Result<(), IpcError> {
    let mut session = admin_session(&state, id, true).await?;
    session.bgrewriteaof().await.map_err(|error| error.to_ipc())
}

/// Where the next snapshot lands: `dir` and `dbfilename` joined. `INFO` names
/// neither, so this is the one `CONFIG GET` the tuning tab asks for — a read,
/// and one a server may already have taken away from us, which answers `None`.
#[tauri::command]
pub async fn server_snapshot_path(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Option<String>, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    Ok(session.snapshot_path().await)
}
