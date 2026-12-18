//! Key favourites and visit history. Both shelves stay in the app database:
//! they remember which keys a connection cares about, never their values.

use std::time::{SystemTime, UNIX_EPOCH};

use rediscat_sdk::{IpcError, KeyType, SavedKey, SavedKeysChanged};
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

use super::connection::{run_blocking, storage_error};
use crate::license::ensure_count;
use crate::state::AppState;

/// Broadcast after a favourite or history row changes in the app database.
const CHANGED_EVENT: &str = "saved://changed";

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// A shelf saves the type the UI saw; an absent value keeps the older `none`.
fn saved_type(raw: Option<String>) -> KeyType {
    raw.map(|value| KeyType::from_redis_type(&value))
        .unwrap_or(KeyType::None)
}

/// Tell every window to re-read both shelves of one connection. The write has
/// already landed, so a window that misses the event only stays one refresh
/// behind, never ahead of the database.
fn emit_changed(app: &AppHandle, id: Uuid, db: u8) {
    let event = SavedKeysChanged {
        conn_id: id.to_string(),
        db,
    };
    if let Err(error) = app.emit(CHANGED_EVENT, event) {
        tracing::warn!(%id, %db, %error, "saved keys change listener unavailable");
    }
}

/// Pinned keys for one connection, newest first.
#[tauri::command]
pub async fn key_favorite_list(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<SavedKey>, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.key_favorites(id).map_err(storage_error)).await
}

/// Pin a key. The basic edition stops at 20 pinned keys per connection.
#[tauri::command]
pub async fn key_favorite_add(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    key_type: Option<String>,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    let current =
        run_blocking(move || profiles.key_favorite_count(id).map_err(storage_error)).await?;
    if !is_pinned(&state, id, db, &key).await? {
        ensure_count(&state.license, |limits| limits.favorite_keys, current + 1)?;
    }
    let profiles = state.profiles.clone();
    let at = now_millis();
    let key_type = saved_type(key_type);
    run_blocking(move || {
        profiles
            .key_favorite_add(id, db, &key, at, key_type)
            .map_err(storage_error)
    })
    .await?;
    emit_changed(&app, id, db);
    Ok(())
}

/// Unpin one key; unpinning a key that is not on the shelf is a no-op.
#[tauri::command]
pub async fn key_favorite_remove(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .key_favorite_remove(id, db, &key)
            .map_err(storage_error)
    })
    .await?;
    emit_changed(&app, id, db);
    Ok(())
}

/// Recently opened keys for one connection, newest first.
#[tauri::command]
pub async fn key_history_list(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<SavedKey>, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.key_history(id).map_err(storage_error)).await
}

/// Record a visit. Reopening a key moves its existing row to the front.
/// The basic edition keeps 20 rows; further visits are silently dropped so
/// browsing a large keyspace never turns into a stream of licence errors.
#[tauri::command]
pub async fn key_history_record(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    key_type: Option<String>,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    let history = run_blocking(move || profiles.key_history(id).map_err(storage_error)).await?;
    let already = history.iter().any(|row| row.db == db && row.key == key);
    let limit = state.license.info().limits.history_keys;
    if !already && limit != 0 && history.len() >= limit as usize {
        return Ok(());
    }
    let profiles = state.profiles.clone();
    let at = now_millis();
    let key_type = saved_type(key_type);
    run_blocking(move || {
        profiles
            .key_history_touch(id, db, &key, at, key_type)
            .map_err(storage_error)
    })
    .await?;
    emit_changed(&app, id, db);
    Ok(())
}

/// Forget one visited key.
#[tauri::command]
pub async fn key_history_remove(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .key_history_remove(id, db, &key)
            .map_err(storage_error)
    })
    .await?;
    emit_changed(&app, id, db);
    Ok(())
}

/// Empty one database's pinned shelf. Only the UI asks for this, behind a
/// confirmation; the other databases keep their pins.
#[tauri::command]
pub async fn key_favorite_clear(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.key_favorite_clear(id, db).map_err(storage_error)).await?;
    emit_changed(&app, id, db);
    Ok(())
}

/// Empty one database's visit history.
#[tauri::command]
pub async fn key_history_clear(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.key_history_clear(id, db).map_err(storage_error)).await?;
    emit_changed(&app, id, db);
    Ok(())
}

async fn is_pinned(
    state: &State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: &str,
) -> Result<bool, IpcError> {
    let profiles = state.profiles.clone();
    let wanted = key.to_string();
    let rows = run_blocking(move || profiles.key_favorites(id).map_err(storage_error)).await?;
    Ok(rows.iter().any(|row| row.db == db && row.key == wanted))
}
