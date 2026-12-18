//! Stream consumer-group management, surfaced inside a stream key's inspector.
//!
//! Unlike the instance-wide server commands, these are keyed to one stream and
//! one database, so they reuse the per-database session guard. Reads run with
//! `allow_write = false`; every mutation runs with `allow_write = true` so a
//! read-only profile is blocked here in Rust, not just in the UI.

use rediscat_sdk::{ErrorCode, IpcError, StreamConsumerInfo, StreamGroupInfo, StreamPendingEntry};
use tauri::State;
use uuid::Uuid;

use super::value::{guard_session, record_op};
use crate::state::AppState;

/// Cap on entries claimed by one XAUTOCLAIM call.
const AUTOCLAIM_COUNT: i64 = 128;

#[tauri::command]
pub async fn stream_groups(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
) -> Result<Vec<StreamGroupInfo>, IpcError> {
    let (_profile, mut session) = guard_session(&state, id, db, false).await?;
    session
        .xinfo_groups(&key)
        .await
        .map_err(|error| error.to_ipc())
}

#[tauri::command]
pub async fn stream_consumers(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    group: String,
) -> Result<Vec<StreamConsumerInfo>, IpcError> {
    let (_profile, mut session) = guard_session(&state, id, db, false).await?;
    session
        .xinfo_consumers(&key, &group)
        .await
        .map_err(|error| error.to_ipc())
}

#[tauri::command]
pub async fn stream_pending(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    group: String,
) -> Result<Vec<StreamPendingEntry>, IpcError> {
    let (_profile, mut session) = guard_session(&state, id, db, false).await?;
    session
        .xpending(&key, &group)
        .await
        .map_err(|error| error.to_ipc())
}

#[tauri::command]
pub async fn stream_group_create(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    group: String,
    start_id: String,
    mkstream: bool,
) -> Result<(), IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    let start = if start_id.trim().is_empty() {
        "$"
    } else {
        start_id.trim()
    };
    session
        .xgroup_create(&key, &group, start, mkstream)
        .await
        .map_err(|error| error.to_ipc())?;
    let detail = format!("{group} @ {start}");
    record_op(
        &state,
        &profile,
        db,
        "streamGroupCreate",
        Some(&key),
        Some(&detail),
    );
    Ok(())
}

#[tauri::command]
pub async fn stream_group_destroy(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    group: String,
) -> Result<(), IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    let destroyed = session
        .xgroup_destroy(&key, &group)
        .await
        .map_err(|error| error.to_ipc())?;
    if destroyed == 0 {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            format!("consumer group {group} does not exist"),
        ));
    }
    let detail = group.clone();
    record_op(
        &state,
        &profile,
        db,
        "streamGroupDestroy",
        Some(&key),
        Some(&detail),
    );
    Ok(())
}

#[tauri::command]
pub async fn stream_create_consumer(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    group: String,
    consumer: String,
) -> Result<(), IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    session
        .xgroup_create_consumer(&key, &group, &consumer)
        .await
        .map_err(|error| error.to_ipc())?;
    let detail = format!("{group}/{consumer}");
    record_op(
        &state,
        &profile,
        db,
        "streamCreateConsumer",
        Some(&key),
        Some(&detail),
    );
    Ok(())
}

/// Remove a consumer and the entries pending on it with `XGROUP DELCONSUMER`.
#[tauri::command]
pub async fn stream_delete_consumer(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    group: String,
    consumer: String,
) -> Result<(), IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    session
        .xgroup_del_consumer(&key, &group, &consumer)
        .await
        .map_err(|error| error.to_ipc())?;
    let detail = format!("{group}/{consumer}");
    record_op(
        &state,
        &profile,
        db,
        "streamDeleteConsumer",
        Some(&key),
        Some(&detail),
    );
    Ok(())
}

#[tauri::command]
pub async fn stream_group_set_id(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    group: String,
    start_id: String,
) -> Result<(), IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    session
        .xgroup_set_id(&key, &group, start_id.trim())
        .await
        .map_err(|error| error.to_ipc())?;
    let detail = format!("{group} -> {}", start_id.trim());
    record_op(
        &state,
        &profile,
        db,
        "streamGroupSetId",
        Some(&key),
        Some(&detail),
    );
    Ok(())
}

#[tauri::command]
pub async fn stream_ack(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    group: String,
    ids: Vec<String>,
) -> Result<i64, IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    if ids.is_empty() {
        return Ok(0);
    }
    let acked = session
        .xack(&key, &group, &ids)
        .await
        .map_err(|error| error.to_ipc())?;
    let detail = format!("{group}: {} ids", ids.len());
    record_op(&state, &profile, db, "streamAck", Some(&key), Some(&detail));
    Ok(acked)
}

#[tauri::command]
pub async fn stream_autoclaim(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    group: String,
    consumer: String,
    min_idle_ms: i64,
) -> Result<i64, IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    let claimed = session
        .xautoclaim(&key, &group, &consumer, min_idle_ms.max(0), AUTOCLAIM_COUNT)
        .await
        .map_err(|error| error.to_ipc())?;
    let detail = format!("{group}/{consumer} idle>={min_idle_ms}ms");
    record_op(
        &state,
        &profile,
        db,
        "streamAutoClaim",
        Some(&key),
        Some(&detail),
    );
    Ok(claimed)
}
