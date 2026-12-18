use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use redis_core::RedisSession;
use rediscat_sdk::{
    ConnectionMode, ErrorCode, IndexProgress, IpcError, KeyPage, KeyQuery, KeySearchPage,
    KeySummary, KeyType, KeysUnderResult, KeyspaceStatus, TreeFilter, TreeNodeView, TreePage,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

use super::connection::resolve_credentials;
use super::value::{ensure_db_session, guard_session};
use crate::runtime::{KeyspaceRegistry, NodeCursor};
use crate::state::AppState;

/// Emitted whenever the keyspace index changes meaningfully.
pub const PROGRESS_EVENT: &str = "keyspace://progress";

/// Emitted after a write moved a key name, so every window showing that
/// database can reconcile the list it caches with the index they all share.
pub const CHANGED_EVENT: &str = "keyspace://changed";

/// Keys per SCAN call. Small enough to keep the server responsive,
/// large enough to keep the round-trip count sane.
const SCAN_BATCH: u64 = 1_000;

/// Default keys pulled by one segmented scan when the caller does not pass a
/// per-connection batch size (Tiny RDM's default load threshold).
const DEFAULT_SCAN_BATCH: u64 = 10_000;

/// Ceiling for a single "load remaining" run, so an accidental click on a
/// ten-million-key database can never OOM the process. Reaching it halts with
/// `truncated` and nudges the user toward search / prefix filtering.
const LOAD_ALL_HARD_CAP: u64 = 2_000_000;

/// Direct children served per tree level; a wider folder shows "load more".
const TREE_LEVEL_PAGE: usize = 500;

/// Max text-matched candidates a type-filtered list may pull from the index
/// before paging the TYPE scan, bounding that path's work per request.
const MATCH_CANDIDATE_CAP: usize = 100_000;

/// Keys per pipelined `TYPE` batch while a type filter scans candidates.
/// Same cadence as SCAN: big enough to amortise round trips, small enough
/// to keep the server responsive between chunks.
const TYPE_CHUNK: usize = 1_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressEvent {
    id: Uuid,
    db: u8,
    progress: IndexProgress,
}

/// Which way a write moved one key name.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ChangeKind {
    Added,
    Removed,
    Renamed,
}

/// Payload of [`CHANGED_EVENT`], scoped to one database like the progress one.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChangedEvent {
    id: Uuid,
    db: u8,
    /// The name after the write.
    key: String,
    /// The name a rename left behind; absent for the other kinds.
    #[serde(skip_serializing_if = "Option::is_none")]
    from: Option<String>,
    kind: ChangeKind,
    /// Window that landed the write. It has already reconciled its own list,
    /// so it skips the event instead of refreshing the same database twice.
    source: String,
}

/// Tells every window that a key name moved. A window that is not listening —
/// still starting, or showing another connection — is not an error: the next
/// read of the index tells the same story.
pub(crate) fn emit_changed(
    app: &tauri::AppHandle,
    source: &str,
    id: Uuid,
    db: u8,
    key: &str,
    kind: ChangeKind,
    from: Option<&str>,
) {
    let event = ChangedEvent {
        id,
        db,
        key: key.to_string(),
        from: from.map(str::to_string),
        kind,
        source: source.to_string(),
    };
    if let Err(error) = app.emit(CHANGED_EVENT, event) {
        tracing::warn!(%id, %db, %error, "keyspace change listener unavailable");
    }
}

/// One node whose keyspace a scan walks, with the session pinned to it and the
/// cursor to continue from.
struct ScanTarget {
    /// `host:port` of a cluster master, or empty for the single database of a
    /// standalone connection.
    node: String,
    session: RedisSession,
    cursor: u64,
}

fn emit_progress(app: &tauri::AppHandle, id: Uuid, db: u8, progress: IndexProgress) {
    if let Err(error) = app.emit(
        PROGRESS_EVENT,
        ProgressEvent {
            id,
            db,
            progress: progress.clone(),
        },
    ) {
        tracing::warn!(%id, %db, %error, "keyspace progress listener unavailable");
    }
}

/// Start (or restart) a *segmented* SCAN index for one database.
///
/// The scan is driven inline against the dedicated `(id, db)` session and stops
/// as soon as it has pulled `limit` keys (default 10k) or the cursor returns to
/// zero — never a full unbounded sweep. It therefore always settles for the
/// caller instead of firing off a detached task that could keep churning a
/// million-key keyspace in the background. `keyspace_scan_more` / `keyspace_scan_all`
/// continue from the saved cursor when the user asks for more.
#[tauri::command]
pub async fn keyspace_scan(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    limit: Option<u64>,
) -> Result<IndexProgress, IpcError> {
    let nodes = scan_nodes(&state, id, db).await?;
    let (generation, _cancel) = state.keyspaces.begin(id, db, &nodes);
    let cursors: Vec<NodeCursor> = nodes
        .into_iter()
        .map(|node| NodeCursor {
            node,
            cursor: 0,
            done: false,
        })
        .collect();
    let mut targets = open_targets(&state, id, db, &cursors).await?;

    // DBSIZE is only a hint: keys may appear or expire mid-scan.
    seed_total(&state, id, db, generation, &mut targets).await;
    let initial = state.keyspaces.progress(id, db).unwrap_or_default();
    emit_progress(&app, id, db, initial.clone());

    scan_targets(
        &state,
        &app,
        targets,
        id,
        db,
        generation,
        limit.unwrap_or(DEFAULT_SCAN_BATCH),
    )
    .await;
    let progress = state
        .keyspaces
        .finish_segment(id, db, generation, false)
        .unwrap_or_default();
    emit_progress(&app, id, db, progress.clone());
    Ok(progress)
}

/// Continue a paused scan by one more batch (`limit` keys) from the saved
/// cursors, extending the same index. A no-op once every node has finished.
#[tauri::command]
pub async fn keyspace_scan_more(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    limit: Option<u64>,
) -> Result<IndexProgress, IpcError> {
    let Some((cursors, complete, generation)) = state.keyspaces.cursors(id, db) else {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            format!("no keyspace index for database {db} of connection {id}; scan first"),
        ));
    };
    if complete {
        let progress = state.keyspaces.progress(id, db).unwrap_or_default();
        return Ok(progress);
    }
    let targets = open_targets(&state, id, db, &cursors).await?;
    scan_targets(
        &state,
        &app,
        targets,
        id,
        db,
        generation,
        limit.unwrap_or(DEFAULT_SCAN_BATCH),
    )
    .await;
    let progress = state
        .keyspaces
        .finish_segment(id, db, generation, false)
        .unwrap_or_default();
    emit_progress(&app, id, db, progress.clone());
    Ok(progress)
}

/// Load the rest of a paused scan in one go, up to `LOAD_ALL_HARD_CAP` keys.
/// Reaching the cap before the cursor stops leaves `truncated = true` so the UI
/// can steer the user toward search / prefix filtering instead of freezing.
#[tauri::command]
pub async fn keyspace_scan_all(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
) -> Result<IndexProgress, IpcError> {
    let Some((cursors, complete, generation)) = state.keyspaces.cursors(id, db) else {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            format!("no keyspace index for database {db} of connection {id}; scan first"),
        ));
    };
    if complete {
        let progress = state.keyspaces.progress(id, db).unwrap_or_default();
        return Ok(progress);
    }
    let targets = open_targets(&state, id, db, &cursors).await?;
    scan_targets(&state, &app, targets, id, db, generation, LOAD_ALL_HARD_CAP).await;
    let (_cursors, complete, _) = state.keyspaces.cursors(id, db).unwrap_or_default();
    let progress = state
        .keyspaces
        .finish_segment(id, db, generation, !complete)
        .unwrap_or_default();
    emit_progress(&app, id, db, progress.clone());
    Ok(progress)
}

/// The nodes a fresh scan of `(id, db)` has to walk.
///
/// A cluster keyspace is not one iteration: `SCAN` carries no key, so a cluster
/// connection answers it from one master at random and reports only that node's
/// slots. Every master owning slots is therefore listed separately, while a
/// standalone connection is the single unnamed database its session is pinned
/// to.
async fn scan_nodes(
    state: &State<'_, AppState>,
    id: Uuid,
    db: u8,
) -> Result<Vec<String>, IpcError> {
    let (profile, _) = resolve_credentials(state, id).await?;
    if profile.mode != ConnectionMode::Cluster {
        return Ok(vec![String::new()]);
    }
    let mut session = ensure_db_session(state, id, db).await?;
    let topology = session
        .cluster_topology()
        .await
        .map_err(|error| error.to_ipc())?;
    Ok(topology
        .masters()
        .map(|node| node.address.clone())
        .collect())
}

/// Opens a session for every node the scan walks, at the cursor it resumes from.
///
/// A node that cannot be reached is skipped rather than failing the whole scan:
/// its cursor stays open in the registry, so the index settles as `Paused` and
/// the next "load more" tries it again instead of presenting a keyspace that
/// silently missing one master's keys.
async fn open_targets(
    state: &State<'_, AppState>,
    id: Uuid,
    db: u8,
    cursors: &[NodeCursor],
) -> Result<Vec<ScanTarget>, IpcError> {
    let (profile, secrets) = resolve_credentials(state, id).await?;
    let session = ensure_db_session(state, id, db).await?;
    let mut targets = Vec::with_capacity(cursors.len());
    for cursor in cursors {
        if cursor.done {
            continue;
        }
        let node = cursor.node.clone();
        // The unnamed node is the connection's own database, reached over the
        // session the registry already holds.
        let session = if node.is_empty() {
            session.clone()
        } else {
            let Ok(node_profile) = redis_core::node_profile(&profile, &node) else {
                tracing::warn!(%id, %db, %node, "cluster node address is not diallable");
                continue;
            };
            match RedisSession::connect(&node_profile, &secrets).await {
                Ok(opened) => opened,
                Err(error) => {
                    tracing::warn!(%id, %db, %node, %error, "cluster node unreachable for scan");
                    continue;
                }
            }
        };
        targets.push(ScanTarget {
            node,
            session,
            cursor: cursor.cursor,
        });
    }
    if targets.is_empty() {
        return Err(IpcError::new(
            ErrorCode::ConnectionRefused,
            format!("no node of connection {id} could be reached for scanning"),
        ));
    }
    Ok(targets)
}

/// Seeds the expected key count by summing `DBSIZE` over the nodes holding this
/// keyspace. `None` when not one node answered, so the UI shows no total rather
/// than a convincing zero.
async fn seed_total(
    state: &State<'_, AppState>,
    id: Uuid,
    db: u8,
    generation: u64,
    targets: &mut [ScanTarget],
) {
    let mut total = 0u64;
    let mut answered = false;
    for target in targets.iter_mut() {
        if let Ok(keys) = target.session.dbsize().await {
            total = total.saturating_add(keys);
            answered = true;
        }
    }
    state.keyspaces.set_total(
        id,
        db,
        generation,
        if answered { Some(total) } else { None },
    );
}

/// The context every node of one fan-out shares: where its batches land, how
/// far the sweep as a whole may go, and which generation of the keyspace the
/// answers still belong to.
struct ScanJob {
    keyspaces: Arc<KeyspaceRegistry>,
    app: AppHandle,
    collected: Arc<AtomicU64>,
    limit: u64,
    id: Uuid,
    db: u8,
    generation: u64,
}

impl ScanJob {
    /// Drives one node's cursor until it drains, the shared budget is spent, or a
    /// round trip fails. The task is stale — replaced by a newer scan or cleared —
    /// as soon as the registry stops taking its batches, and then stops quietly.
    async fn sweep(self: Arc<Self>, mut target: ScanTarget) {
        let mut cursor = target.cursor;
        loop {
            match target.session.scan(cursor, SCAN_BATCH).await {
                Ok(batch) => {
                    let count = batch.keys.len() as u64;
                    if self
                        .keyspaces
                        .push_batch(self.id, self.db, self.generation, batch.keys)
                        .is_none()
                    {
                        return;
                    }
                    cursor = batch.cursor;
                    self.keyspaces.save_cursor(
                        self.id,
                        self.db,
                        self.generation,
                        &target.node,
                        cursor,
                    );
                    let spent = self.collected.fetch_add(count, Ordering::Relaxed) + count;
                    let progress = self
                        .keyspaces
                        .progress(self.id, self.db)
                        .unwrap_or_default();
                    emit_progress(&self.app, self.id, self.db, progress);
                    if cursor == 0 || spent >= self.limit {
                        return;
                    }
                }
                Err(error) => {
                    tracing::warn!(
                        %self.id, %self.db, node = %target.node, %error,
                        "keyspace scan batch failed"
                    );
                    return;
                }
            }
        }
    }
}

/// Walks every node's cursor at once until the shared `limit` of keys is
/// collected or all of them return to zero, publishing a progress event per
/// batch so the bar stays live. Each node owns one task, so three masters are
/// swept in the time one takes rather than in three.
async fn scan_targets(
    state: &State<'_, AppState>,
    app: &AppHandle,
    targets: Vec<ScanTarget>,
    id: Uuid,
    db: u8,
    generation: u64,
    limit: u64,
) {
    let job = Arc::new(ScanJob {
        keyspaces: Arc::clone(&state.keyspaces),
        app: app.clone(),
        collected: Arc::new(AtomicU64::new(0)),
        limit,
        id,
        db,
        generation,
    });
    let mut tasks = tokio::task::JoinSet::new();
    for target in targets {
        let job = Arc::clone(&job);
        tasks.spawn(async move { job.sweep(target).await });
    }
    while tasks.join_next().await.is_some() {}
}

/// Exact key count for one database, sourced from `INFO keyspace`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSize {
    pub db: u8,
    pub keys: u64,
}

/// Report the authoritative key count of every database in one cheap
/// `INFO keyspace` round trip. This lets the database list show a count for
/// each db immediately, without scanning (or even opening) them.
#[tauri::command]
pub async fn keyspace_db_sizes(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<DbSize>, IpcError> {
    let mut session = state.sessions.any_session(id).ok_or_else(|| {
        IpcError::new(
            ErrorCode::NotFound,
            format!("no live session for connection {id}; connect first"),
        )
    })?;
    let info = session
        .info(Some("keyspace"))
        .await
        .map_err(|error| error.to_ipc())?;
    let section = info
        .sections
        .get("Keyspace")
        .or_else(|| info.sections.get("keyspace"));
    let mut sizes = Vec::new();
    if let Some(entries) = section {
        for (key, value) in entries {
            let Some(db_str) = key.strip_prefix("db") else {
                continue;
            };
            let Ok(db) = db_str.parse::<u8>() else {
                continue;
            };
            // Value looks like `keys=4845,expires=0,avg_ttl=0`.
            let keys = value
                .split(',')
                .find_map(|part| part.trim().strip_prefix("keys="))
                .and_then(|raw| raw.parse::<u64>().ok())
                .unwrap_or(0);
            sizes.push(DbSize { db, keys });
        }
    }
    Ok(sizes)
}

/// Stop the running scan for one database, keeping whatever has been indexed.
/// Seals the partial index and marks it `Cancelled` so the browser keeps the
/// keys found so far instead of showing an empty view.
#[tauri::command]
pub async fn keyspace_cancel(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
) -> Result<bool, IpcError> {
    let cancelled = state.keyspaces.request_cancel(id, db);
    if let Some((_cursors, _complete, generation)) = state.keyspaces.cursors(id, db) {
        state
            .keyspaces
            .finish(id, db, generation, KeyspaceStatus::Cancelled);
    }
    Ok(cancelled)
}

/// Current index status for one database without starting a scan.
#[tauri::command]
pub async fn keyspace_status(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
) -> Result<Option<IndexProgress>, IpcError> {
    Ok(state.keyspaces.progress(id, db))
}

/// Filtered, paged key names from one database's index snapshot, enriched
/// with type and TTL for the visible page in one pipelined round trip.
#[tauri::command]
pub async fn keyspace_list(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    query: KeyQuery,
) -> Result<KeyPage, IpcError> {
    let mut page = state
        .keyspaces
        .page(id, db, &query)
        .unwrap_or_else(|| KeyPage {
            items: Vec::new(),
            total: None,
            db,
            progress: IndexProgress::default(),
        });
    // The name-only index cannot answer `key_type`; re-page the text-matched
    // candidates through a pipelined TYPE scan before slicing the window.
    if let Some(wanted) = query.key_type {
        let (candidates, _truncated) =
            state
                .keyspaces
                .matching_keys(id, db, &query, MATCH_CANDIDATE_CAP);
        page = type_filtered_page(&state, id, db, &query, candidates, wanted).await;
        return Ok(page);
    }
    if let Some(mut session) = state.sessions.get_session(id, db) {
        let keys: Vec<String> = page.items.iter().map(|item| item.key.clone()).collect();
        if let Ok(meta) = session.fetch_meta(&keys).await {
            for item in &mut page.items {
                if let Some((key_type, ttl_ms)) = meta.get(&item.key) {
                    item.key_type = Some(*key_type);
                    item.ttl_ms = Some(*ttl_ms);
                }
            }
        }
    }
    Ok(page)
}

/// Re-page text-matched candidates against a chosen key type. Types are
/// fetched in `TYPE_CHUNK` pipelines, stopping as soon as the requested
/// window is filled — cost is bounded by how far into the sorted candidates
/// the matching keys sit, not by the whole database.
async fn type_filtered_page(
    state: &State<'_, AppState>,
    id: Uuid,
    db: u8,
    query: &KeyQuery,
    candidates: Vec<String>,
    wanted: KeyType,
) -> KeyPage {
    let need = query.offset + query.limit.max(1);
    let mut matched: Vec<KeySummary> = Vec::new();
    let mut total = 0u64;
    let mut exhausted = false;
    for chunk in candidates.chunks(TYPE_CHUNK) {
        let Some(mut session) = state.sessions.get_session(id, db) else {
            exhausted = true;
            break;
        };
        let Ok(meta) = session.fetch_meta(chunk).await else {
            exhausted = true;
            break;
        };
        for key in chunk {
            if meta.get(key).is_some_and(|(kind, _)| *kind == wanted) {
                total += 1;
                if matched.len() < need {
                    matched.push(KeySummary {
                        key: key.clone(),
                        key_type: Some(wanted),
                        ttl_ms: meta.get(key).map(|(_, ttl)| *ttl),
                        memory_bytes: None,
                    });
                }
            }
        }
        if matched.len() >= need {
            break;
        }
    }
    let progress = state.keyspaces.progress(id, db).unwrap_or_default();
    KeyPage {
        // The scan stopped at the window, so a tail that was never examined
        // leaves `total` short of the real count; `None` tells the UI to hide
        // the aggregate instead of showing a wrong number.
        items: matched
            .into_iter()
            .skip(query.offset)
            .take(query.limit.max(1))
            .collect(),
        total: if exhausted { Some(total) } else { None },
        db,
        progress,
    }
}

/// One lazy, paged level of the prefix tree for one database's indexed keyspace.
/// A level with more children than `limit` returns `hasMore`, so a folder that
/// packs millions of direct keys never serializes (or renders) them all at once.
///
/// `filter` narrows every level to the keys the filter keeps, and the page then
/// reports how many such keys the whole index holds: a filtered tree counts real
/// descendants instead of whatever pages the client happened to fetch.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn keyspace_tree(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    prefix: String,
    delimiter: String,
    offset: Option<usize>,
    limit: Option<usize>,
    filter: Option<TreeFilter>,
) -> Result<TreePage, IpcError> {
    let delimiter = if delimiter.is_empty() {
        ":".to_string()
    } else {
        delimiter
    };
    let offset = offset.unwrap_or(0);
    let limit = limit.unwrap_or(TREE_LEVEL_PAGE).max(1);
    let filter = filter.unwrap_or_default();
    let (nodes, has_more, total) = state
        .keyspaces
        .children_filtered(id, db, &prefix, &delimiter, offset, limit, &filter)
        .unwrap_or_default();
    // A leaf row carries its key's type, the same pill the flat browser shows,
    // so the tree reads like the list beside it. One pipelined TYPE round trip
    // per level: a missing session or a failed pipeline costs only the pills,
    // never the tree itself.
    let leaf_keys: Vec<String> = nodes
        .iter()
        .filter(|node| node.is_key && node.key_count == 1)
        .map(|node| node.prefix.clone())
        .collect();
    let mut key_types: HashMap<String, KeyType> = HashMap::with_capacity(leaf_keys.len());
    if !leaf_keys.is_empty()
        && let Ok(mut session) = ensure_db_session(&state, id, db).await
        && let Ok(kinds) = session.fetch_types(&leaf_keys).await
    {
        for (key, kind) in leaf_keys.into_iter().zip(kinds) {
            // `none` means the key vanished between the index and the TYPE call;
            // leaving it out keeps the row on its plain key mark.
            if kind != KeyType::None {
                key_types.insert(key, kind);
            }
        }
    }
    Ok(TreePage {
        nodes: nodes
            .into_iter()
            .map(|node| {
                let key_type = if node.is_key && node.key_count == 1 {
                    key_types.get(&node.prefix).copied()
                } else {
                    None
                };
                TreeNodeView {
                    segment: node.segment,
                    prefix: node.prefix,
                    key_count: node.key_count as u64,
                    is_key: node.is_key,
                    key_type,
                }
            })
            .collect(),
        has_more,
        offset,
        total: Some(total),
    })
}

/// Keys under one tree prefix (the subtree), backing folder-level batch
/// selection and delete. Every descendant is returned: the reader asked for the
/// whole folder, so a quiet ceiling would leave keys unhandled. `hard_cap`
/// stays for a caller that wants a smaller bound of its own; `truncated` then
/// reports that the bound was reached.
///
/// `filter` keeps the call consistent with a filtered tree: acting on a folder
/// while a filter is on must only touch the keys that tree shows.
#[tauri::command]
pub async fn keyspace_keys_under(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    prefix: String,
    hard_cap: Option<usize>,
    filter: Option<TreeFilter>,
) -> Result<KeysUnderResult, IpcError> {
    let cap = hard_cap.unwrap_or(usize::MAX).max(1);
    let filter = filter.unwrap_or_default();
    let (keys, truncated) = state
        .keyspaces
        .keys_under(id, db, &prefix, cap, &filter)
        .unwrap_or_default();
    Ok(KeysUnderResult { keys, truncated })
}

/// Server-side key search over the *whole* keyspace, not just the loaded
/// index slice: one `SCAN MATCH` cursor step, its hits enriched with
/// type / TTL and optionally narrowed to `key_type` in the same round trip.
/// The frontend keeps calling with the returned cursor until `exhausted`, so a
/// search finds keys a paused segmented scan never loaded — without ever
/// materializing the full database in memory.
///
/// `glob` switches the term from a substring to a complete Redis glob: the
/// filter row's MATCH mode hands `user:*` straight to `SCAN MATCH`, while the
/// default mode keeps wrapping the term in `*…*` so a plain word still finds
/// every key containing it.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn keyspace_search(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    pattern: String,
    key_type: Option<KeyType>,
    cursor: u64,
    batch: Option<u64>,
    exact: Option<bool>,
    glob: Option<bool>,
) -> Result<KeySearchPage, IpcError> {
    let mut session = ensure_db_session(&state, id, db).await?;
    let count = batch.unwrap_or(SCAN_BATCH).max(1);
    let glob_mode = glob.unwrap_or(false);
    // An empty glob matches nothing, but an empty term under a type-only filter
    // means "every key of that type" — the same superset the wrapped form
    // gives, so MATCH mode falls back to `*` there.
    let scan_pattern = if glob_mode {
        if pattern.is_empty() {
            "*".to_string()
        } else {
            pattern.clone()
        }
    } else {
        format!("*{pattern}*")
    };
    let result = session
        .scan_match(cursor, &scan_pattern, count)
        .await
        .map_err(|error| error.to_ipc())?;
    // Exact mode narrows the (superset) glob hits to whole-name equality,
    // case-insensitively, mirroring the index's TextMatcher. The cursor still
    // walks the whole keyspace; only the returned rows are filtered, so a
    // paused segmented scan can never hide a match behind the loaded slice.
    // A MATCH pattern already states its own extent, so the two never combine:
    // the frontend clears one when the other is switched on.
    let keys: Vec<String> = if !glob_mode && exact.unwrap_or(false) {
        let needle = pattern.to_lowercase();
        result
            .keys
            .into_iter()
            .filter(|key| key.to_lowercase() == needle)
            .collect()
    } else {
        result.keys
    };
    let mut items: Vec<KeySummary> = Vec::with_capacity(keys.len());
    match session.fetch_meta(&keys).await {
        Ok(meta) => {
            for key in &keys {
                let (kind, ttl_ms) = meta.get(key).copied().unwrap_or((KeyType::None, -1));
                if let Some(wanted) = key_type
                    && kind != wanted
                {
                    continue;
                }
                items.push(KeySummary {
                    key: key.clone(),
                    key_type: Some(kind),
                    ttl_ms: Some(ttl_ms),
                    memory_bytes: None,
                });
            }
        }
        Err(_) => {
            for key in &keys {
                items.push(KeySummary {
                    key: key.clone(),
                    key_type: None,
                    ttl_ms: None,
                    memory_bytes: None,
                });
            }
        }
    }
    Ok(KeySearchPage {
        items,
        cursor: result.cursor,
        exhausted: result.cursor == 0,
        db,
    })
}

/// Empty one database with `FLUSHDB` and drop its cached index. The browser
/// starts a fresh scan immediately after, so it settles on an empty keyspace
/// instead of briefly serving names that no longer exist.
///
/// Plain `FLUSHDB`, not `ASYNC`: the async form empties the keyspace while the
/// scan that follows is already reading it, and an index built over keys that
/// are still on their way out keeps names the server has since dropped.
#[tauri::command]
pub async fn keyspace_flush(state: State<'_, AppState>, id: Uuid, db: u8) -> Result<(), IpcError> {
    let (_profile, mut session) = guard_session(&state, id, db, true).await?;
    session
        .execute(&["FLUSHDB".to_string()])
        .await
        .map_err(|error| error.to_ipc())?;
    state.keyspaces.reset_db(id, db);
    Ok(())
}
