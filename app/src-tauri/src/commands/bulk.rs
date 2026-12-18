//! Bulk delete and expiry as one job.
//!
//! A selection of a million keys used to cost the window a chunk loop: a
//! payload across the bridge, a decryption of the connection's credentials and a
//! frame given back for every five thousand names. None of that work belongs to
//! the interface — so the whole action now becomes one job. The command hands
//! over the work and answers at once, the loop runs on its own task, and the
//! meter is fed by events, the same shape the archive jobs use.
//!
//! A selection that came from "select everything matching" hands over nothing
//! but its filter: the job sweeps the keyspace with `SCAN MATCH` itself, so the
//! names never cross the bridge and the slicing happens where the round trips
//! do. The window takes that route only for a selection big enough to be worth
//! a walk; a small one still arrives as names, because walking a whole keyspace
//! to reach a few hundred of them is all cost and no gain. The walk is live
//! rather than the frozen list the window had, which is what "delete everything
//! matching" means — a key written while the job runs and matching the same
//! filter is acted on too. `SCAN` makes no promise about keys that change under
//! it, so a sweep may miss a key that was rewritten mid-flight; running it again
//! settles the rest.

use std::ops::Range;
use std::sync::Arc;
use std::time::{Duration, Instant};

use redis_core::{MigrationOptions, MigrationTally, RedisSession};
use rediscat_sdk::{
    ConnectionProfile, ErrorCode, IpcError, JobKind, JobRecord, JobStatus, KeyType,
    MigrationConflict, MigrationFailure, MigrationMode,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use super::batch::{exec_int, exec_ints, one, unlink_args};
use super::jobs::now_millis;
use super::value::guard_session;
use crate::runtime::{BulkRegistry, KeyspaceRegistry, MAX_BULKS, Route};
use crate::state::AppState;
use crate::storage::sqlite::ProfileStore;

/// Emitted while a job works, throttled to [`EMIT_THROTTLE`].
pub const PROGRESS_EVENT: &str = "bulk://progress";
/// Emitted once when a job can do no more, whether it finished, stopped or failed.
pub const SETTLED_EVENT: &str = "bulk://settled";

/// Keys acted on per round trip. The window used to cut its selection into
/// slices of this size and pay a bridge call for each; the job cuts the same
/// slices on this side, where a call costs nothing.
const CHUNK: usize = 5_000;

/// Byte bound for one slice. `UNLINK` with five thousand long names is a
/// megabyte-long command that the server parses before it acts on a single key,
/// so the cut follows the same two bounds the window used when it made it.
const CHUNK_BYTES: usize = 512 * 1024;

/// Names dropped from the index per pass. A sweep that updated the index step
/// by step rebuilt a million-name table two hundred times, which cost more than
/// the delete itself; holding names back makes it twenty.
const INDEX_FLUSH: usize = 100_000;

/// Keys a sweep pulls per `SCAN MATCH` step — the cadence the browser's filtered
/// list walks with, so a sweep sees the same keys that list showed. A step is
/// one round trip, so it is kept as wide as a delete slice: a sweep over a
/// million keys then costs two hundred `SCAN`s rather than a thousand.
const SWEEP_BATCH: u64 = 5_000;

/// Wider slices for a run the operator asked to be quiet. Nothing on screen is
/// waiting on a step, so the only thing to optimise is round trips: four times
/// fewer `SCAN`s, `UNLINK`s and expiry pipelines over the same keys.
const QUIET_CHUNK: usize = 20_000;
const QUIET_SWEEP_BATCH: u64 = 20_000;

/// UI event cadence while a job runs.
const EMIT_THROTTLE: Duration = Duration::from_millis(200);

/// What a job does to every key it reaches.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum BulkAction {
    Delete,
    /// `ttlMs: 60000` sets an expiry, `null` clears it.
    Ttl {
        #[serde(rename = "ttlMs", default)]
        ttl_ms: Option<i64>,
    },
}

impl BulkAction {
    /// History kind, the same ones the per-chunk commands recorded, so the
    /// activity log reads one way whichever path a run took.
    fn history_kind(self) -> &'static str {
        match self {
            BulkAction::Delete => "keyDeleteMany",
            BulkAction::Ttl { .. } => "keySetTtlMany",
        }
    }

    /// The kind the task centre files this action under.
    fn job_kind(self) -> JobKind {
        match self {
            BulkAction::Delete => JobKind::Delete,
            BulkAction::Ttl { .. } => JobKind::Ttl,
        }
    }
}

/// Where a job's keys come from.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum BulkSelection {
    /// The names the window ticked.
    Keys { keys: Vec<String> },
    /// Everything the view matched. `expected` is what the window counted, used
    /// as the meter's total until the sweep runs past it.
    Sweep {
        #[serde(default)]
        search: String,
        #[serde(rename = "keyType", default)]
        key_type: Option<KeyType>,
        #[serde(default)]
        exact: bool,
        #[serde(default)]
        glob: bool,
        /// A folder's own prefix: `SCAN MATCH <prefix>*`, with the prefix's
        /// glob metacharacters escaped so `user[1]:` stays literal.
        #[serde(default)]
        prefix: Option<String>,
        /// Ticked names the prefix does not cover — a folder that is also a
        /// key, or a hand-ticked row. They are acted on before the walk.
        #[serde(default)]
        extra: Vec<String>,
        #[serde(default)]
        expected: u64,
    },
}

impl BulkSelection {
    /// The size the meter starts from.
    fn len(&self) -> u64 {
        match self {
            BulkSelection::Keys { keys } => keys.len() as u64,
            BulkSelection::Sweep { expected, .. } => *expected,
        }
    }

    /// What the job was aimed at in the operator's own terms: the filter a sweep
    /// walked, which the task centre keeps beside the count. A hand-ticked
    /// selection is described well enough by how many names it held.
    fn about(&self) -> String {
        match self {
            BulkSelection::Keys { .. } => String::new(),
            BulkSelection::Sweep { prefix, search, .. } => prefix
                .clone()
                .or_else(|| (!search.trim().is_empty()).then(|| search.clone()))
                .unwrap_or_default(),
        }
    }
}

/// What a caller gets back: the handle progress arrives under, and the size the
/// meter is measured against.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkStarted {
    pub job: Uuid,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProgressEvent {
    pub(crate) job: Uuid,
    pub(crate) id: Uuid,
    pub(crate) db: u8,
    pub(crate) done: u64,
    pub(crate) total: u64,
    pub(crate) affected: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SettledEvent {
    job: Uuid,
    id: Uuid,
    db: u8,
    done: u64,
    total: u64,
    affected: u64,
    failed: u64,
    failures: Vec<MigrationFailure>,
    cancelled: bool,
    error: Option<String>,
}

/// How a transfer settles once its walk has stopped. Per-key refusals are not
/// a top-level error, but a run where every key was refused is a failure and
/// one where only some were refused is partial — neither may read as success.
fn transfer_status(cancelled: bool, error: bool, moved: u64, failed: u64) -> JobStatus {
    if cancelled {
        JobStatus::Cancelled
    } else if error || (failed > 0 && moved == 0) {
        JobStatus::Failed
    } else if failed > 0 {
        JobStatus::Partial
    } else {
        JobStatus::Succeeded
    }
}

/// Where a transfer reports: the record's total, the tally it last reported, and
/// the throttle that keeps one event per [`EMIT_THROTTLE`].
///
/// The last tally is kept because a transfer only hands its tally back when it
/// finishes: a run that broke halfway still has to say how far it got.
struct Meter<'a> {
    app: &'a AppHandle,
    job: Uuid,
    id: Uuid,
    db: u8,
    total: u64,
    seen: MigrationTally,
    last_emit: Instant,
}

impl<'a> Meter<'a> {
    fn new(app: &'a AppHandle, job: Uuid, id: Uuid, db: u8, total: u64) -> Self {
        Self {
            app,
            job,
            id,
            db,
            total,
            seen: MigrationTally::default(),
            last_emit: Instant::now(),
        }
    }

    /// Take one tally, painting it at most once per [`EMIT_THROTTLE`].
    fn paint(&mut self, tally: &MigrationTally) {
        self.seen = tally.clone();
        if self.last_emit.elapsed() < EMIT_THROTTLE {
            return;
        }
        self.last_emit = Instant::now();
        emit_progress(
            self.app,
            ProgressEvent {
                job: self.job,
                id: self.id,
                db: self.db,
                done: tally.scanned,
                total: self.total.max(tally.scanned),
                affected: tally.moved,
            },
        );
    }

    /// What the transfer got through, whether or not it finished.
    fn tally(&self) -> MigrationTally {
        self.seen.clone()
    }
}

/// Where a job's loop stopped, and what it had done by then.
#[derive(Default)]
struct Tally {
    /// Keys the loop got through, cancelled or not.
    done: u64,
    /// Keys the server actually changed: a delete of a key that was already
    /// gone answers nothing, and a `PERSIST` on a key without a TTL changes
    /// nothing either.
    affected: u64,
    cancelled: bool,
}

/// One job's work.
struct Work {
    job: Uuid,
    connection: Uuid,
    db: u8,
    action: BulkAction,
    selection: BulkSelection,
    session: RedisSession,
    /// The operator asked for the tally only: no progress events, wider steps.
    quiet: bool,
}

/// What a sweep walks: the view's filter, or a folder's prefix.
struct Sweep {
    search: String,
    key_type: Option<KeyType>,
    exact: bool,
    glob: bool,
    /// A folder's prefix, taken literally, when the selection was made by
    /// ticking that folder rather than by filtering a view.
    prefix: Option<String>,
}

/// The job as the loop sees it: where to report, and which handle stops it.
struct Scope<'a> {
    app: &'a AppHandle,
    registry: &'a BulkRegistry,
    job: Uuid,
    connection: Uuid,
    db: u8,
    quiet: bool,
}

impl Scope<'_> {
    fn stopped(&self) -> bool {
        self.registry.is_stopped(self.job)
    }

    /// Names per slice: four times wider when nothing on screen is following it.
    fn slice_limit(&self) -> usize {
        if self.quiet { QUIET_CHUNK } else { CHUNK }
    }

    /// Keys per `SCAN` step, on the same reasoning as [`Self::slice_limit`].
    fn sweep_step(&self) -> u64 {
        if self.quiet {
            QUIET_SWEEP_BATCH
        } else {
            SWEEP_BATCH
        }
    }

    /// Hand one slice to the server. The index is left to [`Purge`]: it is
    /// rebuilt once per hundred thousand names rather than once per slice.
    async fn act(
        &self,
        session: &mut RedisSession,
        action: BulkAction,
        keys: &[String],
    ) -> Result<u64, IpcError> {
        match action {
            BulkAction::Delete => unlink_or_del(session, keys).await,
            BulkAction::Ttl { ttl_ms } => expire(session, keys, ttl_ms).await,
        }
    }

    fn progress(&self, tally: &Tally, total: u64) {
        // A quiet run never paints: the only report it owes is the tally at the
        // end, and every event here would be work nobody asked for.
        if self.quiet {
            return;
        }
        emit_progress(
            self.app,
            ProgressEvent {
                job: self.job,
                id: self.connection,
                db: self.db,
                done: tally.done,
                // A sweep can meet more keys than the window counted; the meter
                // grows to hold them rather than claiming a run past its end.
                total: total.max(tally.done),
                affected: tally.affected,
            },
        );
    }
}

/// Start a bulk delete or expiry. Answers as soon as the job is registered; the
/// work itself is reported through [`PROGRESS_EVENT`] and [`SETTLED_EVENT`].
#[tauri::command]
pub async fn bulk_start(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    action: BulkAction,
    selection: BulkSelection,
    quiet: Option<bool>,
) -> Result<BulkStarted, IpcError> {
    let total = selection.len();
    let field: fn(&rediscat_sdk::EditionLimits) -> u64 = match action {
        BulkAction::Delete => |limits| limits.batch_delete,
        BulkAction::Ttl { .. } => |limits| limits.batch_ttl,
    };
    crate::license::ensure_count(&state.license, field, total as usize)?;
    crate::license::ensure_concurrency(
        &state.license,
        |limits| limits.max_bulk_jobs,
        state.bulk.count(),
    )?;
    let (profile, session) = guard_session(&state, id, db, true).await?;
    let job = state.bulk.begin(id).map_err(too_many_jobs)?;
    // The row is written before the first key moves, so the task centre lists
    // the work while it is still going rather than only once it is over.
    let mut row = JobRecord::starting(job, action.job_kind(), id, db, total, now_millis())
        .about(selection.about());
    super::jobs::begin(state.profiles.as_ref(), &row);
    let registry = Arc::clone(&state.bulk);
    let keyspaces = Arc::clone(&state.keyspaces);
    let profiles = Arc::clone(&state.profiles);
    let work = Work {
        job,
        connection: id,
        db,
        action,
        selection,
        session,
        quiet: quiet.unwrap_or(false),
    };
    tauri::async_runtime::spawn(async move {
        // The tally comes back even from a failed walk: what did land before the
        // failure is on the server already, and the record has to say so.
        let (tally, outcome) = drive(&app, &registry, &keyspaces, work).await;
        registry.finish(job);
        record(&profiles, &profile, db, action, &tally, outcome.is_some());
        let error = outcome.map(|error| error.message);
        row.done = tally.done;
        row.total = total.max(tally.done);
        row.affected = tally.affected;
        row.status = if tally.cancelled {
            JobStatus::Cancelled
        } else if error.is_some() {
            JobStatus::Failed
        } else {
            JobStatus::Succeeded
        };
        row.updated_at = now_millis();
        row.finished_at = Some(row.updated_at);
        row.error = error.clone();
        super::jobs::settle(&profiles, &row);
        emit_settled(
            &app,
            SettledEvent {
                job,
                id,
                db,
                done: tally.done,
                total: total.max(tally.done),
                affected: tally.affected,
                failed: 0,
                failures: Vec::new(),
                cancelled: tally.cancelled,
                error,
            },
        );
    });
    Ok(BulkStarted { job, total })
}

/// Ask a running job to stop between two slices.
#[tauri::command]
pub async fn bulk_cancel(state: State<'_, AppState>, job: Uuid) -> Result<bool, IpcError> {
    crate::license::ensure_capability(
        &state.license,
        rediscat_sdk::EditionCapability::BatchManagement,
    )?;
    Ok(state.bulk.request_cancel(job))
}

/// Carry a ticked selection into another database, on this connection or on
/// another one.
///
/// Only a copy crosses instances. A move would have to take each key off the
/// source once the destination accepted it, so a run stopped halfway would
/// leave the two sides disagreeing about where those keys live; a copy that
/// stops is only a copy that got through fewer names, and nothing is lost.
///
/// Which way the bytes go is the walk's own question: two databases of one
/// standalone server let the server duplicate each value itself (`COPY`), and
/// two servers have to carry the payload across this process (`DUMP` /
/// `RESTORE`). Both paths are the migration engine's, so a copy behaves the
/// same whether a walk found the keys or someone ticked them. A cross-server
/// copy can also ask for a rebuild, which crosses a version gap the payload
/// path cannot.
///
/// Both ends are opened before the job is registered, so a connection that
/// cannot be reached fails the start rather than half-running. Progress and the
/// final tally arrive as the same events a bulk delete uses, so one meter
/// serves both.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn keys_copy_across(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    target: Uuid,
    target_db: u8,
    keys: Vec<String>,
    replace: bool,
    mode: Option<MigrationMode>,
) -> Result<BulkStarted, IpcError> {
    crate::license::ensure_count(&state.license, |limits| limits.batch_copy_move, keys.len())?;
    crate::license::ensure_concurrency(
        &state.license,
        |limits| limits.max_bulk_jobs,
        state.bulk.count(),
    )?;
    if keys.is_empty() {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "the selection holds no names to carry",
        ));
    }
    if id == target && db == target_db {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "a copy to another connection needs two different databases; this one would read and write the same",
        ));
    }
    let mut source = super::migrate::open_end(&state, id, db, false).await?;
    let mut destination = super::migrate::open_end(&state, target, target_db, true).await?;
    let options = MigrationOptions {
        conflict: if replace {
            MigrationConflict::Replace
        } else {
            MigrationConflict::Skip
        },
        mode: mode.unwrap_or_default(),
        // Every name was asked for by name, and a carried value is the source's
        // own bytes: nothing a check would add to the reply per key. The rate is
        // left open — the two ends set the pace.
        verify: false,
        keys_per_second: 0,
        ..MigrationOptions::default()
    };
    // One server can duplicate a value inside itself; two servers have to carry
    // it. Asked before anything moves, so the record's path is decided once.
    let route = Route {
        source: id,
        source_db: db,
        target,
        target_db,
    };
    let same_server =
        super::migrate::can_copy(&mut source, &mut destination, route, &options).await;
    let job = state.bulk.begin(id).map_err(too_many_jobs)?;
    let total = keys.len() as u64;
    let mut row = JobRecord::starting(job, JobKind::Copy, id, db, total, now_millis())
        .towards(target, target_db);
    super::jobs::begin(state.profiles.as_ref(), &row);
    let registry = Arc::clone(&state.bulk);
    let profiles = Arc::clone(&state.profiles);
    tauri::async_runtime::spawn(async move {
        let mut meter = Meter::new(&app, job, id, db, total);
        let stopped = || registry.is_stopped(job);
        let outcome = if same_server {
            source
                .copy_keys_to_db(
                    &mut destination,
                    target_db,
                    &keys,
                    &options,
                    stopped,
                    |tally| meter.paint(tally),
                )
                .await
        } else {
            source
                .copy_keys_into(&mut destination, &keys, &options, stopped, |tally| {
                    meter.paint(tally)
                })
                .await
        };
        registry.finish(job);
        let (tally, error) = match outcome {
            Ok(tally) => (tally, None),
            Err(error) => (meter.tally(), Some(error.to_ipc())),
        };
        let error = error.map(|error| error.message);
        row.done = tally.scanned;
        row.total = total.max(tally.scanned);
        row.affected = tally.moved;
        row.failed = tally.failed;
        row.bytes = tally.bytes;
        row.conflicts = tally.conflicts.clone();
        row.failures = tally.failures.clone();
        row.failures_truncated = tally.failures_truncated;
        row.status = transfer_status(tally.cancelled, error.is_some(), tally.moved, tally.failed);
        row.updated_at = now_millis();
        row.finished_at = Some(row.updated_at);
        row.error = error.clone();
        super::jobs::settle(&profiles, &row);
        emit_settled(
            &app,
            SettledEvent {
                job,
                id,
                db,
                done: tally.scanned,
                total: total.max(tally.scanned),
                affected: tally.moved,
                failed: tally.failed,
                failures: tally.failures.clone(),
                cancelled: tally.cancelled,
                error,
            },
        );
    });
    Ok(BulkStarted { job, total })
}

/// Move a ticked selection into another database of the same server.
///
/// A move stays inside one connection: the destination is another database of
/// the same instance, and nothing about it could cross a socket the way a copy
/// can. The value never leaves the server either — `COPY … DB` duplicates it in
/// place, and only then is the original dropped — so the record's byte column
/// stays empty.
///
/// The originals go a slice at a time, right after their copies are in, which is
/// what gives a stop an honest answer: the keys already carried over have left
/// the source, the rest are still there. A run that breaks leaves the same
/// state, never a key that is on neither side.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn keys_move_to_db(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    target_db: u8,
    keys: Vec<String>,
    replace: bool,
) -> Result<BulkStarted, IpcError> {
    crate::license::ensure_count(&state.license, |limits| limits.batch_copy_move, keys.len())?;
    crate::license::ensure_concurrency(
        &state.license,
        |limits| limits.max_bulk_jobs,
        state.bulk.count(),
    )?;
    if keys.is_empty() {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "the selection holds no names to move",
        ));
    }
    if db == target_db {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "a move needs two different databases; this one would read and write the same",
        ));
    }
    // Both ends are writable: the destination takes the copy, the source loses
    // the original.
    let (profile, mut source) = guard_session(&state, id, db, true).await?;
    let mut target = super::migrate::open_end(&state, id, target_db, true).await?;
    let options = MigrationOptions {
        conflict: if replace {
            MigrationConflict::Replace
        } else {
            MigrationConflict::Skip
        },
        // Every name was asked for by name and the value never crosses this
        // process: there is nothing a check would add to the reply per key.
        verify: false,
        keys_per_second: 0,
        ..MigrationOptions::default()
    };
    let route = Route {
        source: id,
        source_db: db,
        target: id,
        target_db,
    };
    // The server has to duplicate a key inside itself: `COPY … DB` arrived in
    // 6.2, and a cluster keeps one keyspace and refuses it.
    if !super::migrate::can_copy(&mut source, &mut target, route, &options).await {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "this server cannot duplicate a key into another database; a move here needs `COPY … DB`, which a standalone server has from 6.2 on",
        ));
    }
    let job = state.bulk.begin(id).map_err(too_many_jobs)?;
    let total = keys.len() as u64;
    let mut row =
        JobRecord::starting(job, JobKind::Move, id, db, total, now_millis()).towards(id, target_db);
    super::jobs::begin(state.profiles.as_ref(), &row);
    let registry = Arc::clone(&state.bulk);
    let keyspaces = Arc::clone(&state.keyspaces);
    let profiles = Arc::clone(&state.profiles);
    tauri::async_runtime::spawn(async move {
        let mut meter = Meter::new(&app, job, id, db, total);
        // The source's index loses each name as soon as the name is gone — a
        // hundred thousand at a time rather than once per slice.
        let mut purge = Purge {
            keyspaces: keyspaces.as_ref(),
            connection: id,
            db,
            pending: Vec::new(),
        };
        let stopped = || registry.is_stopped(job);
        let outcome = source
            .move_keys_to_db(
                &mut target,
                target_db,
                &keys,
                &options,
                stopped,
                |names| purge.add(names),
                |tally| meter.paint(tally),
            )
            .await;
        purge.flush();
        registry.finish(job);
        let (tally, error) = match outcome {
            Ok(tally) => (tally, None),
            Err(error) => (meter.tally(), Some(error.to_ipc())),
        };
        let error = error.map(|error| error.message);
        row.done = tally.scanned;
        row.total = total.max(tally.scanned);
        row.affected = tally.moved;
        row.failed = tally.failed;
        row.bytes = tally.bytes;
        row.conflicts = tally.conflicts.clone();
        row.failures = tally.failures.clone();
        row.failures_truncated = tally.failures_truncated;
        row.status = transfer_status(tally.cancelled, error.is_some(), tally.moved, tally.failed);
        row.updated_at = now_millis();
        row.finished_at = Some(row.updated_at);
        row.error = error.clone();
        super::jobs::settle(&profiles, &row);
        // The activity log names this the way the per-chunk command did, so the
        // history reads one way whichever path a move took.
        let detail = format!("{} keys -> db{target_db}", tally.moved);
        let status = if error.is_some() { "error" } else { "ok" };
        let _ = profiles.record_operation(
            profile.id,
            &profile.name,
            db,
            "keyMoveMany",
            None,
            Some(&detail),
            status,
        );
        emit_settled(
            &app,
            SettledEvent {
                job,
                id,
                db,
                done: tally.scanned,
                total: total.max(tally.scanned),
                affected: tally.moved,
                failed: tally.failed,
                failures: tally.failures.clone(),
                cancelled: tally.cancelled,
                error,
            },
        );
    });
    Ok(BulkStarted { job, total })
}

/// Run the job to its end, a stop or a failure. The tally is returned either
/// way, so a run that broke halfway still reports the keys it got through.
async fn drive(
    app: &AppHandle,
    registry: &BulkRegistry,
    keyspaces: &KeyspaceRegistry,
    work: Work,
) -> (Tally, Option<IpcError>) {
    let Work {
        job,
        connection,
        db,
        action,
        selection,
        mut session,
        quiet,
    } = work;
    let scope = Scope {
        app,
        registry,
        job,
        connection,
        db,
        quiet,
    };
    let total = selection.len();
    let mut tally = Tally::default();
    let mut purge = Purge {
        keyspaces,
        connection,
        db,
        pending: Vec::new(),
    };
    let outcome = match selection {
        BulkSelection::Keys { keys } => {
            run_keys(
                &scope,
                &mut session,
                action,
                &keys,
                total,
                &mut tally,
                &mut purge,
            )
            .await
        }
        BulkSelection::Sweep {
            search,
            key_type,
            exact,
            glob,
            prefix,
            extra,
            ..
        } => {
            let sweep = Sweep {
                search,
                key_type,
                exact,
                glob,
                prefix,
            };
            // The names the prefix does not cover go first: they are at most a
            // folder that is also a key, and the walk below cannot reach them.
            let walked = run_keys(
                &scope,
                &mut session,
                action,
                &extra,
                total,
                &mut tally,
                &mut purge,
            )
            .await;
            match walked {
                Ok(()) if !scope.stopped() => {
                    run_sweep(
                        &scope,
                        &mut session,
                        action,
                        &sweep,
                        total,
                        &mut tally,
                        &mut purge,
                    )
                    .await
                }
                other => other,
            }
        }
    };
    // Whatever the run got through is already gone on the server, so the index
    // is reconciled even when it failed or was stopped.
    purge.flush();
    (tally, outcome.err())
}

/// Act on the names the window ticked, one `UNLINK` (or one `PEXPIRE` /
/// `PERSIST` pipeline) per slice.
async fn run_keys(
    scope: &Scope<'_>,
    session: &mut RedisSession,
    action: BulkAction,
    keys: &[String],
    total: u64,
    tally: &mut Tally,
    purge: &mut Purge<'_>,
) -> Result<(), IpcError> {
    let mut last_emit = Instant::now();
    for range in slices(keys, scope.slice_limit()) {
        if scope.stopped() {
            tally.cancelled = true;
            break;
        }
        let chunk = &keys[range];
        tally.affected += scope.act(session, action, chunk).await?;
        tally.done += chunk.len() as u64;
        if matches!(action, BulkAction::Delete) {
            purge.add(chunk);
        }
        if last_emit.elapsed() >= EMIT_THROTTLE {
            last_emit = Instant::now();
            scope.progress(tally, total);
        }
    }
    Ok(())
}

/// Cut a name list into the slices a job sends, on count and on bytes alike.
/// The ranges are indices, so nothing is copied on the way in.
fn slices(keys: &[String], limit: usize) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut bytes = 0usize;
    for (index, key) in keys.iter().enumerate() {
        if index > start && (index - start >= limit || bytes + key.len() > CHUNK_BYTES) {
            out.push(start..index);
            start = index;
            bytes = 0;
        }
        bytes += key.len();
    }
    if start < keys.len() {
        out.push(start..keys.len());
    }
    out
}

/// Walk the whole keyspace with `SCAN MATCH` and act on every key the view's
/// filter would have shown. Nothing is materialised: at most one `SCAN` step of
/// names is held at a time, which is what lets a sweep run over a keyspace far
/// larger than the window could ever list. The walk goes through the database's
/// own session, so it reaches exactly as far as the browser's search does.
async fn run_sweep(
    scope: &Scope<'_>,
    session: &mut RedisSession,
    action: BulkAction,
    sweep: &Sweep,
    total: u64,
    tally: &mut Tally,
    purge: &mut Purge<'_>,
) -> Result<(), IpcError> {
    let (pattern, needle) = match &sweep.prefix {
        // A folder's own prefix is literal text: `user[1]:` must not read as a
        // character class, so its syntax characters are escaped first.
        Some(prefix) => (format!("{}*", escape_glob(prefix)), None),
        None => (
            sweep_pattern(&sweep.search, sweep.glob),
            // Exact mode narrows the (superset) glob hits to whole-name
            // equality, case-insensitively, the same way search does.
            (!sweep.glob && sweep.exact).then(|| sweep.search.to_lowercase()),
        ),
    };
    let mut last_emit = Instant::now();
    let mut cursor = 0u64;
    loop {
        if scope.stopped() {
            tally.cancelled = true;
            break;
        }
        let page = session
            .scan_match(cursor, &pattern, scope.sweep_step())
            .await
            .map_err(|error| error.to_ipc())?;
        cursor = page.cursor;
        let mut keys = page.keys;
        if let Some(needle) = &needle {
            keys.retain(|key| key.to_lowercase() == *needle);
        }
        let keys = match sweep.key_type {
            Some(wanted) => of_type(session, keys, wanted).await,
            None => keys,
        };
        // A step can hold more names than one command should carry, so the
        // page is cut again on count and bytes before anything is sent.
        for range in slices(&keys, scope.slice_limit()) {
            if scope.stopped() {
                tally.cancelled = true;
                break;
            }
            let chunk = &keys[range];
            tally.affected += scope.act(session, action, chunk).await?;
            tally.done += chunk.len() as u64;
            if matches!(action, BulkAction::Delete) {
                purge.add(chunk);
            }
        }
        if tally.cancelled {
            break;
        }
        if last_emit.elapsed() >= EMIT_THROTTLE {
            last_emit = Instant::now();
            scope.progress(tally, total);
        }
        // SCAN answers zero when the walk wrapped around, even if the last step
        // brought nothing back.
        if cursor == 0 {
            break;
        }
    }
    Ok(())
}

/// Escape what `SCAN MATCH` reads as syntax, so a prefix matches the literal
/// text it names rather than a pattern of its own.
fn escape_glob(literal: &str) -> String {
    let mut out = String::with_capacity(literal.len());
    for ch in literal.chars() {
        if matches!(ch, '*' | '?' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// The pattern a sweep hands to `SCAN MATCH`, by the same rule the browser's
/// search uses: MATCH mode passes the term through as a glob, a plain term
/// becomes a substring search.
fn sweep_pattern(search: &str, glob: bool) -> String {
    if !glob {
        return format!("*{search}*");
    }
    if search.is_empty() {
        "*".to_string()
    } else {
        search.to_string()
    }
}

/// Keep only the keys that answer `wanted`. A failed `TYPE` pass drops the step
/// rather than acting without the filter: deleting keys of an unasked-for type
/// is the one mistake this must never make.
async fn of_type(session: &mut RedisSession, keys: Vec<String>, wanted: KeyType) -> Vec<String> {
    if keys.is_empty() {
        return keys;
    }
    match session.fetch_types(&keys).await {
        Ok(kinds) => keys
            .into_iter()
            .zip(kinds)
            .filter(|(_, kind)| *kind == wanted)
            .map(|(key, _)| key)
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// Names deleted but not yet dropped from the index.
///
/// [`KeyspaceRegistry::remove_keys`] walks the whole table to keep it sorted, so
/// a delete that flushed per slice rebuilt a million-name index two hundred
/// times — more work than the delete itself. Names are held back until there
/// are [`INDEX_FLUSH`] of them and then dropped in one pass.
struct Purge<'a> {
    keyspaces: &'a KeyspaceRegistry,
    connection: Uuid,
    db: u8,
    pending: Vec<String>,
}

impl Purge<'_> {
    fn add(&mut self, keys: &[String]) {
        self.pending.extend(keys.iter().cloned());
        if self.pending.len() >= INDEX_FLUSH {
            self.flush();
        }
    }

    /// Drop what has been held back. Called at the end of every job, so a run
    /// that stops or fails still leaves the index agreeing with the server.
    fn flush(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        self.keyspaces
            .remove_keys(self.connection, self.db, &self.pending);
        self.pending.clear();
    }
}

/// `UNLINK key…`, falling back to `DEL` on a server older than 4.0. `UNLINK`
/// hands the freeing of the value to the server's background thread, which is
/// what keeps a bulk delete from stopping the server it runs against.
async fn unlink_or_del(session: &mut RedisSession, keys: &[String]) -> Result<u64, IpcError> {
    match exec_int(session, &unlink_args(keys)).await {
        Ok(count) => Ok(count.max(0) as u64),
        Err(_) => {
            let mut args = one("DEL", &keys[0]);
            args.extend(keys.iter().skip(1).cloned());
            Ok(exec_int(session, &args).await?.max(0) as u64)
        }
    }
}

/// One pipelined `PEXPIRE` / `PERSIST` per key in the slice; counts the keys
/// whose expiry actually changed.
async fn expire(
    session: &mut RedisSession,
    keys: &[String],
    ttl_ms: Option<i64>,
) -> Result<u64, IpcError> {
    let commands: Vec<Vec<String>> = keys
        .iter()
        .map(|key| match ttl_ms {
            Some(ms) if ms > 0 => vec!["PEXPIRE".to_string(), key.clone(), ms.to_string()],
            _ => one("PERSIST", key),
        })
        .collect();
    let replies = exec_ints(session, &commands).await?;
    Ok(replies.iter().filter(|reply| **reply == 1).count() as u64)
}

/// One history row per job, written once it settles, so a run that was stopped
/// reports what it actually got through.
fn record(
    profiles: &ProfileStore,
    profile: &ConnectionProfile,
    db: u8,
    action: BulkAction,
    tally: &Tally,
    failed: bool,
) {
    let detail = format!("{} keys", tally.done);
    let status = if failed { "error" } else { "ok" };
    let _ = profiles.record_operation(
        profile.id,
        &profile.name,
        db,
        action.history_kind(),
        None,
        Some(&detail),
        status,
    );
}

fn emit_progress(app: &AppHandle, event: ProgressEvent) {
    // The row is what the task centre and the corner window read, so it moves
    // with the run rather than waiting for the closing line.
    let state = app.state::<AppState>();
    if let Err(error) =
        state
            .profiles
            .progress_job(event.job, event.done, event.affected, event.total)
    {
        tracing::warn!(%error, job = %event.job, "job progress could not be listed");
    }
    if let Err(error) = app.emit(PROGRESS_EVENT, event) {
        tracing::warn!(%error, "bulk progress listener unavailable");
    }
}

fn emit_settled(app: &AppHandle, event: SettledEvent) {
    if let Err(error) = app.emit(SETTLED_EVENT, event) {
        tracing::warn!(%error, "bulk settled listener unavailable");
    }
}

fn too_many_jobs(running: usize) -> IpcError {
    IpcError::new(
        ErrorCode::LimitExceeded,
        format!("too many bulk jobs are already running ({running} of {MAX_BULKS})"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_term_sweeps_as_a_substring_and_a_glob_passes_through() {
        assert_eq!(sweep_pattern("user:", false), "*user:*");
        assert_eq!(sweep_pattern("user:*", true), "user:*");
        // An empty MATCH pattern would show nothing; a type-only filter means
        // every key of that type, so the empty glob becomes `*`.
        assert_eq!(sweep_pattern("", true), "*");
        assert_eq!(sweep_pattern("", false), "**");
    }

    #[test]
    fn a_selection_counts_its_names_and_a_sweep_counts_what_the_window_saw() {
        let keys = BulkSelection::Keys {
            keys: vec!["a".to_string(), "b".to_string()],
        };
        assert_eq!(keys.len(), 2);
        let sweep = BulkSelection::Sweep {
            search: String::new(),
            key_type: None,
            exact: false,
            glob: false,
            prefix: Some("user:".to_string()),
            extra: Vec::new(),
            expected: 40_000,
        };
        assert_eq!(sweep.len(), 40_000);
    }

    #[test]
    fn slices_respect_both_the_count_and_the_byte_bound() {
        let keys: Vec<String> = (0..12_000).map(|n| format!("k{n}")).collect();
        let cut = slices(&keys, CHUNK);
        assert_eq!(cut, vec![0..5_000, 5_000..10_000, 10_000..12_000]);
        // A quiet run cuts four times wider, so it pays a quarter of the round
        // trips over the same names.
        let cut = slices(&keys, QUIET_CHUNK);
        assert_eq!(cut, vec![0..12_000]);

        // Long names hit the byte bound first: half a megabyte holds a
        // thousand names of half a kilobyte.
        let long: Vec<String> = (0..3_000).map(|_| "x".repeat(512)).collect();
        let cut = slices(&long, CHUNK);
        assert_eq!(cut, vec![0..1_024, 1_024..2_048, 2_048..3_000]);
    }

    #[test]
    fn a_folder_prefix_is_escaped_before_it_becomes_a_match_pattern() {
        assert_eq!(escape_glob("user:"), "user:");
        // Everything MATCH would read as syntax gets a backslash, so a folder
        // named `a[1]*?` still matches only itself.
        assert_eq!(escape_glob("a[1]*?"), "a\\[1\\]\\*\\?");
        assert_eq!(escape_glob("back\\slash:"), "back\\\\slash:");
    }

    #[test]
    fn a_ttl_action_without_a_value_clears_the_expiry() {
        // The interface sends `ttlMs: null` for "persist", which must not be read
        // as "expire in zero milliseconds".
        let action: BulkAction =
            serde_json::from_str(r#"{"kind":"ttl","ttlMs":null}"#).expect("a cleared expiry");
        match action {
            BulkAction::Ttl { ttl_ms } => assert_eq!(ttl_ms, None),
            BulkAction::Delete => panic!("read as a delete"),
        }
        let set: BulkAction =
            serde_json::from_str(r#"{"kind":"ttl","ttlMs":60000}"#).expect("an expiry");
        match set {
            BulkAction::Ttl { ttl_ms } => assert_eq!(ttl_ms, Some(60_000)),
            BulkAction::Delete => panic!("read as a delete"),
        }
    }

    #[test]
    fn a_transfer_with_refused_keys_never_settles_as_plain_success() {
        assert_eq!(transfer_status(false, false, 10, 0), JobStatus::Succeeded);
        assert_eq!(transfer_status(false, false, 10, 2), JobStatus::Partial);
        // Every key refused is a failure, not a partial success.
        assert_eq!(transfer_status(false, false, 0, 10), JobStatus::Failed);
        assert_eq!(transfer_status(false, true, 10, 0), JobStatus::Failed);
        assert_eq!(transfer_status(true, false, 10, 2), JobStatus::Cancelled);
    }
}
