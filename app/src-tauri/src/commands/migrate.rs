//! Copying keys from one live database into another.
//!
//! A walk is a `SCAN` cursor over the source and a `RESTORE` pipeline into the
//! destination, so it lasts as long as the keyspace does — far past any deadline
//! one command may hold. It therefore becomes a job in `runtime::migrate`, runs on
//! its own task, and reports itself through events.
//!
//! A walk is made from a task: the saved definition of both ends and the rules
//! between them. Every start makes a run under that task, recorded before the
//! first key is read and written again once it settles, so a history survives the
//! window — and says how the last night went the next morning.
//!
//! Only one side has to be allowed to write: a migration reads one database and
//! writes exactly one, so the destination's read-only flag is what stops a run,
//! not the source's. Both ends are settled before a single key is dumped — a
//! start that cannot open both sessions fails rather than half-running, and the
//! estimate is where the cost is looked at first.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use redis_core::{InfoSnapshot, MigrationOptions, MigrationTally, RedisSession};
use rediscat_sdk::{
    ErrorCode, IpcError, JobKind, JobRecord, JobStatus, MigrateRun, MigrateTask, MigrateTaskView,
    MigrationConflict, MigrationEstimate, MigrationMode, MigrationProgress, MigrationRequest,
    MigrationResult, RunStatus, StartedMigration, StoppedMigration,
};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use super::connection::{resolve_credentials, run_blocking, storage_error};
use super::value::ensure_db_session;
use crate::runtime::{KeyspaceRegistry, MAX_MIGRATIONS, MigrationRegistry, Route};
use crate::state::AppState;
use crate::storage::sqlite::ProfileStore;

/// Emitted while a walk works, throttled to [`EMIT_THROTTLE`].
pub const PROGRESS_EVENT: &str = "migrate://progress";
/// Emitted once when a walk can do no more: finished, stopped, or failed.
pub const SETTLED_EVENT: &str = "migrate://settled";

/// UI event cadence while a walk runs.
const EMIT_THROTTLE: Duration = Duration::from_millis(200);

/// The slowest run a request may ask for. Below this a migration is not
/// throttled, it is parked — and a parked walk holding two open sessions is worse
/// for both servers than a fast one that finishes and lets go.
const MIN_RATE: u32 = 10;

fn invalid(message: impl Into<String>) -> IpcError {
    IpcError::new(ErrorCode::InvalidConfig, message)
}

fn too_many_walks() -> IpcError {
    IpcError::new(
        ErrorCode::LimitExceeded,
        format!("too many migrations are already running ({MAX_MIGRATIONS})"),
    )
}

fn no_job(id: Uuid) -> IpcError {
    IpcError::new(
        ErrorCode::NotFound,
        format!(
            "no stopped migration {id} is waiting here; it resumed, was dropped, or its connection closed"
        ),
    )
}

fn no_task(id: Uuid) -> IpcError {
    IpcError::new(
        ErrorCode::NotFound,
        format!("no migration task {id} is saved here"),
    )
}

/// A plan runs once. What it did is its record in the task list; a second walk
/// from the same rules would be a second row for one decision, so the plan is
/// asked to be saved again instead.
fn already_run(id: Uuid) -> IpcError {
    IpcError::new(
        ErrorCode::InvalidConfig,
        format!("migration task {id} has already run; save a new plan to run it again"),
    )
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default()
}

/// An empty glob asks for the whole database, which is what a blank pattern
/// field means. Trimming keeps a pasted `" user:* "` from matching nothing.
fn normalize_glob(pattern: Option<String>) -> Option<String> {
    pattern
        .map(|pattern| pattern.trim().to_string())
        .filter(|pattern| !pattern.is_empty())
}

/// A limit of zero is the same unfinished thought as no limit at all: it means
/// "as many as there are", not "none".
fn normalize_limit(limit: Option<u64>) -> Option<u64> {
    limit.filter(|limit| *limit > 0)
}

fn to_options(request: &MigrationRequest) -> MigrationOptions {
    MigrationOptions {
        pattern: normalize_glob(request.pattern.clone()),
        mode: request.mode,
        conflict: request.conflict,
        keep_ttl: request.keep_ttl,
        keys_per_second: request.keys_per_second,
        verify: request.verify,
        limit: normalize_limit(request.limit),
        ..MigrationOptions::default()
    }
}

/// A migration reads one database and writes one, so the two ends have to be
/// places a walk can actually move keys between.
fn check_ends(request: &MigrationRequest) -> Result<(), IpcError> {
    // Over every database a run reads each one into the database of the same
    // number, so on a single server both ends are the same database whatever
    // numbers the form happens to carry.
    let same_database = request.source_id == request.target_id
        && (request.all_dbs || request.source_db == request.target_db);
    if same_database {
        return Err(invalid(
            "a migration needs two different databases; this one would read and write the same",
        ));
    }
    if request.source_id == request.target_id && request.conflict == MigrationConflict::Skip {
        return Err(invalid(
            "every name this run would read is already in the database it writes to, so skipping would move nothing; replace them or keep copies",
        ));
    }
    if request.keys_per_second > 0 && request.keys_per_second < MIN_RATE {
        return Err(invalid(format!(
            "a rate under {MIN_RATE} keys a second parks the walk rather than throttling it; use 0 to run as fast as the two servers allow"
        )));
    }
    Ok(())
}

/// One end of a walk, opened under the name the person knows it by.
///
/// A socket that times out says nothing about which instance it was, and a
/// start is the moment both ends matter most; naming the instance is what turns
/// "timed out" into something a reader can act on. Only the destination has to
/// be writable.
pub(crate) async fn open_end(
    state: &AppState,
    id: Uuid,
    db: u8,
    allow_write: bool,
) -> Result<RedisSession, IpcError> {
    let (profile, _) = resolve_credentials(state, id).await?;
    if profile.read_only && allow_write {
        return Err(IpcError::new(
            ErrorCode::ReadOnly,
            format!(
                "connection “{}” is in read-only mode; turn it off to write",
                profile.name
            ),
        ));
    }
    ensure_db_session(state, id, db).await.map_err(|error| {
        IpcError::new(
            error.code,
            format!(
                "connection “{}” (db {db}) could not be opened: {}",
                profile.name, error.message
            ),
        )
    })
}

/// The live sessions a walk needs, each named as it fails.
async fn sessions(
    state: &AppState,
    route: Route,
) -> Result<(RedisSession, RedisSession), IpcError> {
    let source = open_end(state, route.source, route.source_db, false).await?;
    let target = open_end(state, route.target, route.target_db, true).await?;
    Ok((source, target))
}

/// One database on each end: the unit a walk moves. A single-database run
/// pairs the task's two numbers; a run over every database pairs each number
/// with itself, so a key lands in the database it came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DbPair {
    source: u8,
    target: u8,
}

/// How many databases a connected server numbers.
fn databases_of(state: &AppState, id: Uuid, name: &str) -> Result<u8, IpcError> {
    let runtime = state.sessions.runtime(id).ok_or_else(|| {
        IpcError::new(
            ErrorCode::NotFound,
            format!("connection “{name}” is not open; connect it from the sidebar first"),
        )
    })?;
    Ok(runtime.databases.clamp(1, u16::from(u8::MAX)) as u8)
}

/// The database pairs a run over every database walks.
///
/// Both ends must number their databases the same way, since a key lands in the
/// database it came from. A target with fewer is refused rather than half
/// migrated: the missing numbers would be data the report still counts.
async fn db_pairs(state: &AppState, source: Uuid, target: Uuid) -> Result<Vec<DbPair>, IpcError> {
    let source_name = resolve_credentials(state, source).await?.0.name;
    let target_name = resolve_credentials(state, target).await?.0.name;
    let source_dbs = databases_of(state, source, &source_name)?;
    let target_dbs = databases_of(state, target, &target_name)?;
    if source_dbs != target_dbs {
        return Err(invalid(format!(
            "“{source_name}” numbers {source_dbs} databases but “{target_name}” numbers \
             {target_dbs}; make the two counts match, or migrate one database at a time"
        )));
    }
    Ok((0..source_dbs)
        .map(|db| DbPair {
            source: db,
            target: db,
        })
        .collect())
}

/// One end of a walk over every database: a socket of its own.
///
/// The registry keeps a session pinned to each browsed database and shares it
/// with the window, so pointing one at another database would move the window
/// with it. This session belongs to the walk, which is what lets `SELECT`
/// carry it from database to database.
pub(crate) async fn open_free_end(
    state: &AppState,
    id: Uuid,
    allow_write: bool,
) -> Result<RedisSession, IpcError> {
    let (profile, secrets) = resolve_credentials(state, id).await?;
    if profile.read_only && allow_write {
        return Err(IpcError::new(
            ErrorCode::ReadOnly,
            format!(
                "connection “{}” is in read-only mode; turn it off to write",
                profile.name
            ),
        ));
    }
    if !state.sessions.contains(id) {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            format!(
                "connection “{}” is not open; connect it from the sidebar first",
                profile.name
            ),
        ));
    }
    RedisSession::connect(&profile, &secrets)
        .await
        .map_err(|error| {
            let cause = error.to_ipc();
            IpcError::new(
                cause.code,
                format!(
                    "connection “{}” could not be opened: {}",
                    profile.name, cause.message
                ),
            )
        })
}

/// Point both ends at one database pair.
async fn switch_to(
    source: &mut RedisSession,
    target: &mut RedisSession,
    pair: DbPair,
) -> Result<(), IpcError> {
    source.select(pair.source).await.map_err(|error| {
        let cause = error.to_ipc();
        IpcError::new(
            cause.code,
            format!(
                "source db {} could not be selected: {}",
                pair.source, cause.message
            ),
        )
    })?;
    target.select(pair.target).await.map_err(|error| {
        let cause = error.to_ipc();
        IpcError::new(
            cause.code,
            format!(
                "target db {} could not be selected: {}",
                pair.target, cause.message
            ),
        )
    })
}

/// What a run would cost, before any of it is paid.
#[tauri::command]
pub async fn migrate_estimate(
    state: State<'_, AppState>,
    request: MigrationRequest,
) -> Result<MigrationEstimate, IpcError> {
    check_ends(&request)?;
    let options = to_options(&request);
    if request.all_dbs {
        return estimate_all(&state, &request, &options).await;
    }
    let (mut source, mut target) = sessions(&state, route_of(&request)).await?;
    source
        .estimate_migration(&mut target, &options)
        .await
        .map_err(|error| error.to_ipc())
}

/// What a walk over every database would cost: each database estimated on its
/// own and added up, since a server counts each one separately.
async fn estimate_all(
    state: &AppState,
    request: &MigrationRequest,
    options: &MigrationOptions,
) -> Result<MigrationEstimate, IpcError> {
    let pairs = db_pairs(state, request.source_id, request.target_id).await?;
    let mut source = open_free_end(state, request.source_id, false).await?;
    let mut target = open_free_end(state, request.target_id, true).await?;
    let mut whole = MigrationEstimate {
        keys: 0,
        bytes: 0,
        occupied: 0,
        sampled: 0,
        source_version: String::new(),
        target_version: String::new(),
    };
    // The limit is one run's whole, so each database is estimated without it
    // and the sum is held to it at the end.
    let step = MigrationOptions {
        limit: None,
        ..options.clone()
    };
    for pair in pairs {
        switch_to(&mut source, &mut target, pair).await?;
        let one = source
            .estimate_migration(&mut target, &step)
            .await
            .map_err(|error| error.to_ipc())?;
        whole.keys += one.keys;
        whole.bytes += one.bytes;
        whole.occupied += one.occupied;
        whole.sampled += one.sampled;
        whole.source_version = one.source_version;
        whole.target_version = one.target_version;
    }
    cap_estimate(&mut whole, options.limit);
    Ok(whole)
}

/// Hold an estimate to a limit that covers every database, scaling the sampled
/// figures down with the count.
fn cap_estimate(estimate: &mut MigrationEstimate, limit: Option<u64>) {
    let Some(limit) = limit else { return };
    let keys = estimate.keys;
    if keys <= limit {
        return;
    }
    let scale = |value: u64| value.saturating_mul(limit) / keys.max(1);
    estimate.bytes = scale(estimate.bytes);
    estimate.occupied = scale(estimate.occupied);
    estimate.keys = limit;
}

/// Which two databases a request moves keys between.
fn route_of(request: &MigrationRequest) -> Route {
    Route {
        source: request.source_id,
        source_db: request.source_db,
        target: request.target_id,
        target_db: request.target_db,
    }
}

/// Whether a walk can let the server copy each value itself.
///
/// Four things have to hold: the values may not be rebuilt element by element
/// (that path reads them by definition), both ends must be databases of one
/// running standalone instance (a `COPY` never leaves the server, and a cluster
/// keeps one keyspace and refuses `COPY … DB`), and that server must know
/// `COPY … DB`, which arrived in 6.2.
///
/// A ticked selection copied into another database asks the same question, so
/// the bulk path uses this too rather than keeping its own version.
pub(crate) async fn can_copy(
    source: &mut RedisSession,
    target: &mut RedisSession,
    route: Route,
    options: &MigrationOptions,
) -> bool {
    if options.mode != MigrationMode::Payload {
        return false;
    }
    if route.source != route.target {
        // Two connections may name one server, so the saved ids settle nothing:
        // only the server's own word for which instance answered can be trusted.
        let (Ok(left), Ok(right)) = (source.info(None).await, target.info(None).await) else {
            return false;
        };
        if left.redis_mode() == Some("cluster") || right.redis_mode() == Some("cluster") {
            return false;
        }
        let (Some(left_id), Some(right_id)) =
            (instance_fingerprint(&left), instance_fingerprint(&right))
        else {
            return false;
        };
        return left_id == right_id && supports_copy(left.server_version().unwrap_or_default());
    }
    let Ok(info) = source.info(Some("server")).await else {
        return false;
    };
    let standalone = info.redis_mode() != Some("cluster");
    standalone && supports_copy(info.server_version().unwrap_or_default())
}

/// What a server says about which running instance answered.
///
/// `run_id` is the direct answer (7.0+); an older server's replication id is the
/// same string on every connection to it, which is enough to recognize two
/// saved connections that reach one instance.
fn instance_fingerprint(info: &InfoSnapshot) -> Option<String> {
    info.get("server", "run_id")
        .or_else(|| info.get("Server", "run_id"))
        .or_else(|| info.get("replication", "master_replid"))
        .or_else(|| info.get("Replication", "master_replid"))
        .map(str::to_string)
}

/// Whether this server knows `COPY … DB`, which arrived in 6.2.
fn supports_copy(version: &str) -> bool {
    let mut parts = version.split('.');
    let major: u32 = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    let minor: u32 = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    (major, minor) >= (6, 2)
}

/// Run a saved task. Answers with the handle progress arrives under and the
/// count the run intends to read.
///
/// The rules come from the task rather than from the caller, so what a run did
/// and what its record says it was asked to do cannot drift apart. The run is
/// recorded before the first key is read: a walk whose window is closed
/// midway still leaves a row saying it was under way.
#[tauri::command]
pub async fn migrate_start(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: Uuid,
    expected_keys: u64,
) -> Result<StartedMigration, IpcError> {
    crate::license::ensure_concurrency(
        &state.license,
        |limits| limits.max_migrate_jobs,
        state.migrate.count(),
    )?;
    let profiles = Arc::clone(&state.profiles);
    let task = run_blocking(move || profiles.get_migrate_task(task_id).map_err(storage_error))
        .await?
        .ok_or_else(|| no_task(task_id))?;
    let request = task.request(expected_keys);
    let limits = state.license.info().limits;
    if !rediscat_sdk::EditionLimits::within(limits.migrate_rate, request.keys_per_second as u64) {
        return Err(IpcError::new(
            ErrorCode::LicenseRequired,
            "the migration rate exceeds the basic edition limit",
        ));
    }
    if !rediscat_sdk::EditionLimits::within(limits.migrate_keys, request.limit.unwrap_or(u64::MAX))
    {
        return Err(IpcError::new(
            ErrorCode::LicenseRequired,
            "the migration size exceeds the basic edition limit",
        ));
    }
    // One run per plan: the run it already made is its record in the task list.
    let spent = {
        let profiles = Arc::clone(&state.profiles);
        run_blocking(move || profiles.migrate_runs(task_id).map_err(storage_error)).await?
    };
    if !spent.is_empty() {
        return Err(already_run(task_id));
    }
    check_ends(&request)?;
    let options = to_options(&request);
    let route = route_of(&request);
    let all_dbs = request.all_dbs;
    let pairs = if all_dbs {
        db_pairs(&state, route.source, route.target).await?
    } else {
        vec![DbPair {
            source: route.source_db,
            target: route.target_db,
        }]
    };
    let (mut source, mut target) = if all_dbs {
        let source = open_free_end(&state, route.source, false).await?;
        let target = open_free_end(&state, route.target, true).await?;
        (source, target)
    } else {
        sessions(&state, route).await?
    };
    let limit = normalize_limit(request.limit);
    let total = if all_dbs {
        resolve_total_all(request.expected_keys, limit, &mut source, &pairs).await
    } else {
        resolve_total(request.expected_keys, limit, &mut source).await
    }
    .map_err(|error| error.to_ipc())?;
    // A walk between two databases of one instance can let the server duplicate
    // the values itself: that is the difference between a run limited by round
    // trips and one limited by the link.
    let copy = can_copy(&mut source, &mut target, route, &options).await;
    let (job, stopped) = state
        .migrate
        .begin(route, Some(task.id), options.clone(), 0, total)
        .map_err(|_| too_many_walks())?;
    let run = MigrateRun::starting(job, task.id, total, None, now_millis());
    // The task centre keeps its own row beside the run, under the same id, so a
    // walk that stopped partway reads the same from either page.
    let row = JobRecord::starting(
        job,
        JobKind::Migrate,
        route.source,
        route.source_db,
        total,
        now_millis(),
    )
    .with_title(task.name.clone())
    .towards(route.target, route.target_db);
    if let Err(error) = record_run(&state.profiles, &run).await {
        // Nothing has moved yet, so a run nobody can write down is refused
        // before it starts rather than left out of its own history.
        state.migrate.abandon(job);
        return Err(error);
    }
    super::jobs::begin(state.profiles.as_ref(), &row);
    spawn_walk(
        app,
        Walk {
            job,
            task_id: Some(task.id),
            route,
            source,
            target,
            pairs,
            reselect: all_dbs,
            copy,
            stopped,
            options,
            total,
            resume: 0,
            run: Some(run),
            row: Some(row),
        },
        Arc::clone(&state.migrate),
        Arc::clone(&state.keyspaces),
        Arc::clone(&state.profiles),
    );
    Ok(StartedMigration { job, total })
}

/// Write a run down before its walk starts. A failure here is worth failing the
/// start over: a run the history cannot name is a run nobody can audit.
async fn record_run(profiles: &Arc<ProfileStore>, run: &MigrateRun) -> Result<(), IpcError> {
    let profiles = Arc::clone(profiles);
    let run = run.clone();
    run_blocking(move || profiles.start_migrate_run(&run).map_err(storage_error)).await
}

/// The whole a walk reports against: a limit first, then the agreed estimate,
/// then the source's own size for a whole database. A glob with no estimate is
/// deliberately left without one, which the progress line reports by count.
async fn resolve_total(
    expected: u64,
    limit: Option<u64>,
    source: &mut RedisSession,
) -> Result<u64, redis_core::CoreError> {
    if let Some(limit) = limit {
        return Ok(limit);
    }
    if expected > 0 {
        return Ok(expected);
    }
    source.dbsize().await
}

/// The whole an every-database walk reports against: the limit first, then the
/// agreed estimate, then the sum of what each database holds.
async fn resolve_total_all(
    expected: u64,
    limit: Option<u64>,
    source: &mut RedisSession,
    pairs: &[DbPair],
) -> Result<u64, redis_core::CoreError> {
    if let Some(limit) = limit {
        return Ok(limit);
    }
    if expected > 0 {
        return Ok(expected);
    }
    let mut total = 0;
    for pair in pairs {
        source.select(pair.source).await?;
        total += source.dbsize().await?;
    }
    Ok(total)
}

/// A stopped walk's cursor taken up again, under the rules it was started with.
/// The resumed run is a run of its own, under the same task, saying which run
/// it picked up from.
#[tauri::command]
pub async fn migrate_resume(
    app: AppHandle,
    state: State<'_, AppState>,
    job: Uuid,
) -> Result<StartedMigration, IpcError> {
    crate::license::ensure_capability(
        &state.license,
        rediscat_sdk::EditionCapability::BatchManagement,
    )?;
    let Some(pending) = state.migrate.take_resumable(job) else {
        return Err(no_job(job));
    };
    let (mut source, mut target) = match sessions(&state, pending.route).await {
        Ok(ends) => ends,
        Err(error) => {
            // The offer goes with the failure: a cursor nobody can open both
            // ends for is not an offer, it is a lie about a run.
            state.migrate.discard(job);
            return Err(error);
        }
    };
    let copy = can_copy(&mut source, &mut target, pending.route, &pending.options).await;
    let (next, stopped) = state
        .migrate
        .begin(
            pending.route,
            pending.task_id,
            pending.options.clone(),
            pending.cursor,
            pending.total,
        )
        .map_err(|_| too_many_walks())?;
    let total = pending.total;
    let run = pending
        .task_id
        .map(|task_id| MigrateRun::starting(next, task_id, total, Some(job), now_millis()));
    // A resumed run is a row of its own as well: what it moves belongs to it,
    // and what the walk it picked up had done belongs to that one.
    let title = match pending.task_id {
        Some(task_id) => {
            let profiles = Arc::clone(&state.profiles);
            run_blocking(move || profiles.get_migrate_task(task_id).map_err(storage_error))
                .await?
                .map(|task| task.name)
        }
        None => None,
    };
    let row = title.map(|name| {
        JobRecord::starting(
            next,
            JobKind::Migrate,
            pending.route.source,
            pending.route.source_db,
            total,
            now_millis(),
        )
        .with_title(name)
        .towards(pending.route.target, pending.route.target_db)
    });
    if let Some(run) = &run
        && let Err(error) = record_run(&state.profiles, run).await
    {
        state.migrate.abandon(next);
        return Err(error);
    }
    if let Some(row) = &row {
        super::jobs::begin(state.profiles.as_ref(), row);
    }
    spawn_walk(
        app,
        Walk {
            job: next,
            task_id: pending.task_id,
            route: pending.route,
            source,
            target,
            pairs: vec![DbPair {
                source: pending.route.source_db,
                target: pending.route.target_db,
            }],
            reselect: false,
            copy,
            stopped,
            options: pending.options,
            total,
            resume: pending.cursor,
            run,
            row,
        },
        Arc::clone(&state.migrate),
        Arc::clone(&state.keyspaces),
        Arc::clone(&state.profiles),
    );
    Ok(StartedMigration { job: next, total })
}

/// The stopped walks this app is holding an offer to resume.
#[tauri::command]
pub async fn migrate_stopped(
    state: State<'_, AppState>,
) -> Result<Vec<StoppedMigration>, IpcError> {
    Ok(state
        .migrate
        .stopped()
        .into_iter()
        .map(|offer| StoppedMigration {
            job: offer.id,
            source_id: offer.route.source,
            source_db: offer.route.source_db,
            target_id: offer.route.target,
            target_db: offer.route.target_db,
            pattern: offer.pattern,
            conflict: offer.conflict,
            keep_ttl: offer.keep_ttl,
            total: offer.total,
            cursor: offer.cursor,
        })
        .collect())
}

/// Ask a walk to stop between two chunks.
#[tauri::command]
pub async fn migrate_cancel(state: State<'_, AppState>, job: Uuid) -> Result<bool, IpcError> {
    crate::license::ensure_capability(
        &state.license,
        rediscat_sdk::EditionCapability::BatchManagement,
    )?;
    Ok(state.migrate.request_cancel(job))
}

/// Withdraw a stopped walk's cursor without resuming it. What already moved
/// stays where it moved: a migration never takes anything back.
#[tauri::command]
pub async fn migrate_discard(state: State<'_, AppState>, job: Uuid) -> Result<bool, IpcError> {
    crate::license::ensure_capability(
        &state.license,
        rediscat_sdk::EditionCapability::BatchManagement,
    )?;
    if state.migrate.discard(job) {
        Ok(true)
    } else {
        Err(no_job(job))
    }
}

/// The saved tasks, each beside the run it made last — which is what the list
/// shows as its state.
#[tauri::command]
pub async fn migrate_tasks(state: State<'_, AppState>) -> Result<Vec<MigrateTaskView>, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.migrate_tasks().map_err(storage_error)).await
}

/// Save a task: insert when its id is nil, update when it is one that exists.
#[tauri::command]
pub async fn migrate_task_save(
    state: State<'_, AppState>,
    task: MigrateTask,
) -> Result<MigrateTask, IpcError> {
    crate::license::ensure_capability(
        &state.license,
        rediscat_sdk::EditionCapability::BatchManagement,
    )?;
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.save_migrate_task(&task).map_err(storage_error)).await
}

/// Drop a task and the runs it recorded.
#[tauri::command]
pub async fn migrate_task_delete(state: State<'_, AppState>, id: Uuid) -> Result<bool, IpcError> {
    crate::license::ensure_capability(
        &state.license,
        rediscat_sdk::EditionCapability::BatchManagement,
    )?;
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.delete_migrate_task(id).map_err(storage_error)).await?;
    Ok(true)
}

/// One task's runs, newest first.
#[tauri::command]
pub async fn migrate_runs(
    state: State<'_, AppState>,
    task_id: Uuid,
) -> Result<Vec<MigrateRun>, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.migrate_runs(task_id).map_err(storage_error)).await
}

/// One walk's whole working set, moved onto the task that drives it.
struct Walk {
    job: Uuid,
    /// The saved task the run belongs to, echoed on every event that names it.
    task_id: Option<Uuid>,
    route: Route,
    source: RedisSession,
    target: RedisSession,
    /// The databases this walk moves, in the order it moves them: one pair for
    /// a single-database task, one pair per database for a run over all of them.
    pairs: Vec<DbPair>,
    /// Whether both sessions must be pointed at each pair first. That is the
    /// case exactly when the walk moves more than the pair they opened on.
    reselect: bool,
    /// Whether the server can duplicate each value itself. A walk between two
    /// databases of one instance is a `COPY`, which never puts a payload on the
    /// wire; anything else stays a dump-and-restore walk.
    copy: bool,
    stopped: Arc<AtomicBool>,
    options: MigrationOptions,
    total: u64,
    /// The cursor this run starts from: zero for a first walk, the stopped one
    /// for a resume.
    resume: u64,
    /// The record this run writes its figures to, when it was started as one.
    run: Option<MigrateRun>,
    /// The task centre's row for the same run. Both carry the run's id, so the
    /// list and the migration history can never name different work.
    row: Option<JobRecord>,
}

/// Drive one walk to its end, its cancellation, or its failure, then write the
/// settled figures over the run it began as.
fn spawn_walk(
    app: AppHandle,
    walk: Walk,
    registry: Arc<MigrationRegistry>,
    keyspaces: Arc<KeyspaceRegistry>,
    profiles: Arc<ProfileStore>,
) {
    tauri::async_runtime::spawn(async move {
        let Walk {
            job,
            task_id,
            route,
            mut source,
            mut target,
            pairs,
            reselect,
            copy,
            stopped,
            options,
            total,
            resume,
            run,
            row,
        } = walk;
        let mut last_emit = Instant::now();
        // The run's whole: every database folded in as it finishes, so a walk
        // over sixteen of them reports one set of figures rather than sixteen.
        let mut whole = MigrationTally::default();
        // A limit covers the run, not each database: what one database leaves
        // unused is what the next one may still move.
        let mut budget = options.limit;
        let mut failure: Option<String> = None;
        let mut finished = true;
        for (index, pair) in pairs.iter().enumerate() {
            if stopped.load(Ordering::Relaxed) {
                whole.cancelled = true;
                finished = false;
                break;
            }
            if reselect && let Err(error) = switch_to(&mut source, &mut target, *pair).await {
                failure = Some(error.message);
                finished = false;
                break;
            }
            let step = MigrationOptions {
                limit: budget,
                ..options.clone()
            };
            let last = index + 1 == pairs.len();
            let start = if reselect { 0 } else { resume };
            let outcome = if copy {
                source
                    .copy_to_db(&mut target, pair.target, &step, start, &stopped, |tally| {
                        if !reselect {
                            registry.report_cursor(job, tally.cursor);
                        }
                        if last_emit.elapsed() >= EMIT_THROTTLE {
                            last_emit = Instant::now();
                            let seen = running(&whole, tally, last);
                            emit_progress(&app, job, task_id, &seen, total);
                        }
                    })
                    .await
            } else {
                source
                    .migrate(&mut target, &step, start, &stopped, |tally| {
                        if !reselect {
                            registry.report_cursor(job, tally.cursor);
                        }
                        if last_emit.elapsed() >= EMIT_THROTTLE {
                            last_emit = Instant::now();
                            let seen = running(&whole, tally, last);
                            emit_progress(&app, job, task_id, &seen, total);
                        }
                    })
                    .await
            };
            match outcome {
                Ok(tally) => {
                    budget = budget.map(|left| left.saturating_sub(tally.scanned));
                    let limited = tally.limited;
                    whole.absorb(&tally);
                    if limited {
                        finished = false;
                        break;
                    }
                    if budget == Some(0) {
                        finished = last;
                        break;
                    }
                }
                Err(error) => {
                    // A failed walk has no tally to give, but the cursors it
                    // reported along the way say where it stopped.
                    whole.cursor = registry.cursor_of(job);
                    failure = Some(if reselect {
                        format!("db {}: {error}", pair.source)
                    } else {
                        error.to_string()
                    });
                    finished = false;
                    break;
                }
            }
        }
        whole.done = finished && failure.is_none() && !whole.cancelled && !whole.limited;
        if !reselect {
            registry.report_cursor(job, whole.cursor);
        }
        // The last word is the tally itself, so a run quicker than the cadence
        // still says what it did.
        emit_progress(&app, job, task_id, &whole, total);
        // A cursor points into one database's numbering, so only a walk that
        // stayed in one database can offer to pick it up again.
        let settled = emit_settled(&app, job, task_id, &whole, total, failure, !reselect);
        if let Some(mut run) = run {
            run.settled_by(&settled, now_millis());
            if let Err(error) = profiles.finish_migrate_run(&run) {
                // The keys moved; only the record of them failed to. That is
                // worth a line in the log, not a second failure over the first.
                tracing::warn!(%error, %job, "migration run could not be recorded");
            }
        }
        // The destination gained keys its browsed index never saw. Dropping those
        // databases' indexes makes the next browse rebuild them rather than show
        // a count short by everything that just landed.
        for pair in &pairs {
            keyspaces.reset_db(route.target, pair.target);
        }
        registry.finish(job);
        registry.settle(job);
        // The task centre's row takes the same figures the run was given, and
        // the same verdict, so the two pages cannot disagree about one walk.
        if let Some(mut row) = row {
            let verdict = RunStatus::settled(
                settled.error.as_deref(),
                settled.done,
                settled.cancelled,
                settled.cursor,
                settled.failed > 0,
                !settled.conflicts.is_empty(),
            );
            row.status = match verdict {
                RunStatus::Error => JobStatus::Failed,
                RunStatus::Stopped => JobStatus::Paused,
                RunStatus::Cancelled => JobStatus::Cancelled,
                _ => JobStatus::Succeeded,
            };
            row.total = settled.total;
            row.done = settled.scanned;
            row.affected = settled.moved;
            row.failed = settled.failed;
            row.bytes = settled.bytes;
            row.conflicts = settled.conflicts.clone();
            row.failures = settled.failures.clone();
            row.failures_truncated = settled.failures_truncated;
            row.error = settled.error.clone();
            row.resumable = settled.resumable;
            row.updated_at = now_millis();
            row.finished_at = Some(row.updated_at);
            super::jobs::settle(&profiles, &row);
        }
    });
}

/// The run so far with one database's work folded in, for the progress line.
/// The named complaints are left out: they belong to the closing result, not to
/// a line that redraws several times a second.
fn running(whole: &MigrationTally, part: &MigrationTally, last: bool) -> MigrationTally {
    MigrationTally {
        scanned: whole.scanned + part.scanned,
        dumped: whole.dumped + part.dumped,
        moved: whole.moved + part.moved,
        skipped: whole.skipped + part.skipped,
        failed: whole.failed + part.failed,
        bytes: whole.bytes + part.bytes,
        current: part.current.clone(),
        done: last && part.done,
        cancelled: whole.cancelled || part.cancelled,
        limited: whole.limited || part.limited,
        ..MigrationTally::default()
    }
}

fn emit_progress(
    app: &AppHandle,
    job: Uuid,
    task_id: Option<Uuid>,
    tally: &MigrationTally,
    total: u64,
) {
    // The record moves with the walk, so a list reading the table sees the same
    // figures the panel was told instead of a row that waits for the end.
    let state = app.state::<AppState>();
    if let Err(error) = state
        .profiles
        .progress_job(job, tally.scanned, tally.moved, total)
    {
        tracing::warn!(%error, %job, "job progress could not be listed");
    }
    let event = MigrationProgress {
        job,
        task_id,
        total,
        scanned: tally.scanned,
        moved: tally.moved,
        skipped: tally.skipped,
        failed: tally.failed,
        bytes: tally.bytes,
        current: tally.current.clone(),
        done: tally.done,
        cancelled: tally.cancelled,
    };
    if let Err(error) = app.emit(PROGRESS_EVENT, event) {
        tracing::warn!(%error, "migration progress listener unavailable");
    }
}

/// Post the closing line and answer with the event that was posted, so the run
/// record is written from the same figures the panel showed.
fn emit_settled(
    app: &AppHandle,
    job: Uuid,
    task_id: Option<Uuid>,
    tally: &MigrationTally,
    total: u64,
    error: Option<String>,
    can_resume: bool,
) -> MigrationResult {
    let resumable = can_resume && !tally.done && tally.cursor != 0;
    let event = MigrationResult {
        job,
        task_id,
        total,
        scanned: tally.scanned,
        moved: tally.moved,
        skipped: tally.skipped,
        failed: tally.failed,
        bytes: tally.bytes,
        conflicts: tally.conflicts.clone(),
        failures: tally.failures.clone(),
        failures_truncated: tally.failures_truncated,
        done: tally.done,
        cancelled: tally.cancelled,
        cursor: tally.cursor,
        resumable,
        error,
    };
    if let Err(emitted) = app.emit(SETTLED_EVENT, event.clone()) {
        tracing::warn!(%emitted, "migration result listener unavailable");
    }
    event
}

#[cfg(test)]
mod tests {
    use super::*;
    use rediscat_sdk::MigrationMode;

    fn request(source_db: u8, target_db: u8) -> MigrationRequest {
        MigrationRequest {
            source_id: Uuid::new_v4(),
            source_db,
            target_id: Uuid::new_v4(),
            target_db,
            pattern: None,
            conflict: MigrationConflict::Skip,
            mode: MigrationMode::Payload,
            keep_ttl: true,
            keys_per_second: 2_000,
            verify: true,
            limit: None,
            all_dbs: false,
            expected_keys: 0,
        }
    }

    #[test]
    fn a_blank_glob_is_the_whole_database() {
        assert_eq!(normalize_glob(None), None);
        assert_eq!(normalize_glob(Some("   ".into())), None);
        assert_eq!(
            normalize_glob(Some(" user:* ".into())),
            Some("user:*".into())
        );
    }

    #[test]
    fn a_limit_of_zero_is_no_limit() {
        assert_eq!(normalize_limit(Some(0)), None);
        assert_eq!(normalize_limit(Some(500)), Some(500));
        assert_eq!(normalize_limit(None), None);
    }

    #[test]
    fn the_request_rules_become_the_walk_options() {
        let mut one = request(0, 1);
        one.pattern = Some(" log:* ".into());
        one.limit = Some(0);
        one.keys_per_second = 0;
        one.conflict = MigrationConflict::Suffix;
        one.mode = MigrationMode::Rebuild;
        one.keep_ttl = false;
        one.verify = false;
        let options = to_options(&one);
        assert_eq!(options.pattern.as_deref(), Some("log:*"));
        assert_eq!(options.mode, MigrationMode::Rebuild);
        assert_eq!(options.limit, None, "a zero limit is no limit");
        assert_eq!(options.conflict, MigrationConflict::Suffix);
        assert!(!options.keep_ttl);
        assert!(!options.verify);
        assert_eq!(options.keys_per_second, 0);
        assert_eq!(
            options.scan_count,
            redis_core::SCAN_COUNT,
            "the walk walks at its own pace"
        );
    }

    #[test]
    fn the_request_ends_become_the_walk_route() {
        let one = request(2, 9);
        let route = route_of(&one);
        assert_eq!(route.source, one.source_id);
        assert_eq!(route.source_db, 2);
        assert_eq!(route.target, one.target_id);
        assert_eq!(route.target_db, 9);
    }

    #[test]
    fn copy_is_only_taken_where_the_command_exists() {
        assert!(supports_copy("6.2.0"));
        assert!(supports_copy("7.4.2"));
        assert!(!supports_copy("6.0.20"));
        assert!(!supports_copy("5.0.14"));
        assert!(!supports_copy(""));
    }

    #[test]
    fn two_names_for_one_instance_are_recognized_by_what_the_server_says() {
        let modern = InfoSnapshot::parse("# Server\r\nredis_version:7.2.4\r\nrun_id:abc\r\n");
        let older = InfoSnapshot::parse(
            "# Replication\r\nmaster_replid:abc\r\n# Server\r\nredis_version:6.0.20\r\n",
        );
        assert_eq!(instance_fingerprint(&modern).as_deref(), Some("abc"));
        assert_eq!(instance_fingerprint(&older).as_deref(), Some("abc"));

        let stranger = InfoSnapshot::parse("# Server\r\nredis_version:6.0.20\r\nrun_id:def\r\n");
        assert_ne!(
            instance_fingerprint(&modern),
            instance_fingerprint(&stranger)
        );
        assert_eq!(instance_fingerprint(&InfoSnapshot::parse("")), None);
    }

    #[test]
    fn one_database_cannot_migrate_into_itself() {
        let id = Uuid::new_v4();
        let same = MigrationRequest {
            source_id: id,
            target_id: id,
            ..request(3, 3)
        };
        assert!(check_ends(&same).is_err());
        let other_db = MigrationRequest {
            source_id: id,
            target_id: id,
            ..request(3, 5)
        };
        assert!(
            check_ends(&other_db).is_err(),
            "skipping across two databases on one server moves nothing",
        );
        let replacing = MigrationRequest {
            conflict: MigrationConflict::Replace,
            ..other_db
        };
        assert!(
            check_ends(&replacing).is_ok(),
            "replace can move within a server"
        );
    }

    #[test]
    fn two_connections_are_always_two_ends() {
        assert!(
            check_ends(&request(0, 0)).is_ok(),
            "different servers, same db number"
        );
    }

    #[test]
    fn every_database_of_one_server_reads_what_it_writes() {
        let id = Uuid::new_v4();
        let all = MigrationRequest {
            source_id: id,
            target_id: id,
            all_dbs: true,
            ..request(0, 3)
        };
        assert!(
            check_ends(&all).is_err(),
            "all databases on one server is each database into itself"
        );
    }

    #[test]
    fn a_limit_over_every_database_scales_the_estimate() {
        let mut estimate = MigrationEstimate {
            keys: 1_000,
            bytes: 5_000,
            occupied: 100,
            sampled: 100,
            source_version: "7.2.4".into(),
            target_version: "7.2.4".into(),
        };
        cap_estimate(&mut estimate, Some(200));
        assert_eq!(estimate.keys, 200);
        assert_eq!(estimate.bytes, 1_000, "the sample is scaled with the count");
        assert_eq!(estimate.occupied, 20);

        cap_estimate(&mut estimate, None);
        assert_eq!(estimate.keys, 200, "no limit leaves the estimate alone");
        cap_estimate(&mut estimate, Some(5_000));
        assert_eq!(
            estimate.keys, 200,
            "a limit above the count changes nothing"
        );
    }

    #[test]
    fn a_parked_rate_is_refused_and_zero_is_allowed() {
        for rate in [1, 5, 9] {
            let crawl = MigrationRequest {
                keys_per_second: rate,
                ..request(0, 1)
            };
            assert!(
                check_ends(&crawl).is_err(),
                "{rate} a second is a park, not a throttle"
            );
        }
        for rate in [0, MIN_RATE, MIN_RATE + 1] {
            let walk = MigrationRequest {
                keys_per_second: rate,
                ..request(0, 1)
            };
            assert!(check_ends(&walk).is_ok(), "{rate} should be accepted");
        }
    }

    #[test]
    fn a_walk_that_did_not_finish_and_left_a_cursor_is_worth_resuming() {
        let settled = MigrationResult {
            job: Uuid::nil(),
            total: 30,
            done: false,
            cancelled: true,
            cursor: 4_096,
            resumable: true,
            ..MigrationResult::default()
        };
        let wire = serde_json::to_string(&settled).unwrap_or_default();
        for name in ["\"resumable\":true", "\"cursor\":4096", "\"total\":30"] {
            assert!(wire.contains(name), "{wire} is missing {name}");
        }
    }
}
