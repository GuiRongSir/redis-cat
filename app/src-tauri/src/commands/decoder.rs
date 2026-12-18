//! Settings CRUD for user-defined value decoders (external programs).
//!
//! Rows live in the app crate's SQLite store, mirroring how connection groups
//! are managed. The `codec_decode_many` command resolves one of these ids back
//! into a [`CustomDecoder`] and runs its `decode_path` program.

use std::sync::Arc;

use rediscat_sdk::IpcError;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use super::connection::{run_blocking, storage_error};
use crate::state::AppState;
use crate::storage::sqlite::CustomDecoder;

#[tauri::command]
pub async fn decoder_list(state: State<'_, AppState>) -> Result<Vec<CustomDecoder>, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.list_decoders().map_err(storage_error)).await
}

/// Insert (empty `decoder.id`) or update (existing id) a decoder.
#[tauri::command]
pub async fn decoder_upsert(
    state: State<'_, AppState>,
    decoder: CustomDecoder,
) -> Result<CustomDecoder, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.upsert_decoder(&decoder).map_err(storage_error)).await
}

#[tauri::command]
pub async fn decoder_delete(state: State<'_, AppState>, id: String) -> Result<bool, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        profiles
            .delete_decoder(&id)
            .map(|_| true)
            .map_err(storage_error)
    })
    .await
}

/// Raise the native open panel and hand back only the chosen path — the `...`
/// button beside a decoder's program field, which points it at a script or
/// interpreter on disk without reading it. No filter is applied: a decoder can be
/// any executable, most of which carry no file extension. A dismissed panel
/// answers `None`.
#[tauri::command]
pub async fn file_pick_path(app: AppHandle) -> Result<Option<String>, IpcError> {
    run_blocking(move || {
        let Some(chosen) = app.dialog().file().blocking_pick_file() else {
            return Ok(None);
        };
        let path = chosen.into_path().map_err(|error| {
            IpcError::internal(format!("the chosen path is not usable: {error}"))
        })?;
        Ok(Some(super::export::displayed(&path)))
    })
    .await
}
