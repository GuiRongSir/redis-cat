//! Console command favourites. Connection rows are scoped to one profile;
//! shared rows are independent copies visible from every connection. Both live
//! only in the app database, and neither ever talks to Redis.

use rediscat_sdk::{ErrorCode, FavoriteCommand, IpcError};
use tauri::State;
use uuid::Uuid;

use super::connection::{run_blocking, storage_error};
use crate::state::AppState;

/// Every command the operator pinned for this connection, newest first.
#[tauri::command]
pub async fn favorite_list(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<FavoriteCommand>, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.favorite_list(id).map_err(storage_error)).await
}

/// Bookmarks in this connection's trash, newest removal first.
#[tauri::command]
pub async fn favorite_trash_list(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<FavoriteCommand>, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.favorite_trash_list(id).map_err(storage_error)).await
}

/// Active shared bookmarks, newest first.
#[tauri::command]
pub async fn shared_favorite_list(
    state: State<'_, AppState>,
) -> Result<Vec<FavoriteCommand>, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.shared_favorite_list().map_err(storage_error)).await
}

/// Shared bookmarks in the trash, newest removal first.
#[tauri::command]
pub async fn shared_favorite_trash_list(
    state: State<'_, AppState>,
) -> Result<Vec<FavoriteCommand>, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.shared_favorite_trash_list().map_err(storage_error)).await
}

/// Add an independent shared bookmark, e.g. a copy of a connection bookmark.
#[tauri::command]
pub async fn shared_favorite_add(
    state: State<'_, AppState>,
    title: String,
    command: String,
) -> Result<FavoriteCommand, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .shared_favorite_add(&title, &command)
            .map_err(storage_error)
    })
    .await
}

/// Edit a shared bookmark's title and command together.
#[tauri::command]
pub async fn shared_favorite_update(
    state: State<'_, AppState>,
    shared_id: String,
    title: String,
    command: String,
) -> Result<FavoriteCommand, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .shared_favorite_update(&shared_id, &title, &command)
            .map_err(storage_error)?
            .ok_or_else(|| IpcError::new(ErrorCode::NotFound, "shared bookmark not found"))
    })
    .await
}

/// Move a shared bookmark to the trash.
#[tauri::command]
pub async fn shared_favorite_trash(
    state: State<'_, AppState>,
    shared_id: String,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .shared_favorite_trash(&shared_id)
            .map_err(storage_error)?;
        Ok(())
    })
    .await
}

/// Bring a shared bookmark back from the trash.
#[tauri::command]
pub async fn shared_favorite_restore(
    state: State<'_, AppState>,
    shared_id: String,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .shared_favorite_restore(&shared_id)
            .map_err(storage_error)?;
        Ok(())
    })
    .await
}

/// Drop one trashed shared bookmark for good.
#[tauri::command]
pub async fn shared_favorite_purge(
    state: State<'_, AppState>,
    shared_id: String,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .shared_favorite_purge(&shared_id)
            .map_err(storage_error)?;
        Ok(())
    })
    .await
}

/// Empty the shared trash.
#[tauri::command]
pub async fn shared_favorite_trash_clear(state: State<'_, AppState>) -> Result<usize, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .shared_favorite_trash_clear()
            .map_err(storage_error)
    })
    .await
}

/// Pin a titled command under this connection.
#[tauri::command]
pub async fn favorite_add(
    state: State<'_, AppState>,
    id: Uuid,
    title: String,
    command: String,
) -> Result<FavoriteCommand, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .favorite_add(id, &title, &command)
            .map_err(storage_error)
    })
    .await
}

/// Edit a bookmark's title and command together.
#[tauri::command]
pub async fn favorite_update(
    state: State<'_, AppState>,
    id: Uuid,
    favorite_id: String,
    title: String,
    command: String,
) -> Result<FavoriteCommand, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .favorite_update(id, &favorite_id, &title, &command)
            .map_err(storage_error)?
            .ok_or_else(|| IpcError::new(ErrorCode::NotFound, "command bookmark not found"))
    })
    .await
}

/// Move a bookmark to the trash instead of dropping it outright.
#[tauri::command]
pub async fn favorite_trash(
    state: State<'_, AppState>,
    id: Uuid,
    favorite_id: String,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .favorite_trash(id, &favorite_id)
            .map_err(storage_error)?;
        Ok(())
    })
    .await
}

/// Bring a bookmark back from the trash.
#[tauri::command]
pub async fn favorite_restore(
    state: State<'_, AppState>,
    id: Uuid,
    favorite_id: String,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .favorite_restore(id, &favorite_id)
            .map_err(storage_error)?;
        Ok(())
    })
    .await
}

/// Drop one trashed bookmark for good.
#[tauri::command]
pub async fn favorite_purge(
    state: State<'_, AppState>,
    id: Uuid,
    favorite_id: String,
) -> Result<(), IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || {
        profiles
            .favorite_purge(id, &favorite_id)
            .map_err(storage_error)?;
        Ok(())
    })
    .await
}

/// Empty this connection's trash.
#[tauri::command]
pub async fn favorite_trash_clear(state: State<'_, AppState>, id: Uuid) -> Result<usize, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.favorite_trash_clear(id).map_err(storage_error)).await
}
