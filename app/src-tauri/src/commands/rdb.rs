//! Reading a dump file without a server.
//!
//! Everything below works on a file the person picked: nothing connects, nothing
//! writes to the dump, and the only state kept between commands is the opened
//! index, so a value can be asked for again without re-reading the file. Closing
//! the panel's dump drops that index and with it the bytes it held.

use std::path::Path;
use std::sync::MutexGuard;
use std::time::{SystemTime, UNIX_EPOCH};

use redis_rdb::{ExportFormat, RdbError, RdbIndex, RdbProgress};
use rediscat_sdk::{
    ErrorCode, IpcError, RdbKeyPage, RdbKeyQuery, RdbReport, RdbTreePage, RdbTreeQuery, RdbValue,
};
use serde::{Deserialize, Serialize};
use tauri::Manager;
use tauri::{AppHandle, Emitter, State};

use super::connection::run_blocking;
use super::export::{choose, choose_existing, displayed};
use crate::state::AppState;

/// Emitted while a dump is being read, so a large file shows movement.
pub const OPEN_PROGRESS_EVENT: &str = "rdb://progress";

/// What one progress event carries. Bytes first, because the file read is the
/// part that takes longest and the key count is still zero while it runs.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenProgress {
    bytes: u64,
    total: u64,
    keys: u64,
}

impl From<RdbProgress> for OpenProgress {
    fn from(progress: RdbProgress) -> Self {
        Self {
            bytes: progress.bytes,
            total: progress.total,
            keys: progress.keys,
        }
    }
}

/// Pick a dump and read it. `None` means the open panel was dismissed, which is
/// not an error: the interface simply stays as it was.
#[tauri::command]
pub async fn rdb_open(app: AppHandle, filter_label: String) -> Result<Option<RdbReport>, IpcError> {
    let handle = app.clone();
    run_blocking(move || {
        let Some(path) = choose_existing(&handle, &filter_label, &["rdb"])? else {
            return Ok(None);
        };
        let index = RdbIndex::open_with_progress(&path, now_ms(), |progress| {
            if let Err(error) = handle.emit(OPEN_PROGRESS_EVENT, OpenProgress::from(progress)) {
                tracing::warn!(%error, "rdb progress listener unavailable");
            }
        })
        .map_err(to_ipc)?;
        let report = index.report().clone();

        let state = handle.state::<AppState>();
        *slot(&state) = Some(index);
        Ok(Some(report))
    })
    .await
}

/// One filtered page of the indexed keys.
#[tauri::command]
pub async fn rdb_keys(app: AppHandle, query: RdbKeyQuery) -> Result<RdbKeyPage, IpcError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        with_index(&state, |index| Ok(index.key_page(&query)))
    })
    .await
}

/// One level of the key tree, paged the same way: a level never arrives whole.
#[tauri::command]
pub async fn rdb_tree(app: AppHandle, query: RdbTreeQuery) -> Result<RdbTreePage, IpcError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        with_index(&state, |index| Ok(index.key_tree(&query)))
    })
    .await
}

/// One key's value, windowed the way the live inspector pages a value.
#[tauri::command]
pub async fn rdb_value(
    app: AppHandle,
    offset: u64,
    start: u64,
    limit: u64,
) -> Result<RdbValue, IpcError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        with_index(&state, |index| index.value(offset, start, limit))
    })
    .await
}

/// What the panel names an export before the save dialog opens it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdbExportRequest {
    /// `json`, `ndjson` or `csv`.
    pub format: String,
    /// Label of the file-type filter, in the interface's own language.
    pub filter_label: String,
}

/// Write every key in the open dump where the save panel points. `None` means
/// the panel was dismissed.
#[tauri::command]
pub async fn rdb_export(
    app: AppHandle,
    _state: State<'_, AppState>,
    request: RdbExportRequest,
) -> Result<Option<String>, IpcError> {
    let format = ExportFormat::from_name(&request.format).ok_or_else(|| {
        IpcError::new(
            ErrorCode::Unsupported,
            format!("there is no {} export of a dump", request.format),
        )
    })?;

    let handle = app.clone();
    run_blocking(move || {
        let state = handle.state::<AppState>();
        // The name is read and the guard let go before the panel opens: a modal
        // dialog can stay up for as long as the person leaves it there, and the
        // index has no business being locked for that.
        let default_name = {
            let guard = slot(&state);
            let index = guard.as_ref().ok_or_else(no_dump)?;
            export_name(index.path(), format)
        };
        let Some(path) = choose(
            &handle,
            &default_name,
            &request.filter_label,
            format.extension(),
        )?
        else {
            return Ok(None);
        };
        with_index(&state, |index| index.export(format, &path))?;
        Ok(Some(displayed(&path)))
    })
    .await
}

/// Close the open dump and release the bytes it held. Closing when nothing is
/// open is not an error: the panel may ask twice after a reload.
#[tauri::command]
pub async fn rdb_close(app: AppHandle) -> Result<(), IpcError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        *slot(&state) = None;
        Ok(())
    })
    .await
}

fn slot(state: &AppState) -> MutexGuard<'_, Option<RdbIndex>> {
    state
        .rdb
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn with_index<T>(
    state: &AppState,
    answer: impl FnOnce(&RdbIndex) -> Result<T, RdbError>,
) -> Result<T, IpcError> {
    let guard = slot(state);
    let index = guard.as_ref().ok_or_else(no_dump)?;
    answer(index).map_err(to_ipc)
}

fn no_dump() -> IpcError {
    IpcError::new(
        ErrorCode::NotFound,
        "no dump is open; open one before asking for its keys",
    )
}

fn export_name(path: &Path, format: ExportFormat) -> String {
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("dump");
    format!("{stem}.keys.{}", format.extension())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// A file that cannot be read is a problem with the file, not with the
/// connection: nothing here is retryable, so the message is the whole story.
pub(crate) fn to_ipc(error: RdbError) -> IpcError {
    let code = match &error {
        RdbError::Io { source, .. } if source.kind() == std::io::ErrorKind::NotFound => {
            ErrorCode::NotFound
        }
        RdbError::Io { .. } => ErrorCode::Internal,
        RdbError::NotRdb { .. }
        | RdbError::Version { .. }
        | RdbError::TooLarge { .. }
        | RdbError::Malformed { .. }
        | RdbError::Unsupported { .. }
        | RdbError::UnknownKey { .. }
        | RdbError::Eof { .. } => ErrorCode::Unsupported,
    };
    IpcError::new(code, error.to_string())
}
