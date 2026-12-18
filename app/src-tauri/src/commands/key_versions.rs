//! Local snapshots of keys, kept in the app database and restored with the
//! server's own `DUMP` bytes. Nothing here writes to Redis unless the operator
//! asks for a specific version back.

use redis_rdb::{RdbIndex, rdb_from_dump_in_db};
use rediscat_sdk::{
    EditionCapability, ErrorCode, IpcError, KeyType, KeyVersionRecord, KeyVersionSettings,
    RdbKeyQuery, RdbValue, ValueEnvelope,
};
use tauri::{AppHandle, State, WebviewWindow};
use uuid::Uuid;

use super::connection::{run_blocking, storage_error};
use super::keyspace::{ChangeKind, emit_changed};
use super::value::guard_session;
use crate::state::AppState;

fn ensure_version_history(state: &AppState) -> Result<(), IpcError> {
    crate::license::ensure_capability(&state.license, EditionCapability::VersionHistory)
}

/// The retention rule the snapshot writer is using. Defaults to ten versions
/// per key until the user changes it.
#[tauri::command]
pub async fn key_version_settings_get(
    state: State<'_, AppState>,
) -> Result<KeyVersionSettings, IpcError> {
    ensure_version_history(&state)?;
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.key_version_settings().map_err(storage_error)).await
}

/// Persist a retention rule and prune history that is already over the cap.
#[tauri::command]
pub async fn key_version_settings_set(
    state: State<'_, AppState>,
    settings: KeyVersionSettings,
) -> Result<KeyVersionSettings, IpcError> {
    ensure_version_history(&state)?;
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .set_key_version_settings(settings)
            .map_err(storage_error)
    })
    .await
}

/// Newest-first list of locally saved snapshots for one key. The payload never
/// leaves this process: the webview only needs enough to draw the list.
#[tauri::command]
pub async fn key_version_list(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    limit: Option<usize>,
) -> Result<Vec<KeyVersionRecord>, IpcError> {
    ensure_version_history(&state)?;
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .key_versions(id, db, &key, limit.unwrap_or(200))
            .map_err(storage_error)
    })
    .await
}

/// Attach the operator's own note to one saved version. The note is kept in the
/// app database only — it never travels to Redis.
#[tauri::command]
pub async fn key_version_set_note(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    version_id: String,
    note: String,
) -> Result<KeyVersionRecord, IpcError> {
    ensure_version_history(&state)?;
    let profiles = state.profiles.clone();
    let lookup = profiles.clone();
    let requested = version_id.clone();
    let stored = run_blocking(move || lookup.key_version(&requested).map_err(storage_error))
        .await?
        .ok_or_else(|| IpcError::new(ErrorCode::NotFound, "key version not found"))?;
    if stored.record.conn_id != id.to_string() || stored.record.db != db {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "key version belongs to another connection or database",
        ));
    }
    let conn_id = id;
    let record_id = version_id;
    run_blocking(move || {
        profiles
            .set_key_version_note(conn_id, &record_id, &note)
            .map_err(storage_error)?
            .ok_or_else(|| IpcError::new(ErrorCode::NotFound, "key version not found"))
    })
    .await
}

/// Drop one key's saved snapshots. Returns how many rows were removed.
#[tauri::command]
pub async fn key_version_clear(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
) -> Result<u64, IpcError> {
    ensure_version_history(&state)?;
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .clear_key_versions(id, Some(db), Some(&key))
            .map_err(storage_error)
    })
    .await
}

/// One snapshot decoded into the same value page the key inspector draws.
/// Nothing is restored to Redis: the saved bytes are wrapped as a tiny in-memory
/// RDB and read by the offline decoder, so viewing a version has no side effects.
#[tauri::command]
pub async fn key_version_detail(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    version_id: String,
    start: Option<u64>,
    limit: Option<u64>,
) -> Result<RdbValue, IpcError> {
    ensure_version_history(&state)?;
    let profiles = state.profiles.clone();
    let requested = version_id.clone();
    let stored = run_blocking(move || profiles.key_version(&requested).map_err(storage_error))
        .await?
        .ok_or_else(|| IpcError::new(ErrorCode::NotFound, "key version not found"))?;
    if stored.record.conn_id != id.to_string() || stored.record.db != db {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "key version belongs to another connection or database",
        ));
    }

    let key = stored.record.key.clone();
    let created_at = stored.record.created_at;
    // The wrapper records the database too: the key page below filters on it,
    // and a snapshot taken in DB 1 or beyond must still resolve.
    let wrapped =
        rdb_from_dump_in_db(u32::from(db), &key, &stored.payload).map_err(super::rdb::to_ipc)?;
    run_blocking(move || {
        let index = RdbIndex::from_bytes(wrapped, created_at).map_err(super::rdb::to_ipc)?;
        let found = index.key_page(&RdbKeyQuery {
            db: Some(u32::from(db)),
            search: Some(key),
            case_insensitive: false,
            limit: 1,
            ..RdbKeyQuery::default()
        });
        let indexed = found.items.into_iter().next().ok_or_else(|| {
            IpcError::new(ErrorCode::NotFound, "the snapshot has no readable key")
        })?;
        // Zero asks the decoder for its own default window: a full 64 KiB for
        // strings (where `limit` means bytes) and its normal item page for
        // collections. A fixed 200 would show only the first 200 bytes of a
        // string snapshot and look like the stored value had lost its tail.
        index
            .value(indexed.offset, start.unwrap_or(0), limit.unwrap_or(0))
            .map_err(super::rdb::to_ipc)
    })
    .await
}

/// Put one saved snapshot back, after saving the value it replaces as another
/// version. Restoring is therefore reversible from the same list.
#[tauri::command]
pub async fn key_version_restore(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    version_id: String,
) -> Result<ValueEnvelope, IpcError> {
    ensure_version_history(&state)?;
    let (profile, mut session) = guard_session(&state, id, db, true).await?;

    let profiles = state.profiles.clone();
    let requested = version_id.clone();
    let stored = run_blocking(move || profiles.key_version(&requested).map_err(storage_error))
        .await?
        .ok_or_else(|| IpcError::new(ErrorCode::NotFound, "key version not found"))?;
    if stored.record.conn_id != id.to_string() || stored.record.db != db {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "key version belongs to another connection or database",
        ));
    }

    let key = stored.record.key.clone();
    // The current value becomes a version of its own, so a mistaken restore is
    // not a one-way door. A missing key simply has nothing worth snapshotting.
    let current = session
        .dump_keys(std::slice::from_ref(&key))
        .await
        .ok()
        .and_then(|dumps| dumps.first().cloned());
    if let Some(current) = current {
        let profiles = state.profiles.clone();
        let payload = current.payload;
        let key_type: KeyType = current.key_type;
        let ttl_ms = current.ttl_ms;
        let snapshot_key = key.clone();
        let _ = run_blocking(move || {
            profiles
                .record_key_version(
                    id,
                    db,
                    &snapshot_key,
                    key_type,
                    ttl_ms,
                    &payload,
                    "restore",
                    Some("value replaced by a restore"),
                )
                .map_err(storage_error)
        })
        .await;
    }

    session
        .restore(&key, stored.record.ttl_ms, &stored.payload, true)
        .await
        .map_err(|error| error.to_ipc())?;

    let profiles = state.profiles.clone();
    let conn_name = profile.name.clone();
    let written = key.clone();
    let _ = run_blocking(move || {
        profiles
            .record_operation(
                id,
                &conn_name,
                db,
                "keyVersionRestore",
                Some(&written),
                Some(&version_id),
                "ok",
            )
            .map_err(storage_error)
    })
    .await;
    emit_changed(&app, window.label(), id, db, &key, ChangeKind::Added, None);

    session
        .read_value(&key, 0, 0, None)
        .await
        .map_err(|error| error.to_ipc())
}
