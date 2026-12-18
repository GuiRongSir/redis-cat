//! Live metrics: one `INFO` reading per poll, kept as a short history.
//!
//! There is no background sampler. `INFO` is cheap for a server but never free,
//! so the status page drives the cadence and a connection nobody is looking at
//! costs nothing. The reading is stored rather than returned on its own because
//! every rate on those charts is a slope between two readings, and the reading
//! before this one is the only thing that makes it drawable.

use std::time::{SystemTime, UNIX_EPOCH};

use redis_core::metric_sample;
use rediscat_sdk::{ErrorCode, IpcError, MetricSample};
use tauri::State;
use uuid::Uuid;

use crate::state::AppState;

/// Wall clock in milliseconds. `INFO` carries no timestamp of its own, so the
/// reading is dated here — the same clock the interface draws its axis from.
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// Take one reading and return the history it joined, oldest first.
#[tauri::command]
pub async fn metrics_sample(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<MetricSample>, IpcError> {
    let mut session = state.sessions.any_session(id).ok_or_else(|| {
        IpcError::new(
            ErrorCode::NotFound,
            format!("no live session for connection {id}; connect first"),
        )
    })?;
    // No section argument: some managed servers reject `INFO a b`, and every
    // field needed here lives in the full answer anyway.
    let info = session.info(None).await.map_err(|error| error.to_ipc())?;
    Ok(state.metrics.push(id, metric_sample(&info, now_ms())))
}
