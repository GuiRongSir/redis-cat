//! Live keyspace statistics: what an RDB report draws, read from a running
//! server one cursor window at a time.
//!
//! Nothing here is a background job. A window is one `SCAN` step plus the
//! measurement pipelines for the keys it returned, so every request has a
//! bounded cost on the server and the page decides whether there is a next one.

use redis_core::{CoreError, RedisSession};
use rediscat_sdk::{
    AnalysisKeyView, AnalysisTypeBucket, AnalysisWindow, IpcError, KeyType, RdbExpiry,
};
use tauri::State;
use uuid::Uuid;

use super::value::guard_session;
use crate::state::AppState;

/// Keys per `SCAN` step: the cadence the browser walks a keyspace with, so a
/// window never sits on the server long enough to be felt.
const SCAN_BATCH: u64 = 1_000;

/// Ceiling for a caller that asks for a wider window.
const MAX_BATCH: u64 = 5_000;

/// How many keys one window reports as the heaviest it saw. The page keeps a
/// running top list across windows, so a reply only carries its own share.
const WINDOW_TOP: usize = 20;

const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 86_400_000;

/// File `PTTL` into one of the report's buckets. A key whose expiry has already
/// passed is never returned by `SCAN`, so `past` stays empty online.
fn bucket_expiry(buckets: &mut RdbExpiry, ttl_ms: i64) {
    if ttl_ms < 0 {
        buckets.none += 1;
    } else if ttl_ms <= HOUR_MS {
        buckets.within_hour += 1;
    } else if ttl_ms <= DAY_MS {
        buckets.within_day += 1;
    } else {
        buckets.later += 1;
    }
}

/// Read one window of `db`. Types, remainder to live and value bytes are all
/// asked for in batch: one pipeline each, no per-key round trips.
async fn scan_window(
    session: &mut RedisSession,
    db: u8,
    cursor: u64,
    count: u64,
) -> Result<AnalysisWindow, CoreError> {
    let batch = session.scan(cursor, count).await?;
    let keys = batch.keys;
    let exhausted = batch.cursor == 0;
    let mut window = AnalysisWindow {
        db,
        cursor: batch.cursor,
        exhausted,
        scanned: 0,
        skipped: 0,
        measured: true,
        bytes: 0,
        types: Vec::new(),
        expiry: RdbExpiry::default(),
        largest: Vec::new(),
    };
    if keys.is_empty() {
        return Ok(window);
    }

    let meta = session.fetch_meta(&keys).await?;
    // A server that will not answer `MEMORY USAGE` still answers everything
    // else: the counts and the expiry walk stay honest, the byte columns say so.
    let usage = session.fetch_usage(&keys).await;
    window.measured = usage.is_ok();
    let usage = usage.unwrap_or_default();

    let mut heights: Vec<AnalysisKeyView> = Vec::new();
    for (index, key) in keys.iter().enumerate() {
        let Some((key_type, ttl_ms)) = meta.get(key) else {
            window.skipped += 1;
            continue;
        };
        if *key_type == KeyType::None {
            window.skipped += 1;
            continue;
        }
        window.scanned += 1;
        bucket_expiry(&mut window.expiry, *ttl_ms);

        let bytes = usage.get(index).copied().flatten().unwrap_or(0);
        window.bytes += bytes;
        match window
            .types
            .iter_mut()
            .find(|entry| entry.key_type == *key_type)
        {
            Some(entry) => {
                entry.keys += 1;
                entry.bytes += bytes;
            }
            None => window.types.push(AnalysisTypeBucket {
                key_type: *key_type,
                keys: 1,
                bytes,
            }),
        }
        heights.push(AnalysisKeyView {
            db: u32::from(db),
            key: key.clone(),
            key_type: *key_type,
            bytes,
            ttl_ms: *ttl_ms,
        });
    }

    heights.sort_by_key(|item| std::cmp::Reverse(item.bytes));
    heights.truncate(WINDOW_TOP);
    window.largest = heights;
    Ok(window)
}

/// One cursor window of a live analysis over `db`.
#[tauri::command]
pub async fn analysis_scan(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    cursor: u64,
    count: Option<u64>,
) -> Result<AnalysisWindow, IpcError> {
    let (_profile, mut session) = guard_session(&state, id, db, false).await?;
    let batch = count.unwrap_or(SCAN_BATCH).clamp(1, MAX_BATCH);
    scan_window(&mut session, db, cursor, batch)
        .await
        .map_err(|error| error.to_ipc())
}
