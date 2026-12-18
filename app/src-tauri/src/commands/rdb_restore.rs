//! Putting a dump file back into a live server.
//!
//! The offline panel reads a dump to browse it; this reads the same file for
//! the other direction. The plan reports what the file holds — the analysis the
//! panel already draws, plus the destination's shape — and the run copies each
//! key back one of two ways.
//!
//! A payload is handed over exactly as the file wrote it: the object type byte,
//! the value's own bytes, the version, the checksum — `RESTORE` decodes a copy
//! with the same reader it would decode a `DUMP` with. That is byte-exact, but a
//! destination whose reader predates the file's encoding — a listpack hash on a
//! 6.x server — refuses the key outright, and restamping the version cannot
//! help: the type byte is the newer part.
//!
//! So the same walk can hand each value over as its elements instead, and the
//! writer rebuilds it with ordinary commands. None of the source's encoding
//! survives, and what only a payload can express — a module value, a stream's
//! consumer groups — cannot be rebuilt at all; what it buys is a 7.x dump
//! landing on a 6.x server. Which of the two a restore uses is the user's call,
//! made against the count of keys only a rebuild can carry.
//!
//! Both halves are one job in the archive registry, so the strip that shows
//! exports and imports shows a restore with the same meter, the same stop
//! button and the same list of what the destination refused.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use redis_core::{CopyFailure, KeyDump, RedisSession};
use redis_rdb::{DumpEntry, RdbIndex, ValueEntry, encoding_of, key_type_of, rebuildable};
use rediscat_sdk::{
    ErrorCode, IpcError, JobKind, JobRecord, KeyType, MigrationMode, RdbDatabase, RdbExpiry,
    RdbTypeCount, RdbUnsupported,
};
use serde::Serialize;
use tauri::{AppHandle, State};
use uuid::Uuid;

use super::archive::{
    IMPORT_SUFFIX, ImportPolicy, ProgressEvent, RESTORE_CHUNK, Refusal, Tally, emit_progress,
    emit_settled, settle_row,
};
use super::connection::{resolve_credentials, run_blocking};
use super::export::{choose_existing, displayed};
use super::jobs::now_millis;
use super::migrate::open_free_end;
use super::rdb::to_ipc as file_error;
use crate::runtime::{ArchiveKind, JobRegistry, KeyspaceRegistry, MAX_JOBS};
use crate::state::AppState;
use crate::storage::sqlite::ProfileStore;

/// UI event cadence while a restore runs.
const EMIT_THROTTLE: Duration = Duration::from_millis(200);

/// Chunks the parser may run ahead of the writer. A dump is read faster than it
/// is restored, and every chunk held is up to [`RESTORE_CHUNK`] whole values.
const CHUNKS_IN_FLIGHT: usize = 3;

/// One object type code the file wrote, and what it stands for.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeCodeCount {
    pub code: u8,
    pub keys: u64,
    pub key_type: KeyType,
    /// The encoding that code stands for, as the report spells it.
    pub encoding: String,
    /// False when not even this reader can decode the value, so a rebuild has
    /// nothing to write either.
    pub rebuildable: bool,
}

/// What restoring the chosen file would do, read before a single key is written.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePlan {
    /// Handle the run is started under; the file it read is staged beside it.
    pub job: Uuid,
    pub path: String,
    pub file_size: u64,
    pub version: u32,
    /// Keys in the file, across every database it holds.
    pub keys: u64,
    pub databases: Vec<RdbDatabase>,
    pub types: Vec<RdbTypeCount>,
    pub expiry: RdbExpiry,
    /// Values the reader could not decode, largest list first.
    pub unsupported: Vec<RdbUnsupported>,
    /// Set when the walk stopped early, with the reader's reason.
    pub incomplete: Option<String>,
    /// Databases the destination numbers. A file asking for a wider set is
    /// refused before anything is written rather than halfway through.
    pub target_databases: u16,
    /// The destination's Redis version, when the connection reported one.
    pub target_version: Option<String>,
    /// Keys whose type code the destination's RDB reader predates: their payload
    /// can only be refused, so they need a rebuild to land at all.
    pub rebuild_keys: u64,
    /// Those keys, by type code, heaviest first.
    pub rebuild_codes: Vec<TypeCodeCount>,
}

/// Pick a dump and read it. `None` means the open panel was dismissed, which is
/// not an error: the maintenance page simply stays as it was.
#[tauri::command]
pub async fn rdb_restore_plan(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    filter_label: String,
) -> Result<Option<RestorePlan>, IpcError> {
    // A restore writes, so the read-only guard and the open-session check both
    // run before a file panel is raised.
    let (_name, _session) = target(&state, id).await?;

    let panel = {
        let app = app.clone();
        run_blocking(move || choose_existing(&app, &filter_label, &["rdb"])).await?
    };
    let Some(path) = panel else {
        return Ok(None);
    };

    let (report, codes) = {
        let path = path.clone();
        run_blocking(move || {
            RdbIndex::open(&path, now_ms())
                .map(|index| (index.report().clone(), index.type_codes().to_vec()))
                .map_err(file_error)
        })
        .await?
    };
    let job = state
        .archive
        .stage_restore(id, path.clone(), report.keys)
        .map_err(too_many_jobs)?;

    let target_version = state
        .sessions
        .runtime(id)
        .and_then(|runtime| runtime.server_version);
    // A payload's type byte is read by the destination's own RDB reader, so the
    // version it runs is what decides which of the file's encodings can land.
    // Without a version to compare against, nothing is claimed.
    let (rebuild_keys, rebuild_codes) = match target_version.as_deref().and_then(readable_type_code)
    {
        Some(limit) => beyond(&codes, limit),
        None => (0, Vec::new()),
    };

    Ok(Some(RestorePlan {
        job,
        path: displayed(&path),
        file_size: report.file_size,
        version: report.version,
        keys: report.keys,
        databases: report.databases,
        types: report.types,
        expiry: report.expiry,
        unsupported: report.unsupported,
        incomplete: report.incomplete,
        target_databases: databases_of(&state, id),
        target_version,
        rebuild_keys,
        rebuild_codes,
    }))
}

/// Write the staged file back. Answers at once; the work reports itself.
#[tauri::command]
pub async fn rdb_restore_run(
    app: AppHandle,
    state: State<'_, AppState>,
    job: Uuid,
    policy: ImportPolicy,
    mode: MigrationMode,
    // Start from nothing: each database the file writes into is emptied before
    // its first key lands, so the file alone decides what the destination keeps.
    flush: bool,
) -> Result<(), IpcError> {
    // Check before taking: a refused restore leaves the file staged for retry.
    let Some(size) = state.archive.restore_size(job) else {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            "this restore is no longer staged; choose the file again",
        ));
    };
    crate::license::ensure_count(&state.license, |limits| limits.rdb_restore, size as usize)?;
    crate::license::ensure_concurrency(
        &state.license,
        |limits| limits.max_archive_jobs,
        state.archive.running_count(),
    )?;
    let Some(staged) = state.archive.take_restore(job) else {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            "this restore is no longer staged; choose the file again",
        ));
    };
    let (name, session) = target(&state, staged.connection).await?;
    let registry = Arc::clone(&state.archive);
    let keyspaces = Arc::clone(&state.keyspaces);
    let profiles = Arc::clone(&state.profiles);
    // A dump spans databases, so the row names the connection and counts what
    // the file holds rather than pretending to a database of its own.
    let row = JobRecord::starting(
        job,
        JobKind::Restore,
        staged.connection,
        0,
        staged.keys,
        now_millis(),
    )
    .about(displayed(&staged.path));
    super::jobs::begin(profiles.as_ref(), &row);
    let work = RestoreWork {
        job,
        name,
        connection: staged.connection,
        session,
        path: staged.path,
        total: staged.keys,
        policy,
        mode,
        flush,
        databases: databases_of(&state, staged.connection),
    };
    tauri::async_runtime::spawn(restore_dump(app, registry, keyspaces, profiles, work, row));
    Ok(())
}

/// One restore's work: the file, the private session it writes through, and the
/// rules that decide what happens to a name the destination already holds.
struct RestoreWork {
    job: Uuid,
    /// The destination's name, so every refusal can say which server made it.
    name: String,
    connection: Uuid,
    session: RedisSession,
    path: PathBuf,
    total: u64,
    policy: ImportPolicy,
    /// Whether a key crosses as a payload or as its elements.
    mode: MigrationMode,
    /// Whether each database the file writes into is emptied before its first
    /// key lands. The dump then decides every name the destination holds, and
    /// nothing that was there before can be mistaken for what the file wrote.
    flush: bool,
    databases: u16,
}

/// A connection the restore may write through, with its name for the errors.
async fn target(state: &AppState, id: Uuid) -> Result<(String, RedisSession), IpcError> {
    let (profile, _secrets) = resolve_credentials(state, id).await?;
    let session = open_free_end(state, id, true).await?;
    Ok((profile.name, session))
}

fn databases_of(state: &AppState, id: Uuid) -> u16 {
    state
        .sessions
        .runtime(id)
        .map(|runtime| runtime.databases)
        .unwrap_or(1)
}

/// The newest object type code a server of this version reads out of a payload.
///
/// A payload's type byte is decoded by the destination's own RDB reader, so the
/// version it runs is what decides which of the file's encodings can land:
/// listpack hashes and sorted sets arrived in 7.0 (code 16), set listpacks and
/// the third stream layout in 7.2 (20), per-field expiry in 7.4 (22).
fn readable_type_code(version: &str) -> Option<u8> {
    let mut parts = version.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    Some(match (major, minor) {
        (0..=6, _) => 15,
        (7, 0 | 1) => 19,
        (7, 2 | 3) => 21,
        _ => 25,
    })
}

/// The keys whose type code is newer than the destination reads, and those keys
/// by code. A code no rebuild can decode either is kept in the list — the panel
/// says so rather than pretending the choice is a way through.
fn beyond(codes: &[(u8, u64)], limit: u8) -> (u64, Vec<TypeCodeCount>) {
    let mut keys = 0u64;
    let mut unreadable: Vec<TypeCodeCount> = Vec::new();
    for &(code, count) in codes {
        if code <= limit {
            continue;
        }
        keys += count;
        unreadable.push(TypeCodeCount {
            code,
            keys: count,
            key_type: key_type_of(code),
            encoding: encoding_of(code).to_string(),
            rebuildable: rebuildable(code),
        });
    }
    (keys, unreadable)
}

async fn restore_dump(
    app: AppHandle,
    registry: Arc<JobRegistry>,
    keyspaces: Arc<KeyspaceRegistry>,
    profiles: Arc<ProfileStore>,
    work: RestoreWork,
    row: JobRecord,
) {
    let RestoreWork {
        job,
        name,
        connection,
        mut session,
        path,
        total,
        policy,
        mode,
        flush,
        databases,
    } = work;
    let now = now_ms();

    // The file is read on a blocking thread — its whole contents are parsed —
    // and each chunk crosses to the async side, which writes it.
    let (sender, mut receiver) = tokio::sync::mpsc::channel::<Batch>(CHUNKS_IN_FLIGHT);
    let parsing = {
        let registry = Arc::clone(&registry);
        let path = path.clone();
        tauri::async_runtime::spawn_blocking(move || {
            parse_into(&path, now, job, &registry, mode, sender)
        })
    };

    let mut tally = Tally::default();
    let mut last_emit = Instant::now();
    let mut touched: Vec<u8> = Vec::new();
    // The databases this run has already emptied. A restore writes database by
    // database, so each one is emptied once, as the walk arrives at it.
    let mut emptied: Vec<u8> = Vec::new();
    let mut failure: Option<String> = None;
    let mut current: Option<u8> = None;

    while let Some(batch) = receiver.recv().await {
        if registry.is_stopped(job) {
            tally.cancelled = true;
            break;
        }
        let Some((db, last_key, seen)) = batch.outline() else {
            continue;
        };
        let Ok(db_number) = u8::try_from(db) else {
            failure = Some(format!(
                "the dump holds keys in db {db}, which a server cannot select"
            ));
            break;
        };
        if u16::from(db_number) >= databases {
            failure = Some(format!(
                "the dump holds keys in db {db_number}, but “{name}” numbers {databases} \
                 databases"
            ));
            break;
        }
        if current != Some(db_number) {
            if let Err(error) = session.select(db_number).await {
                failure = Some(format!(
                    "db {db_number} could not be selected on “{name}”: {}",
                    error.to_ipc().message
                ));
                break;
            }
            current = Some(db_number);
            // Starting from nothing clears each database on arrival rather than
            // all of them at the outset: a file that names three databases out
            // of sixteen leaves the other thirteen alone, and a run stopped
            // halfway has emptied only what it actually reached.
            if flush && !emptied.contains(&db_number) {
                if let Err(error) = session.execute(&["FLUSHDB".to_string()]).await {
                    failure = Some(format!(
                        "db {db_number} could not be emptied on “{name}”: {}",
                        error.to_ipc().message
                    ));
                    break;
                }
                emptied.push(db_number);
                // The browser's index for that database is stale the moment the
                // flush lands, whether or not a key is written after it.
                if !touched.contains(&db_number) {
                    touched.push(db_number);
                }
            }
        }

        // A rebuild asks for nothing the payload does, so it writes the value
        // element by element and the version never enters into it.
        match batch {
            // A payload carries the RDB version of the file it came from, and the
            // server rejects anything above its own before it looks at the value;
            // restamping is what lets a dump written by a newer Redis land here.
            Batch::Payloads(entries) => {
                let mut dumps: Vec<KeyDump> = Vec::with_capacity(entries.len());
                for entry in entries {
                    let Some(mut dump) = key_dump(entry, now, policy) else {
                        continue;
                    };
                    match dump.make_readable() {
                        Ok(()) => dumps.push(dump),
                        Err(fault) => {
                            let reason = fault.sentence().to_string();
                            tally.conflicts.push(dump.key.clone());
                            tally.refusals.push(Refusal {
                                key: dump.key,
                                reason,
                            });
                        }
                    }
                }
                match session
                    .restore_many(&dumps, policy == ImportPolicy::Replace)
                    .await
                {
                    Ok(part) => {
                        tally.affected += part.restored;
                        tally.conflicts.extend(part.conflicts);
                        tally
                            .refusals
                            .extend(part.refusals.into_iter().map(|refusal| Refusal {
                                key: refusal.key,
                                reason: refusal.reason,
                            }));
                    }
                    Err(error) => {
                        failure = Some(error.to_ipc().message);
                        break;
                    }
                }
            }
            Batch::Values(entries) => {
                // One key at a time: a rebuild is a handful of commands per key,
                // and the first broken connection ends the run.
                let mut broken: Option<String> = None;
                for entry in entries {
                    let Some((key, ttl_ms)) = landed(entry.key, entry.expire_at_ms, now, policy)
                    else {
                        continue;
                    };
                    let replace = policy == ImportPolicy::Replace;
                    match session
                        .write_bundle(&key, &entry.value, ttl_ms, replace)
                        .await
                    {
                        Ok(_) => tally.affected += 1,
                        Err(CopyFailure::Key(reason)) => {
                            tally.conflicts.push(key.clone());
                            tally.refusals.push(Refusal { key, reason });
                        }
                        Err(CopyFailure::Link(error)) => {
                            broken = Some(error.to_ipc().message);
                            break;
                        }
                    }
                }
                if let Some(message) = broken {
                    failure = Some(message);
                    break;
                }
            }
        }
        tally.done += seen;
        if !touched.contains(&db_number) {
            touched.push(db_number);
        }
        if last_emit.elapsed() >= EMIT_THROTTLE {
            last_emit = Instant::now();
            emit_progress(
                &app,
                ProgressEvent {
                    job,
                    done: tally.done,
                    total,
                    affected: tally.affected,
                    current: last_key,
                },
            );
        }
    }
    // The parser notices a cancel through the registry; dropping the receiver
    // is what stops it if this side gave up first.
    drop(receiver);

    match parsing.await {
        Ok(Ok(walked)) => {
            if failure.is_none() {
                failure = walked.stopped;
            }
        }
        Ok(Err(error)) => {
            if failure.is_none() {
                failure = Some(error.message);
            }
        }
        // The parser thread panicked; the writer has already reported what it
        // managed, and the panic itself is logged by the runtime.
        Err(_) => {}
    }

    registry.finish(job);
    // The rows a restore writes are not in the browsed index; the databases it
    // touched are dropped so the next look re-reads them.
    for db in touched {
        keyspaces.reset_db(connection, db);
    }
    settle_row(&profiles, row, &tally, failure.clone());
    emit_settled(
        &app,
        job,
        ArchiveKind::Restore,
        total,
        Some(displayed(&path)),
        tally,
        failure,
    );
}

/// One chunk of work off the parser: either the payloads to hand `RESTORE`, or
/// the decoded values a rebuild writes with ordinary commands.
enum Batch {
    Payloads(Vec<DumpEntry>),
    Values(Vec<ValueEntry>),
}

impl Batch {
    /// The database the chunk belongs to, the last key in it, and how many keys
    /// it holds. A batch never straddles a `SELECT`, so one database stands for
    /// all of it.
    fn outline(&self) -> Option<(u32, String, u64)> {
        match self {
            Self::Payloads(entries) => Some((
                entries.first()?.db,
                entries.last()?.key.clone(),
                entries.len() as u64,
            )),
            Self::Values(entries) => Some((
                entries.first()?.db,
                entries.last()?.key.clone(),
                entries.len() as u64,
            )),
        }
    }
}

/// Read the file on a blocking thread, handing one database's keys over at a
/// time, as the mode asks: `RESTORE` payloads read verbatim out of the file, or
/// values decoded into their elements.
fn parse_into(
    path: &std::path::Path,
    now: i64,
    job: Uuid,
    registry: &JobRegistry,
    mode: MigrationMode,
    sender: tokio::sync::mpsc::Sender<Batch>,
) -> Result<redis_rdb::DumpWalk, IpcError> {
    let index = RdbIndex::open(path, now).map_err(file_error)?;
    match mode {
        MigrationMode::Payload => {
            let mut chunks = Chunker::<DumpEntry>::new(registry, job, sender, Batch::Payloads);
            let walked = index
                .dump_entries(|entry| chunks.push(entry.db, entry))
                .map_err(file_error)?;
            chunks.finish();
            Ok(walked)
        }
        MigrationMode::Rebuild => {
            let mut chunks = Chunker::<ValueEntry>::new(registry, job, sender, Batch::Values);
            let walked = index
                .value_entries(|entry| chunks.push(entry.db, entry))
                .map_err(file_error)?;
            chunks.finish();
            Ok(walked)
        }
    }
}

/// Collects the walk into batches a database at a time, and ends the walk as
/// soon as the writer is gone or the job was stopped — a cancelled restore stops
/// reading the file rather than parsing it to the end.
struct Chunker<'a, T> {
    registry: &'a JobRegistry,
    job: Uuid,
    sender: tokio::sync::mpsc::Sender<Batch>,
    wrap: fn(Vec<T>) -> Batch,
    batch: Vec<T>,
    current: Option<u32>,
    open: bool,
}

impl<'a, T> Chunker<'a, T> {
    fn new(
        registry: &'a JobRegistry,
        job: Uuid,
        sender: tokio::sync::mpsc::Sender<Batch>,
        wrap: fn(Vec<T>) -> Batch,
    ) -> Self {
        Self {
            registry,
            job,
            sender,
            wrap,
            batch: Vec::with_capacity(RESTORE_CHUNK),
            current: None,
            open: true,
        }
    }

    /// Answers whether the walk should carry on.
    fn push(&mut self, db: u32, item: T) -> bool {
        if self.registry.is_stopped(self.job) {
            self.open = false;
            return false;
        }
        let crossed = self.current.is_some_and(|open| open != db);
        self.current = Some(db);
        if crossed && !self.drain() {
            return false;
        }
        self.batch.push(item);
        if self.batch.len() >= RESTORE_CHUNK && !self.drain() {
            return false;
        }
        true
    }

    /// Hand what is collected to the writer. Answers whether it took it.
    fn drain(&mut self) -> bool {
        let batch = std::mem::take(&mut self.batch);
        if batch.is_empty() {
            return true;
        }
        if self.sender.blocking_send((self.wrap)(batch)).is_err() {
            self.open = false;
            return false;
        }
        true
    }

    fn finish(mut self) {
        if self.open {
            self.drain();
        }
    }
}

/// One key as the writer takes it: the name the conflict policy asks for, and
/// the expiry turned into a countdown from now. `None` when the key expired
/// before the write — the dump holds it, the server has no use for it.
fn landed(
    key: String,
    expire_at_ms: Option<i64>,
    now: i64,
    policy: ImportPolicy,
) -> Option<(String, i64)> {
    let ttl_ms = match expire_at_ms {
        None => 0,
        Some(at) => {
            let left = at.saturating_sub(now);
            if left <= 0 {
                return None;
            }
            left
        }
    };
    let key = if policy == ImportPolicy::Rename {
        format!("{key}{IMPORT_SUFFIX}")
    } else {
        key
    };
    Some((key, ttl_ms))
}

/// The same key as a `RESTORE` payload.
fn key_dump(entry: DumpEntry, now: i64, policy: ImportPolicy) -> Option<KeyDump> {
    let (key, ttl_ms) = landed(entry.key, entry.expire_at_ms, now, policy)?;
    Some(KeyDump {
        key,
        key_type: KeyType::None,
        ttl_ms,
        payload: entry.payload,
    })
}

fn too_many_jobs(running: usize) -> IpcError {
    IpcError::new(
        ErrorCode::LimitExceeded,
        format!("too many jobs are already running ({running} of {MAX_JOBS})"),
    )
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(key: &str, expire_at_ms: Option<i64>) -> DumpEntry {
        DumpEntry {
            db: 0,
            key: key.to_string(),
            expire_at_ms,
            payload: vec![0x00, 0x01],
        }
    }

    #[test]
    fn a_key_keeps_the_expiry_it_has_left_rather_than_the_moment_it_names() {
        let dump = key_dump(entry("a", Some(9_500)), 9_000, ImportPolicy::Replace).unwrap();
        assert_eq!(dump.ttl_ms, 500);
        assert_eq!(dump.key, "a");
    }

    #[test]
    fn a_key_that_already_expired_is_not_written_back() {
        assert!(key_dump(entry("a", Some(1_000)), 1_000, ImportPolicy::Replace).is_none());
        assert!(key_dump(entry("a", Some(999)), 1_000, ImportPolicy::Replace).is_none());
        assert_eq!(
            key_dump(entry("a", None), 1_000, ImportPolicy::Replace)
                .unwrap()
                .ttl_ms,
            0
        );
    }

    #[test]
    fn a_renamed_key_keeps_both_versions() {
        let dump = key_dump(entry("user:1", None), 0, ImportPolicy::Rename).unwrap();
        assert_eq!(dump.key, format!("user:1{IMPORT_SUFFIX}"));
    }

    #[test]
    fn a_version_reads_up_to_the_encodings_its_own_reader_shipped_with() {
        assert_eq!(readable_type_code("5.0.14"), Some(15));
        assert_eq!(readable_type_code("6.2.14"), Some(15));
        assert_eq!(readable_type_code("7.0.15"), Some(19));
        assert_eq!(readable_type_code("7.2.4"), Some(21));
        assert_eq!(readable_type_code("7.4.1"), Some(25));
        assert_eq!(readable_type_code("8.0.0"), Some(25));
        assert_eq!(readable_type_code("nightly"), None);
    }

    #[test]
    fn only_codes_past_the_destination_reader_are_counted_as_needing_a_rebuild() {
        let codes = [(15, 4), (16, 900), (17, 40), (20, 3), (25, 2)];
        let (keys, unreadable) = beyond(&codes, 15);
        assert_eq!(keys, 945);
        assert_eq!(unreadable.len(), 4);
        assert_eq!(unreadable[0].code, 16);
        assert_eq!(unreadable[0].keys, 900);
        assert_eq!(unreadable[0].key_type, KeyType::Hash);
        assert_eq!(unreadable[0].encoding, "listpack");
        assert!(unreadable[0].rebuildable);
        // A hash with per-field expiry is past even this reader, so a rebuild is
        // not offered as a way through it.
        assert!(!unreadable[3].rebuildable);
    }

    #[test]
    fn a_file_the_destination_reads_whole_asks_for_no_rebuild() {
        assert_eq!(beyond(&[(15, 7)], 15).0, 0);
        assert!(beyond(&[(15, 7)], 15).1.is_empty());
    }
}
