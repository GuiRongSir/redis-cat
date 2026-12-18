use std::sync::Arc;

use rediscat_sdk::IpcError;
use serde::Deserialize;
use tauri::State;
use uuid::Uuid;

use super::connection::{run_blocking, storage_error};
use crate::state::AppState;
use crate::storage::sqlite::ConnectionGroup;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateGroupInput {
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<String>,
}

#[tauri::command]
pub async fn group_list(state: State<'_, AppState>) -> Result<Vec<ConnectionGroup>, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.list_groups().map_err(storage_error)).await
}

#[tauri::command]
pub async fn group_create(
    state: State<'_, AppState>,
    input: CreateGroupInput,
) -> Result<ConnectionGroup, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        profiles
            .create_group(&input.name, input.parent_id)
            .map_err(storage_error)
    })
    .await
}

#[tauri::command]
pub async fn group_rename(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<bool, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        profiles
            .rename_group(&id, &name)
            .map(|_| true)
            .map_err(storage_error)
    })
    .await
}

#[tauri::command]
pub async fn group_move(
    state: State<'_, AppState>,
    id: String,
    parent_id: Option<String>,
) -> Result<bool, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        profiles
            .move_group(&id, parent_id)
            .map(|_| true)
            .map_err(storage_error)
    })
    .await
}

#[tauri::command]
pub async fn group_delete(state: State<'_, AppState>, id: String) -> Result<bool, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        profiles
            .delete_group(&id)
            .map(|_| true)
            .map_err(storage_error)
    })
    .await
}

/// Move a connection into a group (`groupId = null` ungroups it). Kept here so
/// the whole group surface lives behind one module.
#[tauri::command]
pub async fn connection_set_group(
    state: State<'_, AppState>,
    id: Uuid,
    group_id: Option<String>,
) -> Result<bool, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        profiles
            .set_connection_group(id, group_id)
            .map(|_| true)
            .map_err(storage_error)
    })
    .await
}
