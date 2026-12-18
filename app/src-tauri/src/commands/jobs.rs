//! The task centre's own commands: what was run, how far it got, and the two
//! things an operator may do to a record after the fact — stop it, or drop it
//! from the list. Nothing here starts work. Each job writes its own row when it
//! begins and writes its last word over that row when it settles, so a row is
//! never a copy of a number somebody remembered.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use rediscat_sdk::{IpcError, JobCounts, JobNote, JobRecord, JobStart, JobsQuery};
use tauri::State;
use uuid::Uuid;

use super::connection::{run_blocking, storage_error};
use crate::state::AppState;
use crate::storage::sqlite::{ProfileStore, StorageError};

/// Where a job's row is kept while it runs and after it settles, newest first.
#[tauri::command]
pub async fn job_list(
    state: State<'_, AppState>,
    query: JobsQuery,
) -> Result<Vec<JobRecord>, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.jobs(&query).map_err(storage_error)).await
}

/// One job's whole row, which is what its detail page reads.
#[tauri::command]
pub async fn job_get(state: State<'_, AppState>, id: Uuid) -> Result<Option<JobRecord>, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.job(id).map_err(storage_error)).await
}

/// How many jobs are working, waiting, or ended badly.
#[tauri::command]
pub async fn job_counts(state: State<'_, AppState>) -> Result<JobCounts, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.job_counts().map_err(storage_error)).await
}

/// Ask the job to stop, whichever kind of work it is. Only one registry can
/// hold an id, so the answer is a single attempt passed along: a job that has
/// already settled answers nothing, which the window reads as already done.
#[tauri::command]
pub async fn job_cancel(state: State<'_, AppState>, id: Uuid) -> Result<bool, IpcError> {
    let asked = state.bulk.request_cancel(id)
        || state.archive.request_cancel(id)
        || state.migrate.request_cancel(id);
    Ok(asked)
}

/// Drop a settled job from the list. Its run, where it had one, stays where it
/// is: the list is the window's memory of what it started, not the audit of
/// what moved.
#[tauri::command]
pub async fn job_dismiss(state: State<'_, AppState>, id: Uuid) -> Result<bool, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.dismiss_job(id).map_err(storage_error)).await
}

/// A run the window drives itself — a folder deleted key by key, a batch
/// renamed — is listed from its first key. There is no registry to stop: the
/// run is the window's, and the row is how the task centre follows it.
#[tauri::command]
pub async fn job_open(state: State<'_, AppState>, start: JobStart) -> Result<Uuid, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        let record = start.record(Uuid::new_v4());
        profiles.start_job(&record).map_err(storage_error)?;
        Ok(record.id)
    })
    .await
}

/// Where such a run has got to. The list reads the row about once a second, so
/// the caller keeps its writes to the same cadence: a row that only moved at
/// the end would report every run at zero until it finished.
#[tauri::command]
pub async fn job_progress(
    state: State<'_, AppState>,
    id: Uuid,
    done: u64,
    affected: u64,
    total: u64,
) -> Result<(), IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        profiles
            .progress_job(id, done, affected, total)
            .map_err(storage_error)
    })
    .await
}

/// The account a run the window drove itself leaves in the list, written in its
/// last state. A run that opened a row writes over it; one that is only noted at
/// its end leaves a row of its own.
#[tauri::command]
pub async fn job_note(state: State<'_, AppState>, note: JobNote) -> Result<Uuid, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        let opened = note.id;
        let record = note.record(opened.unwrap_or_else(Uuid::new_v4));
        let written = match opened {
            Some(_) => match profiles.finish_job(&record) {
                // The row can be gone only if it was cleared out from under a
                // run still moving; the account still deserves its place.
                Err(StorageError::NotFound(_)) => profiles.start_job(&record),
                other => other,
            },
            None => profiles.start_job(&record),
        };
        written.map_err(storage_error)?;
        Ok(record.id)
    })
    .await
}

/// The stamp every job row carries. Milliseconds since the epoch, the same
/// measure the migration runs and the history use.
pub(crate) fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// Write a job's first row. A list that cannot be written is worth a line in
/// the log rather than a failed job: the work is what was asked for, the row is
/// how it is followed.
pub(crate) fn begin(profiles: &ProfileStore, record: &JobRecord) {
    if let Err(error) = profiles.start_job(record) {
        tracing::warn!(%error, job = %record.id, "job could not be listed");
    }
}

/// Write a job's last row over the one it began as.
pub(crate) fn settle(profiles: &ProfileStore, record: &JobRecord) {
    if let Err(error) = profiles.finish_job(record) {
        tracing::warn!(%error, job = %record.id, "job could not be settled");
    }
}
