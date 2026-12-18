//! Move a selection of keys between a database and a file.
//!
//! Both directions outlive the command that starts them: a thousand `DUMP` round
//! trips and a thousand `RESTORE`s are far past any deadline one command may
//! hold, so each becomes a job in `runtime::archive`, runs on its own task and
//! reports itself through events. The file is settled before any work begins — a
//! dismissed save panel costs nothing read, a rejected archive nothing restored —
//! and a cancelled job leaves a valid, shorter file rather than a truncated one.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use redis_codec::{
    ArchiveMeta, KeyExportFormat, KeyExportWriter, KeyRecord, SkippedRecord, command_key,
    parse_import, sets_expiry,
};
use redis_core::{KeyDump, RedisSession};
use redis_rdb::value_from_dump;
use rediscat_sdk::{ErrorCode, IpcError, JobKind, JobRecord, JobStatus, KeyType};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use super::connection::run_blocking;
use super::export::{choose, choose_existing, displayed, settled_path};
use super::jobs::now_millis;
use super::value::guard_session;
use crate::runtime::{ArchiveKind, JobRegistry, KeyspaceRegistry, MAX_JOBS, Staged};
use crate::state::AppState;
use crate::storage::sqlite::ProfileStore;

/// Emitted while a job works, throttled to [`EMIT_THROTTLE`].
pub const PROGRESS_EVENT: &str = "archive://progress";
/// Emitted once when a job can do no more, whether it finished, stopped or failed.
pub const SETTLED_EVENT: &str = "archive://settled";

/// Keys read with `DUMP` per round trip. A dump is the whole value, so a chunk of
/// a hundred large collections is a hundred large values held in memory at once;
/// fifty keeps the worst case survivable without costing many round trips.
const DUMP_CHUNK: usize = 50;

/// Keys restored per round trip. A restore is bounded by the file it was read
/// from, so this can be more generous than the read side.
pub(crate) const RESTORE_CHUNK: usize = 200;

/// UI event cadence while a job runs.
const EMIT_THROTTLE: Duration = Duration::from_millis(200);

/// Name an import gives a key whose name is taken, when the policy is to keep both.
pub const IMPORT_SUFFIX: &str = ":imported";

/// File types the open panel offers for an import. A dump names both its
/// shapes, since its payloads are RESP with binary bulk strings.
const IMPORT_EXTENSIONS: [&str; 7] = ["json", "jsonl", "ndjson", "csv", "dump", "resp", "redis"];

/// What to do about a name the destination database already holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportPolicy {
    /// Leave the stored key alone; the file's version is reported as refused.
    Skip,
    /// Overwrite it.
    Replace,
    /// Restore under [`IMPORT_SUFFIX`], keeping both.
    Rename,
}

/// How an import writes what it read, which is also what a dialog can offer
/// choices about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportStrategy {
    /// One record per key, restored as the payload it carries.
    Restore,
    /// The file's own commands, replayed in order.
    Replay,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub id: Uuid,
    pub db: u8,
    pub keys: Vec<String>,
    /// `"json" | "ndjson" | "csv" | "dump" | "resp" | "command"`.
    pub format: String,
    /// Name the save panel opens with, extension included.
    pub default_name: String,
    /// Label of the file-type filter, in the interface's own language.
    pub filter_label: String,
    /// Where the dialog settled the file, when it asked first. `None` keeps the
    /// older order: the native save panel is raised once the run is committed.
    pub path: Option<String>,
    /// RFC 3339 stamp of the moment the export was asked for, from the interface
    /// that knows which clock the person is reading.
    pub created_at: String,
}

/// A job that started: the handle progress arrives under, and where it is going.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedJob {
    pub job: Uuid,
    pub total: u64,
    pub path: String,
}

/// What an import read out of a file, before anything is written to the server.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPlan {
    pub job: Uuid,
    pub path: String,
    pub format: &'static str,
    /// How the run will write it — and therefore which choices apply.
    pub strategy: ImportStrategy,
    pub total: u64,
    /// Names the destination database already holds. `None` when the file
    /// replays its own commands: there is no clash for a policy to settle.
    pub existing: Option<u64>,
    /// The instance the archive says it was exported from, when it says at all.
    /// A restore into another instance is ordinary; naming both ends is what
    /// makes a refusal read as a version gap rather than a mystery.
    pub source: Option<ArchiveSource>,
    /// Lines the reader had to step over, with the reason for each. The plan is
    /// made of what could be read; this says what could not, and why.
    pub skipped: Vec<SkippedRecord>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSource {
    pub host: String,
    pub port: u16,
    pub db: u16,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProgressEvent {
    pub(crate) job: Uuid,
    pub(crate) done: u64,
    pub(crate) total: u64,
    pub(crate) affected: u64,
    pub(crate) current: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SettledEvent {
    job: Uuid,
    /// `"export" | "import"`.
    kind: &'static str,
    done: u64,
    total: u64,
    affected: u64,
    /// Export: keys that vanished mid-flight. Import: names the server refused.
    conflicts: Vec<String>,
    /// Import: the same refusals with the server's own reason for each.
    refusals: Vec<Refusal>,
    /// Import: the run stopped at its first fault because the dialog did not ask
    /// it to carry on past one. A cancel is something else: the person asked.
    stopped: bool,
    cancelled: bool,
    path: Option<String>,
    error: Option<String>,
}

/// One key a restore would not take, and what the server said about it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Refusal {
    pub(crate) key: String,
    pub(crate) reason: String,
}

/// Where a job's loop stopped, and what it had done by then.
#[derive(Default)]
pub(crate) struct Tally {
    pub(crate) done: u64,
    pub(crate) affected: u64,
    pub(crate) conflicts: Vec<String>,
    pub(crate) refusals: Vec<Refusal>,
    pub(crate) cancelled: bool,
    /// The loop stopped at a fault rather than reaching the end of the file.
    pub(crate) stopped: bool,
}

/// One export's work: where to read, what to read, where to write it.
struct ExportWork {
    job: Uuid,
    session: RedisSession,
    path: PathBuf,
    format: KeyExportFormat,
    meta: ArchiveMeta,
    keys: Vec<String>,
}

/// One import's work: the session to write through, and how to write.
struct ImportWork {
    job: Uuid,
    connection: Uuid,
    db: u8,
    session: RedisSession,
    /// What the dialog chose about names already taken and about expiry. A
    /// replay ignores both: its commands say what happens to a key.
    policy: ImportPolicy,
    /// `"keep"` restores each key's own TTL, `"never"` strips it, `"custom"`
    /// applies `ttl_ms` to every key.
    ttl_mode: String,
    ttl_ms: Option<i64>,
    /// How many keys the staged work names. Records name one each; a command
    /// file takes several per key, so its total is the smaller number.
    total: u64,
    /// Whether one refused key is news or a thing to walk past. Off, the run
    /// stops at the end of the chunk that hit it.
    continue_on_error: bool,
}

pub(crate) fn emit_progress(app: &AppHandle, event: ProgressEvent) {
    // The record moves with the run: the task centre lists it, and a run that
    // only wrote its tally at the end would read as untouched all the way.
    let state = app.state::<AppState>();
    if let Err(error) =
        state
            .profiles
            .progress_job(event.job, event.done, event.affected, event.total)
    {
        tracing::warn!(%error, job = %event.job, "job progress could not be listed");
    }
    if let Err(error) = app.emit(PROGRESS_EVENT, event) {
        tracing::warn!(%error, "archive progress listener unavailable");
    }
}

pub(crate) fn emit_settled(
    app: &AppHandle,
    job: Uuid,
    kind: ArchiveKind,
    total: u64,
    path: Option<String>,
    tally: Tally,
    error: Option<String>,
) {
    let event = SettledEvent {
        job,
        kind: match kind {
            ArchiveKind::Export => "export",
            // A dump written back reads as the import it is: same row in the
            // same strip, with the same stop button.
            ArchiveKind::Import | ArchiveKind::Restore => "import",
        },
        done: tally.done,
        total,
        affected: tally.affected,
        conflicts: tally.conflicts,
        refusals: tally.refusals,
        stopped: tally.stopped,
        cancelled: tally.cancelled,
        path,
        error,
    };
    if let Err(emitted) = app.emit(SETTLED_EVENT, event) {
        tracing::warn!(%emitted, "archive result listener unavailable");
    }
}

fn invalid(message: impl Into<String>) -> IpcError {
    IpcError::new(ErrorCode::InvalidConfig, message)
}

/// Write a job's last row: what it got through, whether it was stopped, and why
/// it ended when it ended badly. The task centre reads this, not the event that
/// painted the run. A dump written back settles by the same rule, so it reads
/// its last word from here rather than keeping a copy of it.
pub(crate) fn settle_row(
    profiles: &ProfileStore,
    mut row: JobRecord,
    tally: &Tally,
    error: Option<String>,
) {
    row.done = tally.done;
    row.affected = tally.affected;
    row.failed = tally.refusals.len() as u64;
    row.conflicts = tally.conflicts.clone();
    row.status = if tally.stopped {
        // It is not cancelled: nobody asked it to stop. It is a run that met a
        // fault and, by the dialog's choice, did not carry on past it.
        JobStatus::Failed
    } else if tally.cancelled {
        JobStatus::Cancelled
    } else if error.is_some() {
        JobStatus::Failed
    } else {
        JobStatus::Succeeded
    };
    row.updated_at = now_millis();
    row.finished_at = Some(row.updated_at);
    row.error = error.or_else(|| {
        tally.stopped.then(|| {
            "stopped at the first refused key the import was asked not to skip".to_string()
        })
    });
    super::jobs::settle(profiles, &row);
}

fn too_many_jobs() -> IpcError {
    IpcError::new(
        ErrorCode::LimitExceeded,
        format!("too many exports and imports are already running ({MAX_JOBS})"),
    )
}

fn archive_error(error: redis_codec::CodecError) -> IpcError {
    IpcError::new(ErrorCode::InvalidConfig, error.to_string())
}

fn io_error(context: &str, error: std::io::Error) -> IpcError {
    IpcError::internal(format!("{context}: {error}"))
}

/// Write a selection of keys out to the file the save panel named.
///
/// Reading is not writing: a connection in read-only mode may still export, so
/// the session is taken without the write guard.
#[tauri::command]
pub async fn key_export_start(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ExportRequest,
) -> Result<Option<StartedJob>, IpcError> {
    crate::license::ensure_count(
        &state.license,
        |limits| limits.archive_export,
        request.keys.len(),
    )?;
    crate::license::ensure_concurrency(
        &state.license,
        |limits| limits.max_archive_jobs,
        state.archive.running_count(),
    )?;
    let format = KeyExportFormat::from_wire(&request.format)
        .ok_or_else(|| invalid(format!("unknown export format: {}", request.format)))?;
    if request.keys.is_empty() {
        return Err(invalid("nothing was selected to export"));
    }
    let (profile, session) = guard_session(&state, request.id, request.db, false).await?;

    // The destination is usually settled by the dialog before it closes, so no
    // panel is raised here. An empty answer keeps the old behaviour: the native
    // save panel asks once the run is already committed.
    let target = match request
        .path
        .as_deref()
        .map(str::trim)
        .filter(|raw| !raw.is_empty())
    {
        Some(raw) => Some(settled_path(raw, format.extension())?),
        None => {
            // The panel belongs to the interface's event loop and blocks until
            // answered, so it runs on a worker thread.
            let app = app.clone();
            let name = request.default_name.clone();
            let label = request.filter_label.clone();
            run_blocking(move || choose(&app, &name, &label, format.extension())).await?
        }
    };
    let Some(path) = target else {
        return Ok(None);
    };

    let started = state
        .archive
        .begin_export(request.id, request.db)
        .map_err(|_| too_many_jobs())?;
    let total = request.keys.len() as u64;
    let meta = ArchiveMeta {
        created_at: request.created_at,
        host: profile.host,
        port: profile.port,
        db: u16::from(request.db),
    };
    let shown = displayed(&path);
    let row = JobRecord::starting(
        started,
        JobKind::Export,
        request.id,
        request.db,
        total,
        now_millis(),
    )
    .about(shown.clone());
    super::jobs::begin(state.profiles.as_ref(), &row);
    spawn_export(
        app,
        Arc::clone(&state.archive),
        Arc::clone(&state.profiles),
        row,
        ExportWork {
            job: started,
            session,
            path,
            format,
            meta,
            keys: request.keys,
        },
    );
    Ok(Some(StartedJob {
        job: started,
        total,
        path: shown,
    }))
}

fn spawn_export(
    app: AppHandle,
    registry: Arc<JobRegistry>,
    profiles: Arc<ProfileStore>,
    row: JobRecord,
    work: ExportWork,
) {
    let job = work.job;
    let total = work.keys.len() as u64;
    let shown = row.detail.clone().unwrap_or_default();
    tauri::async_runtime::spawn(async move {
        let outcome = write_export(&app, &registry, work).await;
        registry.finish(job);
        let (tally, error) = match outcome {
            Ok(tally) => (tally, None),
            Err(error) => (Tally::default(), Some(error.message)),
        };
        settle_row(&profiles, row, &tally, error.clone());
        emit_settled(
            &app,
            job,
            ArchiveKind::Export,
            total,
            Some(shown),
            tally,
            error,
        );
    });
}

/// Stream the export to disk, one `DUMP` chunk at a time.
async fn write_export(
    app: &AppHandle,
    registry: &JobRegistry,
    work: ExportWork,
) -> Result<Tally, IpcError> {
    let ExportWork {
        job,
        mut session,
        path,
        format,
        meta,
        keys,
    } = work;
    // The command formats need the value's elements, which are not in the
    // opaque payload. Decode them from the snapshot before it is moved into the
    // record; anything undecodable is named as left out, not written as blank.
    let needs_bundle = matches!(format, KeyExportFormat::Resp | KeyExportFormat::Command);
    let mut file = tokio::fs::File::create(path)
        .await
        .map_err(|error| io_error("could not open the export file", error))?;
    let mut writer = KeyExportWriter::new(format, meta);
    let prologue = writer.prologue().map_err(archive_error)?;
    file.write_all(&prologue)
        .await
        .map_err(|error| io_error("could not write the archive", error))?;

    let total = keys.len() as u64;
    let mut tally = Tally::default();
    let mut last_emit = Instant::now();
    for chunk in keys.chunks(DUMP_CHUNK) {
        if registry.is_stopped(job) {
            tally.cancelled = true;
            break;
        }
        let dumps = session
            .dump_keys(chunk)
            .await
            .map_err(|error| error.to_ipc())?;
        let kept: HashSet<String> = dumps.iter().map(|dump| dump.key.clone()).collect();
        for dump in dumps {
            let bundle = if needs_bundle {
                value_from_dump(&dump.key, &dump.payload).ok()
            } else {
                None
            };
            let record = record_of(dump);
            let bytes = writer
                .append(&record, bundle.as_ref())
                .map_err(archive_error)?;
            if bytes.is_empty() {
                tally.conflicts.push(record.key);
                continue;
            }
            file.write_all(&bytes)
                .await
                .map_err(|error| io_error("could not write the archive", error))?;
            tally.affected += 1;
        }
        // A key that answered with an error is gone, not corrupted; naming it is
        // how an export says what it left out instead of quietly counting less.
        tally.conflicts.extend(
            chunk
                .iter()
                .filter(|name| !kept.contains(name.as_str()))
                .cloned(),
        );

        tally.done += chunk.len() as u64;
        if last_emit.elapsed() >= EMIT_THROTTLE {
            last_emit = Instant::now();
            emit_progress(
                app,
                ProgressEvent {
                    job,
                    done: tally.done,
                    total,
                    affected: tally.affected,
                    current: chunk.last().cloned().unwrap_or_default(),
                },
            );
        }
    }

    file.write_all(&writer.epilogue())
        .await
        .map_err(|error| io_error("could not close the archive", error))?;
    file.flush()
        .await
        .map_err(|error| io_error("could not flush the archive", error))?;
    Ok(tally)
}

/// Read a file and report what importing it would do, without writing a thing.
///
/// The records are staged in the registry under the returned job id, so the run
/// that follows restores exactly what was checked here.
#[tauri::command]
pub async fn key_import_plan(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    filter_label: String,
) -> Result<Option<ImportPlan>, IpcError> {
    // An import writes, so the read-only guard applies before a panel is raised.
    let (_profile, mut session) = guard_session(&state, id, db, true).await?;

    let panel = {
        let app = app.clone();
        run_blocking(move || choose_existing(&app, &filter_label, &IMPORT_EXTENSIONS)).await?
    };
    let Some(path) = panel else {
        return Ok(None);
    };

    let bytes = {
        let path = path.clone();
        run_blocking(move || {
            std::fs::read(&path).map_err(|error| io_error("could not read the chosen file", error))
        })
        .await?
    };
    // A dump is a RESP stream with binary payloads, so the reader takes bytes
    // and works the shape out itself rather than being told by a suffix.
    let parsed = parse_import(&bytes).map_err(archive_error)?;
    let strategy = if parsed.commands.is_empty() {
        ImportStrategy::Restore
    } else {
        ImportStrategy::Replay
    };
    let format = parsed.format;
    let total = parsed.keys();
    let meta = parsed.meta;
    let skipped = parsed.skipped;
    // A command file names its own keys and its own expiries. Nothing about it
    // is a choice, so it is staged as the commands it is and no name is counted
    // against the destination.
    let staged = match strategy {
        ImportStrategy::Restore => Staged::Records(parsed.records),
        ImportStrategy::Replay => Staged::Commands {
            commands: parsed.commands,
            keys: total,
        },
    };
    let existing = match &staged {
        Staged::Records(records) => {
            let names: Vec<String> = records.iter().map(|record| record.key.clone()).collect();
            Some(
                session
                    .count_existing(&names)
                    .await
                    .map_err(|error| error.to_ipc())?,
            )
        }
        Staged::Commands { .. } => None,
    };
    let job = state
        .archive
        .stage_import(id, db, staged)
        .map_err(|_| too_many_jobs())?;

    Ok(Some(ImportPlan {
        job,
        path: displayed(&path),
        format: format.as_wire(),
        strategy,
        total,
        existing,
        source: meta.map(|meta| ArchiveSource {
            host: meta.host,
            port: meta.port,
            db: meta.db,
            created_at: meta.created_at,
        }),
        skipped,
    }))
}

/// Run the work an import plan staged: records it restores, commands it
/// replays. Returns how many keys it set off.
#[tauri::command]
pub async fn key_import_run(
    app: AppHandle,
    state: State<'_, AppState>,
    job: Uuid,
    policy: ImportPolicy,
    ttl_mode: String,
    ttl_ms: Option<i64>,
    continue_on_error: bool,
) -> Result<u64, IpcError> {
    // Check the ceiling against the staging without consuming it: a refused
    // run must be retryable, not leave the plan permanently "no longer staged".
    let Some(size) = state.archive.import_size(job) else {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            "this import is no longer staged; choose the file again",
        ));
    };
    crate::license::ensure_count(&state.license, |limits| limits.archive_import, size)?;
    crate::license::ensure_concurrency(
        &state.license,
        |limits| limits.max_archive_jobs,
        state.archive.running_count(),
    )?;
    let Some(pending) = state.archive.take_import(job) else {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            "this import is no longer staged; choose the file again",
        ));
    };
    let total = pending.staged.keys();
    let connection = pending.connection;
    let db = pending.db;
    let staged = pending.staged;
    let session = match guard_session(&state, connection, db, true).await {
        Ok((_profile, session)) => session,
        Err(error) => {
            state.archive.finish(job);
            return Err(error);
        }
    };
    let registry = Arc::clone(&state.archive);
    let keyspaces = Arc::clone(&state.keyspaces);
    let profiles = Arc::clone(&state.profiles);
    let row = JobRecord::starting(job, JobKind::Import, connection, db, total, now_millis());
    super::jobs::begin(profiles.as_ref(), &row);
    let work = ImportWork {
        job,
        connection,
        db,
        session,
        policy,
        ttl_mode,
        ttl_ms,
        total,
        continue_on_error,
    };
    tauri::async_runtime::spawn(async move {
        // What the file is decides how it is written: records go back through
        // `RESTORE`, commands are replayed as they stand.
        match staged {
            Staged::Records(records) => {
                restore_import(app, registry, keyspaces, profiles, work, records, row).await;
            }
            Staged::Commands { commands, .. } => {
                replay_import(app, registry, keyspaces, profiles, work, commands, row).await;
            }
        }
    });
    Ok(total)
}

async fn restore_import(
    app: AppHandle,
    registry: Arc<JobRegistry>,
    keyspaces: Arc<KeyspaceRegistry>,
    profiles: Arc<ProfileStore>,
    work: ImportWork,
    records: Vec<KeyRecord>,
    row: JobRecord,
) {
    let ImportWork {
        job,
        connection,
        db,
        mut session,
        policy,
        ttl_mode,
        ttl_ms,
        total,
        continue_on_error,
    } = work;
    let mut tally = Tally::default();
    let mut stopped = false;
    let mut last_emit = Instant::now();
    for chunk in records.chunks(RESTORE_CHUNK) {
        if registry.is_stopped(job) {
            tally.cancelled = true;
            break;
        }
        let (batch, damaged) = prepare(chunk, policy, &ttl_mode, ttl_ms);
        // A payload this build cannot even read is a fault like any other; a
        // name the policy left alone is not.
        let mut faulted = !damaged.is_empty();
        for refusal in damaged {
            tally.conflicts.push(refusal.key.clone());
            tally.refusals.push(refusal);
        }
        let outcome = session
            .restore_many(&batch, policy == ImportPolicy::Replace)
            .await
            .map_err(|error| error.to_ipc());
        match outcome {
            Ok(part) => {
                tally.affected += part.restored;
                // The names that landed are not in the browsed index; adding
                // them keeps the tree and the counts honest without a rescan.
                // One write lock per chunk, not one per key: a 289k-key import
                // was spending 289k locks on the index alone.
                let refused: HashSet<&str> = part.conflicts.iter().map(String::as_str).collect();
                let restored: Vec<String> = batch
                    .iter()
                    .filter(|key| !refused.contains(key.key.as_str()))
                    .map(|key| key.key.clone())
                    .collect();
                keyspaces.add_keys(connection, db, &restored);
                faulted |= part.refusals.iter().any(|refusal| !refusal.conflict);
                tally.conflicts.extend(part.conflicts);
                tally
                    .refusals
                    .extend(part.refusals.into_iter().map(|refusal| Refusal {
                        key: refusal.key,
                        reason: refusal.reason,
                    }));
            }
            Err(error) => {
                registry.finish(job);
                settle_row(&profiles, row, &tally, Some(error.message.clone()));
                emit_settled(
                    &app,
                    job,
                    ArchiveKind::Import,
                    total,
                    None,
                    tally,
                    Some(error.message),
                );
                return;
            }
        }
        tally.done += chunk.len() as u64;
        if last_emit.elapsed() >= EMIT_THROTTLE {
            last_emit = Instant::now();
            emit_progress(
                &app,
                ProgressEvent {
                    job,
                    done: tally.done,
                    total,
                    affected: tally.affected,
                    current: chunk
                        .last()
                        .map(|record| record.key.clone())
                        .unwrap_or_default(),
                },
            );
        }
        // The chunk that met the fault is finished; the rest of the file is
        // left unread, which is exactly what "stop on an error" means.
        if !continue_on_error && faulted {
            stopped = true;
            break;
        }
    }
    tally.stopped = stopped;
    registry.finish(job);
    settle_row(&profiles, row, &tally, None);
    emit_settled(&app, job, ArchiveKind::Import, total, None, tally, None);
}

/// Replay a command file, one chunk of commands per round trip.
///
/// Nothing here rewrites a key: the file names its own keys and its own
/// expiries, so the run is the file. A refusal is reported against the key the
/// command was working on, and the rest of the chunk still lands — a value one
/// server version will not take is no reason to abandon the ones after it.
async fn replay_import(
    app: AppHandle,
    registry: Arc<JobRegistry>,
    keyspaces: Arc<KeyspaceRegistry>,
    profiles: Arc<ProfileStore>,
    work: ImportWork,
    commands: Vec<Vec<Vec<u8>>>,
    row: JobRecord,
) {
    let ImportWork {
        job,
        connection,
        db,
        mut session,
        total,
        continue_on_error,
        ..
    } = work;
    // A key takes several commands, so progress is counted in keys: the first
    // command naming a key is the one that moves the total on.
    let mut seen: HashSet<String> = HashSet::new();
    let mut landed: HashSet<String> = HashSet::new();
    let mut refused: HashSet<String> = HashSet::new();
    let mut tally = Tally::default();
    let mut stopped = false;
    let mut last_emit = Instant::now();
    for chunk in commands.chunks(RESTORE_CHUNK) {
        if registry.is_stopped(job) {
            tally.cancelled = true;
            break;
        }
        let replies = match session.replay_many(chunk).await {
            Ok(replies) => replies,
            Err(error) => {
                let failure = error.to_ipc();
                registry.finish(job);
                settle_row(&profiles, row, &tally, Some(failure.message.clone()));
                emit_settled(
                    &app,
                    job,
                    ArchiveKind::Import,
                    total,
                    None,
                    tally,
                    Some(failure.message),
                );
                return;
            }
        };
        let mut added: Vec<String> = Vec::new();
        let mut faulted = false;
        for (command, reply) in chunk.iter().zip(replies) {
            let Some(key) = command_key(command) else {
                continue;
            };
            seen.insert(key.clone());
            match reply {
                None => {
                    // An expiry on its own writes no data: the key it names
                    // counts once one of its value commands has landed.
                    if !sets_expiry(command) && landed.insert(key.clone()) {
                        added.push(key);
                    }
                }
                Some(reason) => {
                    faulted = true;
                    if refused.insert(key.clone()) {
                        tally.conflicts.push(key.clone());
                        tally.refusals.push(Refusal { key, reason });
                    }
                }
            }
        }
        if !added.is_empty() {
            keyspaces.add_keys(connection, db, &added);
        }
        tally.done = (seen.len() as u64).min(total);
        tally.affected = landed.len() as u64;
        if last_emit.elapsed() >= EMIT_THROTTLE {
            last_emit = Instant::now();
            emit_progress(
                &app,
                ProgressEvent {
                    job,
                    done: tally.done,
                    total,
                    affected: tally.affected,
                    current: chunk
                        .last()
                        .and_then(|command| command_key(command))
                        .unwrap_or_default(),
                },
            );
        }
        // Commands already in this round trip have run; the chunks after it do
        // not go out when the dialog asked the run to stop on a fault.
        if !continue_on_error && faulted {
            stopped = true;
            break;
        }
    }
    tally.stopped = stopped;
    registry.finish(job);
    settle_row(&profiles, row, &tally, None);
    emit_settled(&app, job, ArchiveKind::Import, total, None, tally, None);
}

#[tauri::command]
pub async fn archive_cancel(state: State<'_, AppState>, job: Uuid) -> Result<bool, IpcError> {
    Ok(state.archive.request_cancel(job))
}

fn record_of(dump: KeyDump) -> KeyRecord {
    KeyRecord {
        key: dump.key,
        key_type: dump.key_type.as_str().to_string(),
        ttl_ms: dump.ttl_ms,
        payload: dump.payload,
    }
}

/// The expiry a restored key should carry, given the dialog's TTL choice.
/// `"never"` strips it (0 = no expiry to `RESTORE`), `"custom"` applies the
/// fixed millisecond value, anything else (including `"keep"`) uses the archive.
fn resolve_ttl(record_ttl: i64, mode: &str, custom: Option<i64>) -> i64 {
    match mode {
        "never" => 0,
        "custom" => custom.unwrap_or(0).max(0),
        _ => record_ttl.max(0),
    }
}

/// One chunk of the archive as dumps a server will take.
///
/// A payload stamped by a newer Redis is restamped for this one, since `RESTORE`
/// rejects anything above its own RDB version before it looks at the value. A
/// payload that no longer matches its own checksum is left out here, naming the
/// key and the reason: the server would only answer “version or checksum are
/// wrong”, which reads as a compatibility gap rather than as a damaged file.
fn prepare(
    chunk: &[KeyRecord],
    policy: ImportPolicy,
    ttl_mode: &str,
    ttl_ms: Option<i64>,
) -> (Vec<KeyDump>, Vec<Refusal>) {
    let mut batch = Vec::with_capacity(chunk.len());
    let mut damaged = Vec::new();
    for record in chunk {
        let mut dump = dump_of(record, policy, ttl_mode, ttl_ms);
        match dump.make_readable() {
            Ok(()) => batch.push(dump),
            Err(fault) => damaged.push(Refusal {
                key: dump.key,
                reason: fault.sentence().to_string(),
            }),
        }
    }
    (batch, damaged)
}

fn dump_of(
    record: &KeyRecord,
    policy: ImportPolicy,
    ttl_mode: &str,
    ttl_ms: Option<i64>,
) -> KeyDump {
    KeyDump {
        key: if policy == ImportPolicy::Rename {
            format!("{}{IMPORT_SUFFIX}", record.key)
        } else {
            record.key.clone()
        },
        key_type: KeyType::from_redis_type(&record.key_type),
        ttl_ms: resolve_ttl(record.ttl_ms, ttl_mode, ttl_ms),
        payload: record.payload.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(key: &str) -> KeyRecord {
        KeyRecord {
            key: key.to_string(),
            key_type: "hash".to_string(),
            ttl_ms: 1_500,
            payload: vec![0x00, 0xff],
        }
    }

    #[test]
    fn only_a_renamed_import_moves_the_name() {
        for policy in [ImportPolicy::Skip, ImportPolicy::Replace] {
            assert_eq!(
                dump_of(&record("user:1"), policy, "keep", None).key,
                "user:1"
            );
        }
        assert_eq!(
            dump_of(&record("user:1"), ImportPolicy::Rename, "keep", None).key,
            "user:1:imported",
        );
    }

    #[test]
    fn a_restored_record_keeps_its_ttl_payload_and_declared_type() {
        let dump = dump_of(&record("user:1"), ImportPolicy::Replace, "keep", None);
        assert_eq!(dump.ttl_ms, 1_500);
        assert_eq!(dump.payload, vec![0x00, 0xff]);
        assert_eq!(dump.key_type, KeyType::Hash);
    }

    #[test]
    fn the_ttl_choice_strips_or_overrides_the_archived_expiry() {
        // "keep" honours the record's own TTL; "never" clears it; "custom"
        // replaces it with the fixed value, floored at zero.
        assert_eq!(
            dump_of(&record("k"), ImportPolicy::Skip, "keep", None).ttl_ms,
            1_500
        );
        assert_eq!(
            dump_of(&record("k"), ImportPolicy::Skip, "never", Some(9_000)).ttl_ms,
            0
        );
        assert_eq!(
            dump_of(&record("k"), ImportPolicy::Skip, "custom", Some(9_000)).ttl_ms,
            9_000
        );
        assert_eq!(
            dump_of(&record("k"), ImportPolicy::Skip, "custom", None).ttl_ms,
            0
        );
    }

    #[test]
    fn an_exported_dump_becomes_a_record_naming_its_own_type() {
        let record = record_of(KeyDump {
            key: "user:1".into(),
            key_type: KeyType::ZSet,
            ttl_ms: 0,
            payload: vec![0x0a],
        });
        assert_eq!(record.key, "user:1");
        assert_eq!(record.key_type, "zset");
        assert_eq!(record.ttl_ms, 0);
        assert_eq!(record.payload, vec![0x0a]);
    }

    #[test]
    fn policy_names_arrive_as_the_interface_spells_them() {
        for (raw, wanted) in [
            (r#""skip""#, ImportPolicy::Skip),
            (r#""replace""#, ImportPolicy::Replace),
            (r#""rename""#, ImportPolicy::Rename),
        ] {
            let parsed: ImportPolicy = serde_json::from_str(raw).expect("policy");
            assert_eq!(parsed, wanted);
        }
    }

    #[test]
    fn a_payload_shorter_than_its_trailer_is_refused_before_any_round_trip() {
        // Restamping itself is measured in `redis_core::payload`; what this
        // checks is that a key which cannot be handed over at all is reported
        // by name here, with a reason about the file rather than the server.
        let records = [record("cache:1")];
        let (batch, refused) = prepare(&records, ImportPolicy::Skip, "keep", None);
        assert!(batch.is_empty());
        assert_eq!(refused.len(), 1);
        assert_eq!(refused[0].key, "cache:1");
        assert!(refused[0].reason.contains("stops short"));
    }

    #[test]
    fn a_stopped_connection_leaves_nothing_to_write() {
        let registry = JobRegistry::new();
        let connection = Uuid::new_v4();
        let started = registry.begin_export(connection, 0).expect("room");
        assert!(!registry.is_stopped(started));
        registry.forget_connection(connection);
        assert!(registry.is_stopped(started), "gone is stopped");
        assert!(registry.is_stopped(Uuid::new_v4()), "unknown is stopped");
    }
}
