//! Read and prune the persisted operation history.

use rediscat_sdk::IpcError;
use tauri::State;
use uuid::Uuid;

use super::connection::{run_blocking, storage_error};
use crate::state::AppState;
use crate::storage::sqlite::{OperationPage, OperationQuery};

/// A page of the operation log, filtered, sorted and paged in SQLite so the
/// grid only ever receives the rows it displays.
#[tauri::command]
pub async fn history_query(
    state: State<'_, AppState>,
    query: OperationQuery,
) -> Result<OperationPage, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.query_operations(&query).map_err(storage_error)).await
}

/// Delete the listed history entries. Returns how many were removed.
#[tauri::command]
pub async fn history_delete(state: State<'_, AppState>, ids: Vec<String>) -> Result<u64, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.delete_operations(&ids).map_err(storage_error)).await
}

/// Delete operations (all, or one connection's). Returns how many were removed.
#[tauri::command]
pub async fn history_clear(
    state: State<'_, AppState>,
    conn_id: Option<Uuid>,
) -> Result<u64, IpcError> {
    let profiles = state.profiles.clone();
    run_blocking(move || profiles.clear_operations(conn_id).map_err(storage_error)).await
}
