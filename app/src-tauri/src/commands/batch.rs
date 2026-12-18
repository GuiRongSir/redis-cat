//! Batch key operations: delete, TTL, copy and move across databases.
//!
//! Each command processes the submitted key slice and reports how many keys
//! were affected, so the UI can drive progress and cancellation by chunking
//! the selection itself. Writes are gated by the same read-only guard as the
//! single-key editor.
//!
//! A chunk is one round trip: the per-key commands are pipelined, and a delete
//! is a single `UNLINK`, so a big selection costs the window one call per chunk
//! rather than one per key. `UNLINK` also hands the freeing of a large value to
//! the server's background thread, which is what keeps a bulk delete from
//! blocking the server it runs against.

use std::collections::HashMap;

use redis_core::RedisSession;
use rediscat_sdk::{CommandValue, IpcError};
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

use super::value::{guard_session, record_op};
use crate::state::AppState;

/// Run a command and read its integer reply (COPY/DEL/PEXPIRE all reply with
/// counts or 0/1 flags; anything else counts as a no-op).
pub(crate) async fn exec_int(session: &mut RedisSession, args: &[String]) -> Result<i64, IpcError> {
    let result = session.execute(args).await.map_err(|e| e.to_ipc())?;
    let count = match result.value {
        CommandValue::Integer { value } => value,
        _ => 0,
    };
    Ok(count)
}

pub(crate) fn one(name: &str, key: &str) -> Vec<String> {
    vec![name.to_string(), key.to_string()]
}

/// Run a batch of per-key commands as one pipelined round trip, reading each
/// reply as an integer (see [`RedisSession::pipeline_ints`]).
pub(crate) async fn exec_ints(
    session: &mut RedisSession,
    commands: &[Vec<String>],
) -> Result<Vec<i64>, IpcError> {
    session
        .pipeline_ints(commands)
        .await
        .map_err(|e| e.to_ipc())
}

/// The same round trip, with a command's error counted as a skip. A rename is
/// the one action whose keys can vanish mid-run: `RENAMENX` then answers an
/// error, and one lost race must not fail the rest of the chunk.
async fn exec_ints_lenient(
    session: &mut RedisSession,
    commands: &[Vec<String>],
) -> Result<Vec<i64>, IpcError> {
    session
        .pipeline_ints_lenient(commands)
        .await
        .map_err(|e| e.to_ipc())
}

/// `UNLINK key…` — the delete a bulk action sends. Redis 4.0 and later unlink
/// the name at once and free the value on a background thread, so a chunk of
/// large keys no longer stops the server for the duration of the free.
pub(crate) fn unlink_args(keys: &[String]) -> Vec<String> {
    let mut args = Vec::with_capacity(keys.len() + 1);
    args.push("UNLINK".to_string());
    args.extend(keys.iter().cloned());
    args
}

/// Delete every submitted key in a single `UNLINK` and drop them from the
/// index. A server older than 4.0 has no `UNLINK`; the chunk is then sent as
/// `DEL`, which is the same answer for a keyspace small enough to run it.
#[tauri::command]
pub async fn key_delete_many(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    keys: Vec<String>,
) -> Result<u64, IpcError> {
    crate::license::ensure_count(&state.license, |limits| limits.batch_delete, keys.len())?;
    if keys.is_empty() {
        return Ok(0);
    }
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    let deleted = match exec_int(&mut session, &unlink_args(&keys)).await {
        Ok(count) => count,
        Err(_) => {
            let mut args = one("DEL", &keys[0]);
            args.extend(keys.iter().skip(1).cloned());
            exec_int(&mut session, &args).await?
        }
    };
    // One lock for the whole slice: a bulk delete must not queue its index
    // update behind a thousand separate acquisitions.
    state.keyspaces.remove_keys(id, db, &keys);
    record_op(
        &state,
        &profile,
        db,
        "keyDeleteMany",
        None,
        Some(&format!("{} keys", keys.len())),
    );
    Ok(deleted.max(0) as u64)
}

/// Apply (`Some(ms)`) or clear (`None`) a TTL across many keys; returns the
/// number of keys whose expiry actually changed.
#[tauri::command]
pub async fn key_set_ttl_many(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    keys: Vec<String>,
    ttl_ms: Option<i64>,
) -> Result<u64, IpcError> {
    crate::license::ensure_count(&state.license, |limits| limits.batch_ttl, keys.len())?;
    if keys.is_empty() {
        return Ok(0);
    }
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    let commands: Vec<Vec<String>> = keys
        .iter()
        .map(|key| match ttl_ms {
            Some(ms) if ms > 0 => vec!["PEXPIRE".to_string(), key.clone(), ms.to_string()],
            _ => one("PERSIST", key),
        })
        .collect();
    let affected = exec_ints(&mut session, &commands)
        .await?
        .iter()
        .filter(|reply| **reply == 1)
        .count() as u64;
    record_op(
        &state,
        &profile,
        db,
        "keySetTtlMany",
        None,
        Some(&format!("{} keys", keys.len())),
    );
    Ok(affected)
}

/// One `from -> to` rename prepared by the UI's rename rule. `from` must be an
/// existing key; `to` is refused when it already names a different key.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyRenamePair {
    pub from: String,
    pub to: String,
}

/// Outcome of a batch rename: how many keys moved, plus the targets that were
/// skipped because the name was already taken (or the source had vanished).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameManyResult {
    pub renamed: u64,
    pub conflicts: Vec<String>,
}

/// Rename each pair with `RENAMENX` so an existing key is never clobbered. The
/// index is updated per success; conflicts are returned so the UI can report
/// them instead of failing the whole batch.
#[tauri::command]
pub async fn key_rename_many(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    pairs: Vec<KeyRenamePair>,
) -> Result<RenameManyResult, IpcError> {
    crate::license::ensure_count(&state.license, |limits| limits.batch_rename, pairs.len())?;
    if pairs.is_empty() {
        return Ok(RenameManyResult {
            renamed: 0,
            conflicts: Vec::new(),
        });
    }
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    let workable: Vec<&KeyRenamePair> = pairs.iter().filter(|pair| pair.from != pair.to).collect();
    let commands: Vec<Vec<String>> = workable
        .iter()
        .map(|pair| vec!["RENAMENX".to_string(), pair.from.clone(), pair.to.clone()])
        .collect();
    let replies = exec_ints_lenient(&mut session, &commands).await?;
    let mut renamed = 0u64;
    let mut conflicts = Vec::new();
    let mut old_names: Vec<String> = Vec::new();
    let mut new_names: Vec<String> = Vec::new();
    for (pair, reply) in workable.into_iter().zip(replies) {
        // RENAMENX replies 1 on success, 0 when the target exists or the source
        // is gone; both are surfaced as a skipped target.
        if reply == 1 {
            old_names.push(pair.from.clone());
            new_names.push(pair.to.clone());
            renamed += 1;
        } else {
            conflicts.push(pair.to.clone());
        }
    }
    // Both sides of the rename land in one sweep of the index each, rather
    // than one lock per moved name.
    state.keyspaces.remove_keys(id, db, &old_names);
    state.keyspaces.add_keys(id, db, &new_names);
    record_op(
        &state,
        &profile,
        db,
        "keyRenameMany",
        None,
        Some(&format!("{renamed} renamed")),
    );
    Ok(RenameManyResult { renamed, conflicts })
}

/// Pipelined `TYPE` histogram over a selection, so the batch panel can show what
/// it is about to act on (a read-only summary, safe on read-only connections).
/// `TYPE` is chunked at 1,000 per round trip; vanished keys fall into `none`.
#[tauri::command]
pub async fn keys_type_counts(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    keys: Vec<String>,
) -> Result<HashMap<String, u64>, IpcError> {
    crate::license::ensure_capability(
        &state.license,
        rediscat_sdk::EditionCapability::BatchManagement,
    )?;
    let mut counts: HashMap<String, u64> = HashMap::new();
    if keys.is_empty() {
        return Ok(counts);
    }
    let (_profile, mut session) = guard_session(&state, id, db, false).await?;
    for chunk in keys.chunks(1_000) {
        let types = session.fetch_types(chunk).await.map_err(|e| e.to_ipc())?;
        for kind in types {
            *counts.entry(kind.as_str().to_string()).or_insert(0) += 1;
        }
    }
    Ok(counts)
}
