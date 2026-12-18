//! Moving keys from one live database to another with `DUMP` and `RESTORE`.
//!
//! A payload is carried byte for byte, so the copy keeps the encoding the source
//! had chosen and nothing has to be understood in between. That is also the
//! risk: `RESTORE` refuses a payload newer than the server reading it, so the
//! keys it turned away are named in the tally rather than left to be counted up
//! later. A destination too old for the payload is served by `MigrationMode::Rebuild`
//! instead, which reads the value and writes it back element by element.
//!
//! The walk is a `SCAN` cursor, which is what makes resuming possible: a run
//! reports the cursor it reached and a later run starts from it. Whether that
//! re-copies a key is the conflict policy's business — `Skip` leaves the copy
//! alone, `Replace` writes the same bytes over it — so a resume never has to
//! remember every name it already moved.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use rediscat_sdk::{
    KeyType, MigrationConflict, MigrationEstimate, MigrationFailure, MigrationMode,
};

use crate::rebuild::RebuildJob;
use crate::server::value_to_i64;
use crate::{CoreError, KeyDump, RedisSession};

/// Names per pipelined `EXISTS` batch — one reply each, so a batch can be wide.
const EXISTS_CHUNK: usize = 500;

/// Keys read per `SCAN` round trip. Big enough that a walk of a hundred
/// thousand keys is a hundred round trips, small enough that one reply never
/// has to hold a million names.
pub const SCAN_COUNT: u64 = 1_000;

/// Keys per `DUMP` and `RESTORE` pipeline. A chunk is held in memory whole —
/// payload and all — so this stays modest even where a server would take more:
/// two hundred ordinary values is a few megabytes, while a walk that paid two
/// round trips per fifty keys spent most of its time on the wire.
pub const MIGRATE_CHUNK: usize = 200;

/// Rebuild slices that may be in flight at once. Each slice already pipelines
/// its keys, so a handful is enough to overlap the source and destination links
/// without piling work onto either server.
const REBUILD_CONCURRENCY: usize = 4;

/// Keys per second by default. Migrating should not be the loudest thing on a
/// production server, and 2 000 keys a second is still a million keys an hour.
pub const DEFAULT_RATE: u32 = 2_000;

/// How far apart the two sides may report a remaining ttl before the copy is
/// called wrong. Restoring a chunk takes wall-clock time, and the countdown
/// does not stop while it does.
pub const TTL_TOLERANCE_MS: i64 = 2_000;

/// Suffix a copy takes when the original name is in the way.
pub const COPY_SUFFIX: &str = "-copy";

/// How many refused keys are named in a tally. A run that fails ten thousand
/// keys has a server-side problem, not a per-key one, and the first few hundred
/// say as much as the rest.
pub const MAX_FAILURES: usize = 200;

/// How many occupied names are kept for the report.
pub const MAX_CONFLICTS: usize = 200;

/// Keys an estimate reads values for. The count of keys is walked exactly,
/// but their sizes are scaled from this sample — dumping a whole database to
/// decide whether to dump it is the thing an estimate exists to avoid.
pub const SAMPLE_KEYS: usize = 100;

/// How a run should walk the source and treat the destination.
#[derive(Debug, Clone)]
pub struct MigrationOptions {
    /// Server-side glob, or `None` for the whole database.
    pub pattern: Option<String>,
    /// How each key crosses: as its payload, or rebuilt from its elements.
    pub mode: MigrationMode,
    pub scan_count: u64,
    pub chunk: usize,
    pub conflict: MigrationConflict,
    /// Carry the source's expiry over. Without it every key arrives fresh.
    pub keep_ttl: bool,
    /// Keys per second, `0` for as fast as the two servers allow.
    pub keys_per_second: u32,
    /// Ask the destination what it made of each key, and report what differs.
    pub verify: bool,
    /// Stop once this many keys have been read off the source.
    pub limit: Option<u64>,
}

impl Default for MigrationOptions {
    fn default() -> Self {
        Self {
            pattern: None,
            mode: MigrationMode::Payload,
            scan_count: SCAN_COUNT,
            chunk: MIGRATE_CHUNK,
            conflict: MigrationConflict::Skip,
            keep_ttl: true,
            keys_per_second: DEFAULT_RATE,
            verify: true,
            limit: None,
        }
    }
}

/// One key on its way to the destination, and the name it came from.
///
/// The two names differ only under `Suffix`. Keeping the original is what lets
/// a check compare the copy against the right source record instead of guessing
/// from a name prefix.
#[derive(Debug, Clone)]
pub struct KeyCopy {
    pub dump: KeyDump,
    pub from: String,
}

/// What one chunk of source keys should do at the destination.
#[derive(Debug, Default)]
pub struct ChunkPlan {
    /// Payloads to hand over, each under the name it will land on.
    pub copies: Vec<KeyCopy>,
    /// Names the destination was told to keep its hands off.
    pub conflicts: Vec<String>,
}

/// How far a run has come, reported after every chunk.
#[derive(Debug, Clone, Default)]
pub struct MigrationTally {
    /// Names the walk read off the source.
    pub scanned: u64,
    /// Keys the source handed over, which is also what the rate is counted in.
    /// A key that expired mid-flight is asked for and not given, so this can
    /// trail `scanned`.
    pub dumped: u64,
    /// Keys the destination accepted.
    pub moved: u64,
    /// Names left alone because the destination held them.
    pub skipped: u64,
    /// Keys refused by the server, or checked and found different.
    pub failed: u64,
    /// Payload bytes carried across, so a slow link can be told from a stall.
    pub bytes: u64,
    /// The key the run was working on when it last reported.
    pub current: String,
    /// The cursor to resume from. With `done` false, a non-zero cursor says the
    /// walk stopped early; a zero one says it never got past its first round trip.
    pub cursor: u64,
    /// The walk came back around to the start of the keyspace.
    pub done: bool,
    /// Asked to stop between two chunks.
    pub cancelled: bool,
    /// Stopped at `limit` while the cursor was still open.
    pub limited: bool,
    /// Occupied names, up to `MAX_CONFLICTS`.
    pub conflicts: Vec<String>,
    /// What could not be moved, up to `MAX_FAILURES`.
    pub failures: Vec<MigrationFailure>,
    /// Whether `failures` gave up before it ran out of reasons.
    pub failures_truncated: bool,
}

impl MigrationTally {
    /// Record one key that did not make it, holding the list inside its bound.
    pub fn note_failure(&mut self, key: &str, reason: impl Into<String>) {
        self.failed += 1;
        if self.failures.len() >= MAX_FAILURES {
            self.failures_truncated = true;
            return;
        }
        self.failures.push(MigrationFailure {
            key: key.to_string(),
            reason: reason.into(),
        });
    }

    /// Record a name the destination was left holding.
    pub fn note_conflict(&mut self, key: &str) {
        self.skipped += 1;
        if self.conflicts.len() < MAX_CONFLICTS {
            self.conflicts.push(key.to_string());
        }
    }

    /// Fold another database's tally into this one, which is how a run over
    /// every database reports as a single whole.
    ///
    /// The counts add up without a bound; only the named complaints stop at
    /// theirs, so a report of sixteen databases says as much as one of one.
    /// `done` is left to the caller: it is the whole run's word, not a
    /// database's.
    pub fn absorb(&mut self, part: &MigrationTally) {
        self.scanned += part.scanned;
        self.dumped += part.dumped;
        self.moved += part.moved;
        self.skipped += part.skipped;
        self.failed += part.failed;
        self.bytes += part.bytes;
        self.cursor = part.cursor;
        if !part.current.is_empty() {
            self.current = part.current.clone();
        }
        self.cancelled |= part.cancelled;
        self.limited |= part.limited;
        for name in &part.conflicts {
            if self.conflicts.len() >= MAX_CONFLICTS {
                break;
            }
            self.conflicts.push(name.clone());
        }
        for failure in &part.failures {
            if self.failures.len() >= MAX_FAILURES {
                self.failures_truncated = true;
                break;
            }
            self.failures.push(failure.clone());
        }
        self.failures_truncated |= part.failures_truncated;
    }
}

/// The second name a copy takes when the original is in the way.
pub fn copy_name(key: &str, taken: &HashSet<String>) -> String {
    let first = format!("{key}{COPY_SUFFIX}");
    if !taken.contains(&first) {
        return first;
    }
    let mut nth = 2u32;
    loop {
        let candidate = format!("{key}{COPY_SUFFIX}-{nth}");
        if !taken.contains(&candidate) {
            return candidate;
        }
        nth += 1;
    }
}

/// A ttl the destination may report for a copy of this source ttl. Only the
/// shape of "never" is compared for equality; a countdown is allowed to lose
/// the time the copy took, and a fifth of itself besides.
pub fn ttl_within(source_ms: i64, target_ms: i64) -> bool {
    if source_ms <= 0 {
        return target_ms <= 0;
    }
    if target_ms <= 0 {
        return false;
    }
    (source_ms - target_ms).abs() <= TTL_TOLERANCE_MS.max(source_ms / 20)
}

/// The verdict on one copied key: `None` when the destination kept what it was
/// given, the reason it did not otherwise.
///
/// A count of `None` means the type has nothing to count — the key is still
/// checked for its type, and no element figure is invented for it.
pub fn verify_verdict(
    source: &KeyDump,
    source_count: Option<u64>,
    target: Option<&KeyDump>,
    target_count: Option<u64>,
    check_ttl: bool,
) -> Option<String> {
    let Some(target) = target else {
        return Some("the key is not in the destination".to_string());
    };
    if target.key_type != source.key_type {
        return Some(format!(
            "is {} where the source held {}",
            target.key_type.as_str(),
            source.key_type.as_str()
        ));
    }
    if let (Some(wanted), Some(found)) = (source_count, target_count)
        && wanted != found
    {
        return Some(format!("holds {found} of the {wanted} the source had"));
    }
    if check_ttl && !ttl_within(source.ttl_ms, target.ttl_ms) {
        return Some(format!(
            "expires in {} ms, the source had {} ms",
            target.ttl_ms, source.ttl_ms
        ));
    }
    None
}

/// The pause this chunk has to sit out before the next one may go.
///
/// The budget covers the whole run rather than the one chunk: keys already
/// issued were bought at the same rate, so a slow round trip is repaid by the
/// next pause instead of by skipping ahead.
pub fn pace_delay(issued: u64, keys_per_second: u32, elapsed: Duration) -> Option<Duration> {
    if keys_per_second == 0 || issued == 0 {
        return None;
    }
    let budget = Duration::from_micros(issued * 1_000_000 / u64::from(keys_per_second));
    budget.checked_sub(elapsed)
}

/// The command that answers "how much is in this key" for one type, as far as
/// the types a server reports under their own name go. A module carries its own
/// encoding and counts nothing Redis can name, so it gets no command.
fn size_command(key_type: KeyType) -> Option<&'static str> {
    match key_type {
        KeyType::String => Some("STRLEN"),
        KeyType::Hash => Some("HLEN"),
        KeyType::List => Some("LLEN"),
        KeyType::Set => Some("SCARD"),
        KeyType::ZSet => Some("ZCARD"),
        KeyType::Stream => Some("XLEN"),
        KeyType::Json
        | KeyType::Bitmap
        | KeyType::Geo
        | KeyType::Hll
        | KeyType::Module
        | KeyType::None => None,
    }
}

/// Decide where one chunk of dumps should land.
///
/// `taken` is what the destination reported holding. A name in the way is
/// refused, written over, or given a second name — and that second name has to
/// avoid both the keys already there and the copies picked earlier in this
/// chunk, or two refused keys would be told to share `-copy`.
pub fn plan_chunk(
    records: &[KeyDump],
    taken: &HashSet<String>,
    options: &MigrationOptions,
) -> ChunkPlan {
    let mut plan = ChunkPlan::default();
    let mut claimed: HashSet<String> = HashSet::new();
    for record in records {
        let occupied = taken.contains(&record.key) || claimed.contains(&record.key);
        let landing = if occupied {
            match options.conflict {
                MigrationConflict::Replace => record.key.clone(),
                MigrationConflict::Skip => {
                    plan.conflicts.push(record.key.clone());
                    continue;
                }
                MigrationConflict::Suffix => {
                    let avoided = taken.union(&claimed).cloned().collect::<HashSet<_>>();
                    copy_name(&record.key, &avoided)
                }
            }
        } else {
            record.key.clone()
        };
        if occupied {
            claimed.insert(landing.clone());
        }
        let mut dump = record.clone();
        dump.key = landing.clone();
        // An expiry the caller does not want carried over arrives fresh, and is
        // then not held to the source's countdown by the check.
        if !options.keep_ttl {
            dump.ttl_ms = 0;
        }
        plan.copies.push(KeyCopy {
            dump,
            from: record.key.clone(),
        });
    }
    plan
}

impl RedisSession {
    /// Which of these names this database already holds.
    pub async fn taken_names(&mut self, keys: &[String]) -> Result<HashSet<String>, CoreError> {
        let mut occupied = HashSet::new();
        for chunk in keys.chunks(EXISTS_CHUNK) {
            let mut pipe = redis::pipe();
            pipe.ignore_errors();
            for key in chunk {
                pipe.cmd("EXISTS").arg(key);
            }
            let replies: Vec<redis::Value> = pipe.query_async(&mut self.connection).await?;
            occupied.extend(
                chunk
                    .iter()
                    .zip(replies)
                    .filter(|(_, reply)| value_to_i64(reply).is_some_and(|found| found > 0))
                    .map(|(key, _)| key.clone()),
            );
        }
        Ok(occupied)
    }

    /// How much each of these keys holds, in the unit its type counts in:
    /// bytes for a string, members for a set, entries for a stream. A type with
    /// nothing to count is left out of the answer rather than reported as empty.
    pub async fn element_counts(
        &mut self,
        records: &[KeyDump],
    ) -> Result<HashMap<String, u64>, CoreError> {
        let asked: Vec<(&KeyDump, &'static str)> = records
            .iter()
            .filter_map(|record| size_command(record.key_type).map(|command| (record, command)))
            .collect();
        if asked.is_empty() {
            return Ok(HashMap::new());
        }
        let mut pipe = redis::pipe();
        pipe.ignore_errors();
        for (record, command) in &asked {
            pipe.cmd(command).arg(record.key.as_str());
        }
        let replies: Vec<redis::Value> = pipe.query_async(&mut self.connection).await?;
        let mut counts = HashMap::new();
        for ((record, _), reply) in asked.iter().zip(replies) {
            if let Some(count) = value_to_i64(&reply) {
                counts.insert(record.key.clone(), count.max(0) as u64);
            }
        }
        Ok(counts)
    }

    /// Walk a selection of keys out of this database and into another one.
    ///
    /// Both sessions must already sit on the database asked for: this moves
    /// keys, it does not choose them. `resume` is the cursor an earlier tally
    /// reported, or `0` to walk from the start. `progress` hears after every
    /// chunk — not after every `SCAN` batch — so a bar built from it moves at
    /// the pace the keys actually cross at, however slow one round trip is.
    pub async fn migrate(
        &mut self,
        target: &mut RedisSession,
        options: &MigrationOptions,
        resume: u64,
        stopped: &AtomicBool,
        mut progress: impl FnMut(&MigrationTally),
    ) -> Result<MigrationTally, CoreError> {
        let mut tally = MigrationTally {
            cursor: resume,
            ..MigrationTally::default()
        };
        let started = Instant::now();
        let mut cursor = resume;
        loop {
            if stopped.load(Ordering::Relaxed) {
                tally.cancelled = true;
                break;
            }
            // A glob the server can filter on is worth the wider walk it saves;
            // no glob at all means every name is wanted, so plain SCAN is cheaper.
            let batch = match options.pattern.as_deref() {
                Some(pattern) => self.scan_match(cursor, pattern, options.scan_count).await?,
                None => self.scan(cursor, options.scan_count).await?,
            };
            let mut keys = batch.keys;
            if let Some(limit) = options.limit {
                let room = limit.saturating_sub(tally.scanned) as usize;
                if keys.len() > room {
                    keys.truncate(room);
                    tally.limited = true;
                }
            }
            if !keys.is_empty() {
                match options.mode {
                    MigrationMode::Payload => {
                        move_chunk(
                            self,
                            target,
                            &keys,
                            options,
                            &mut tally,
                            started,
                            &mut progress,
                        )
                        .await?
                    }
                    MigrationMode::Rebuild => {
                        move_chunk_rebuild(
                            self,
                            target,
                            &keys,
                            options,
                            &mut tally,
                            started,
                            &mut progress,
                        )
                        .await?
                    }
                }
            }
            cursor = batch.cursor;
            tally.cursor = cursor;
            progress(&tally);
            if cursor == 0 {
                tally.done = true;
                break;
            }
            if tally.limited {
                break;
            }
        }
        Ok(tally)
    }

    /// Copy a fixed list of names into another database, one chunk at a time.
    ///
    /// This is the walk's transfer without its `SCAN`: the caller already knows
    /// the keys it wants, which is what a ticked selection is. Both sessions
    /// must already sit on the database asked for. `stopped` is asked before
    /// each chunk, so a stop leaves the chunks before it landed rather than
    /// pretending nothing crossed.
    pub async fn copy_keys_into(
        &mut self,
        target: &mut RedisSession,
        keys: &[String],
        options: &MigrationOptions,
        stopped: impl Fn() -> bool,
        mut progress: impl FnMut(&MigrationTally),
    ) -> Result<MigrationTally, CoreError> {
        let mut tally = MigrationTally::default();
        let started = Instant::now();
        for chunk in keys.chunks(options.chunk.max(1)) {
            if stopped() {
                tally.cancelled = true;
                break;
            }
            match options.mode {
                MigrationMode::Payload => {
                    move_chunk(
                        self,
                        target,
                        chunk,
                        options,
                        &mut tally,
                        started,
                        &mut progress,
                    )
                    .await?
                }
                MigrationMode::Rebuild => {
                    move_chunk_rebuild(
                        self,
                        target,
                        chunk,
                        options,
                        &mut tally,
                        started,
                        &mut progress,
                    )
                    .await?
                }
            }
        }
        Ok(tally)
    }

    /// Copy a fixed list of names into another database of this same server.
    ///
    /// This is [`Self::copy_to_db`]'s path without its `SCAN`: the caller
    /// already knows the names, which is what a ticked selection is. `target`
    /// must already sit on `target_db` — it is the one asked what it holds, and
    /// the one a fresh-copy request is pointed at. `stopped` is asked before
    /// each chunk, so a stop leaves the chunks before it landed landed.
    pub async fn copy_keys_to_db(
        &mut self,
        target: &mut RedisSession,
        target_db: u8,
        keys: &[String],
        options: &MigrationOptions,
        stopped: impl Fn() -> bool,
        mut progress: impl FnMut(&MigrationTally),
    ) -> Result<MigrationTally, CoreError> {
        let mut tally = MigrationTally::default();
        let started = Instant::now();
        for chunk in keys.chunks(options.chunk.max(1)) {
            if stopped() {
                tally.cancelled = true;
                break;
            }
            copy_slice(self, target, target_db, chunk, options, &mut tally).await?;
            pace(&tally, options, started).await?;
            progress(&tally);
        }
        Ok(tally)
    }

    /// Move a fixed list of names into another database of this same server.
    ///
    /// The copy is the same one a ticked copy makes — the server duplicates each
    /// value inside itself, so no payload crosses this process — and then the
    /// originals are dropped a slice at a time. Dropping them per slice rather
    /// than at the end is what keeps the two sides honest: a run that stops or
    /// fails leaves every key on at least one of them, never on neither.
    ///
    /// `landed` is told the source names of each slice once their copies are in
    /// and the originals are gone, which is what lets the caller drop them from
    /// its own index. `target` must already sit on `target_db`.
    #[allow(clippy::too_many_arguments)]
    pub async fn move_keys_to_db(
        &mut self,
        target: &mut RedisSession,
        target_db: u8,
        keys: &[String],
        options: &MigrationOptions,
        stopped: impl Fn() -> bool,
        mut landed: impl FnMut(&[String]),
        mut progress: impl FnMut(&MigrationTally),
    ) -> Result<MigrationTally, CoreError> {
        let mut tally = MigrationTally::default();
        let started = Instant::now();
        for chunk in keys.chunks(options.chunk.max(1)) {
            if stopped() {
                tally.cancelled = true;
                break;
            }
            let copies = copy_slice(self, target, target_db, chunk, options, &mut tally).await?;
            unlink_names(self, &copies).await?;
            landed(&copies);
            pace(&tally, options, started).await?;
            progress(&tally);
        }
        Ok(tally)
    }

    /// What a walk would cost, asked before it starts.
    ///
    /// Counting a pattern's matches means walking the keyspace and reading
    /// nothing, which is affordable; the byte and collision figures are scaled
    /// from `SAMPLE_KEYS` names and `sampled` says how many were seen.
    pub async fn estimate_migration(
        &mut self,
        target: &mut RedisSession,
        options: &MigrationOptions,
    ) -> Result<MigrationEstimate, CoreError> {
        let mut names: Vec<String> = Vec::new();
        let mut counted = 0u64;
        let mut cursor = 0u64;
        loop {
            let batch = match options.pattern.as_deref() {
                Some(pattern) => self.scan_match(cursor, pattern, options.scan_count).await?,
                None => self.scan(cursor, options.scan_count).await?,
            };
            counted += batch.keys.len() as u64;
            for key in batch.keys {
                if names.len() < SAMPLE_KEYS {
                    names.push(key);
                }
            }
            cursor = batch.cursor;
            if cursor == 0 {
                break;
            }
            if let Some(limit) = options.limit
                && counted >= limit
            {
                counted = limit;
                break;
            }
        }

        // A whole database answers its own count without being walked, so the
        // walk above is only paid for when a glob asks a narrower question.
        let keys = if options.pattern.is_none() {
            self.dbsize().await?
        } else {
            counted
        };
        let sampled = names.len() as u64;
        let (bytes, occupied) = if names.is_empty() {
            (0, 0)
        } else {
            let dumps = self.dump_keys(&names).await?;
            let seen = dumps
                .iter()
                .map(|dump| dump.payload.len() as u64)
                .sum::<u64>();
            let taken = target.taken_names(&names).await?;
            (seen * keys / sampled, taken.len() as u64 * keys / sampled)
        };
        Ok(MigrationEstimate {
            keys,
            bytes,
            occupied,
            sampled,
            source_version: version(self).await?,
            target_version: version(target).await?,
        })
    }
}

/// The version a server reports for itself, or nothing when it answers no
/// `Server` section at all.
async fn version(session: &mut RedisSession) -> Result<String, CoreError> {
    let info = session.info(Some("server")).await?;
    Ok(info.server_version().unwrap_or_default().to_string())
}

/// One `SCAN` batch, moved in pieces the size of [`MigrationOptions::chunk`].
///
/// The pieces are what the rate and the progress bar are counted in: a batch is
/// five hundred names, and on a slow link moving all of them before reporting
/// leaves the bar still for seconds at a time.
async fn move_chunk(
    source: &mut RedisSession,
    target: &mut RedisSession,
    keys: &[String],
    options: &MigrationOptions,
    tally: &mut MigrationTally,
    started: Instant,
    progress: &mut impl FnMut(&MigrationTally),
) -> Result<(), CoreError> {
    for slice in keys.chunks(options.chunk.max(1)) {
        move_slice(source, target, slice, options, tally).await?;
        pace(tally, options, started).await?;
        progress(tally);
    }
    Ok(())
}

/// One piece: read it out, decide where it lands, put it in, then check it.
async fn move_slice(
    source: &mut RedisSession,
    target: &mut RedisSession,
    keys: &[String],
    options: &MigrationOptions,
    tally: &mut MigrationTally,
) -> Result<(), CoreError> {
    tally.scanned += keys.len() as u64;
    let dumps = source.dump_keys(keys).await?;
    tally.dumped += dumps.len() as u64;
    if let Some(last) = keys.last() {
        tally.current = last.clone();
    }
    let source_counts = if options.verify {
        source.element_counts(&dumps).await?
    } else {
        HashMap::new()
    };
    let taken = if options.conflict.must_ask() {
        target.taken_names(keys).await?
    } else {
        HashSet::new()
    };

    let plan = plan_chunk(&dumps, &taken, options);
    for conflict in &plan.conflicts {
        tally.note_conflict(conflict);
    }
    if plan.copies.is_empty() {
        return Ok(());
    }

    let records: Vec<KeyDump> = plan.copies.iter().map(|copy| copy.dump.clone()).collect();
    let replace = matches!(options.conflict, MigrationConflict::Replace);
    let outcome = target.restore_many(&records, replace).await?;
    // The server's own sentence is the failure's reason: "payload version …
    // wrong" and "BUSYKEY" are different problems with different answers.
    for refusal in &outcome.refusals {
        tally.note_failure(&refusal.key, refusal.reason.clone());
    }
    let refused: HashSet<&str> = outcome.conflicts.iter().map(String::as_str).collect();
    tally.moved += outcome.restored;
    tally.bytes += plan
        .copies
        .iter()
        .filter(|copy| !refused.contains(copy.dump.key.as_str()))
        .map(|copy| copy.dump.payload.len() as u64)
        .sum::<u64>();

    if options.verify {
        check(target, &plan.copies, &dumps, &source_counts, options, tally).await?;
    }
    Ok(())
}

/// One chunk the other way: every key's value is read here and written there
/// with ordinary commands, for a destination whose RDB version is older than
/// the source's. Nothing about the source's encoding survives, which is what
/// lets the copy cross a version gap rather than be refused at the door.
///
/// Conflict handling is the payload path's, with one difference: a rebuilt key
/// is written by appending, so `Replace` has to drop the old value first — and
/// that is true whether or not the destination was asked what it holds, because
/// `Replace` never asks.
///
/// A window of slices runs concurrently on cloned handles of both sessions.
/// Each handle speaks over the same multiplexed links, so one slice's wait on
/// the destination overlaps the next one's read on the source instead of
/// paying both links' round trips one after the other.
async fn move_chunk_rebuild(
    source: &mut RedisSession,
    target: &mut RedisSession,
    keys: &[String],
    options: &MigrationOptions,
    tally: &mut MigrationTally,
    started: Instant,
    progress: &mut impl FnMut(&MigrationTally),
) -> Result<(), CoreError> {
    // A name already given to a copy earlier in this batch stays claimed across
    // the pieces, or two suffixes in different pieces would both pick `-copy`.
    let mut claimed: HashSet<String> = HashSet::new();
    let slices: Vec<&[String]> = keys.chunks(options.chunk.max(1)).collect();
    let replace = matches!(options.conflict, MigrationConflict::Replace);
    for window in slices.chunks(REBUILD_CONCURRENCY) {
        let taken_by_slice = if options.conflict.must_ask() {
            taken_by_slice(target, window).await?
        } else {
            window.iter().map(|_| HashSet::new()).collect()
        };
        let mut planned: Vec<PlannedSlice> = Vec::with_capacity(window.len());
        for (slice, taken) in window.iter().zip(taken_by_slice) {
            let mut plan = PlannedSlice {
                keys: slice.len(),
                current: slice.last().cloned().unwrap_or_default(),
                conflicts: Vec::new(),
                jobs: Vec::new(),
            };
            for key in *slice {
                let occupied = taken.contains(key) || claimed.contains(key);
                let landing = if occupied {
                    match options.conflict {
                        MigrationConflict::Replace => key.clone(),
                        MigrationConflict::Skip => {
                            plan.conflicts.push(key.clone());
                            continue;
                        }
                        MigrationConflict::Suffix => {
                            let avoided: HashSet<String> = taken.union(&claimed).cloned().collect();
                            let next = copy_name(key, &avoided);
                            claimed.insert(next.clone());
                            next
                        }
                    }
                } else {
                    key.clone()
                };
                plan.jobs.push(RebuildJob {
                    from: key.clone(),
                    landing,
                    replace,
                });
            }
            planned.push(plan);
        }

        let mut futures = Vec::new();
        for plan in &planned {
            if plan.jobs.is_empty() {
                continue;
            }
            let mut worker_source = source.clone();
            let mut worker_target = target.clone();
            let jobs = plan.jobs.clone();
            let keep_ttl = options.keep_ttl;
            let verify = options.verify;
            futures.push(async move {
                worker_source
                    .rebuild_slice(&mut worker_target, &jobs, keep_ttl, verify)
                    .await
            });
        }
        let mut outcomes = join_all(futures).await.into_iter();
        for plan in planned {
            tally.scanned += plan.keys as u64;
            if !plan.current.is_empty() {
                tally.current = plan.current;
            }
            for conflict in &plan.conflicts {
                tally.note_conflict(conflict);
            }
            if !plan.jobs.is_empty() {
                let outcome = match outcomes.next() {
                    Some(outcome) => outcome?,
                    None => Vec::new(),
                };
                for (job, result) in plan.jobs.iter().zip(outcome) {
                    tally.dumped += 1;
                    match result {
                        Ok(bytes) => {
                            tally.moved += 1;
                            tally.bytes += bytes;
                        }
                        Err(reason) => tally.note_failure(&job.from, reason),
                    }
                }
            }
            pace(tally, options, started).await?;
            progress(tally);
        }
    }
    Ok(())
}

/// Where one planned slice's names have been decided to land.
struct PlannedSlice {
    keys: usize,
    current: String,
    /// Names left alone because the destination held them.
    conflicts: Vec<String>,
    jobs: Vec<RebuildJob>,
}

/// The names each slice of a window already occupies on the destination, asked
/// in one pipelined round trip while keeping every slice's answer its own.
async fn taken_by_slice(
    target: &mut RedisSession,
    slices: &[&[String]],
) -> Result<Vec<HashSet<String>>, CoreError> {
    let mut pipe = redis::pipe();
    pipe.ignore_errors();
    for slice in slices {
        for key in *slice {
            pipe.cmd("EXISTS").arg(key);
        }
    }
    let replies: Vec<redis::Value> = pipe.query_async(&mut target.connection).await?;
    let mut per_slice = Vec::with_capacity(slices.len());
    let mut offset = 0usize;
    for slice in slices {
        let mut taken = HashSet::new();
        for key in *slice {
            if replies
                .get(offset)
                .and_then(value_to_i64)
                .is_some_and(|found| found > 0)
            {
                taken.insert(key.clone());
            }
            offset += 1;
        }
        per_slice.push(taken);
    }
    Ok(per_slice)
}

/// Ask the destination what it made of the keys and report what differs.
///
/// Only keys the server accepted are asked after: a refused one is already
/// counted, and would answer "not here" to every question.
async fn check(
    target: &mut RedisSession,
    copies: &[KeyCopy],
    source: &[KeyDump],
    source_counts: &HashMap<String, u64>,
    options: &MigrationOptions,
    tally: &mut MigrationTally,
) -> Result<(), CoreError> {
    let names: Vec<String> = copies.iter().map(|copy| copy.dump.key.clone()).collect();
    let read_back = target.dump_keys(&names).await?;
    let target_counts = target.element_counts(&read_back).await?;
    let found: HashMap<&str, &KeyDump> = read_back
        .iter()
        .map(|record| (record.key.as_str(), record))
        .collect();
    let by_name: HashMap<&str, &KeyDump> = source
        .iter()
        .map(|record| (record.key.as_str(), record))
        .collect();
    for copy in copies {
        let Some(original) = by_name.get(copy.from.as_str()).copied() else {
            continue;
        };
        if let Some(reason) = verify_verdict(
            original,
            source_counts.get(&original.key).copied(),
            found.get(copy.dump.key.as_str()).copied(),
            target_counts.get(&copy.dump.key).copied(),
            options.keep_ttl,
        ) {
            tally.note_failure(&copy.dump.key, reason);
        }
    }
    Ok(())
}

/// Where one name lands when nothing about its value has been read.
#[derive(Debug, Clone)]
pub struct NameCopy {
    pub from: String,
    pub to: String,
}

/// What one chunk of names should do at the destination.
#[derive(Debug, Default)]
pub struct NamePlan {
    pub copies: Vec<NameCopy>,
    /// Names the destination was told to keep its hands off.
    pub conflicts: Vec<String>,
}

/// Decide where one chunk of names should land without carrying their values.
///
/// A copied key is never read, so there is no ttl or type to plan from: only the
/// names matter, and the destination alone says which of them are taken.
pub fn plan_names(
    names: &[String],
    taken: &HashSet<String>,
    options: &MigrationOptions,
) -> NamePlan {
    let mut plan = NamePlan::default();
    let mut claimed: HashSet<String> = HashSet::new();
    for name in names {
        let occupied = taken.contains(name) || claimed.contains(name);
        let landing = if occupied {
            match options.conflict {
                MigrationConflict::Replace => name.clone(),
                MigrationConflict::Skip => {
                    plan.conflicts.push(name.clone());
                    continue;
                }
                MigrationConflict::Suffix => {
                    let avoided = taken.union(&claimed).cloned().collect::<HashSet<_>>();
                    copy_name(name, &avoided)
                }
            }
        } else {
            name.clone()
        };
        if occupied {
            claimed.insert(landing.clone());
        }
        plan.copies.push(NameCopy {
            from: name.clone(),
            to: landing,
        });
    }
    plan
}

impl RedisSession {
    /// Walk a selection of keys into another database of this same server,
    /// letting the server duplicate each value inside itself.
    ///
    /// `COPY` never moves a payload across the socket, which is what puts this
    /// on the same order of speed as a bulk cross-database copy. It is only
    /// valid where both databases belong to one server — deciding that is the
    /// caller's job. `target` must already sit on `target_db`: it is the one
    /// asked what it holds, and the one made to drop a ttl the caller did not
    /// ask to carry over.
    pub async fn copy_to_db(
        &mut self,
        target: &mut RedisSession,
        target_db: u8,
        options: &MigrationOptions,
        resume: u64,
        stopped: &AtomicBool,
        mut progress: impl FnMut(&MigrationTally),
    ) -> Result<MigrationTally, CoreError> {
        let mut tally = MigrationTally {
            cursor: resume,
            ..MigrationTally::default()
        };
        let started = Instant::now();
        let mut cursor = resume;
        loop {
            if stopped.load(Ordering::Relaxed) {
                tally.cancelled = true;
                break;
            }
            let batch = match options.pattern.as_deref() {
                Some(pattern) => self.scan_match(cursor, pattern, options.scan_count).await?,
                None => self.scan(cursor, options.scan_count).await?,
            };
            let mut keys = batch.keys;
            if let Some(limit) = options.limit {
                let room = limit.saturating_sub(tally.scanned) as usize;
                if keys.len() > room {
                    keys.truncate(room);
                    tally.limited = true;
                }
            }
            if !keys.is_empty() {
                for slice in keys.chunks(options.chunk.max(1)) {
                    copy_slice(self, target, target_db, slice, options, &mut tally).await?;
                    pace(&tally, options, started).await?;
                    progress(&tally);
                }
            }
            cursor = batch.cursor;
            tally.cursor = cursor;
            progress(&tally);
            if cursor == 0 {
                tally.done = true;
                break;
            }
            if tally.limited {
                break;
            }
        }
        Ok(tally)
    }
}

/// One piece of a copy: ask where each name lands, copy them in one round trip,
/// then drop the ttl where the caller asked for fresh keys.
///
/// Returns the source names whose copies took, so a move knows exactly which
/// originals it may now drop.
async fn copy_slice(
    source: &mut RedisSession,
    target: &mut RedisSession,
    target_db: u8,
    names: &[String],
    options: &MigrationOptions,
    tally: &mut MigrationTally,
) -> Result<Vec<String>, CoreError> {
    tally.scanned += names.len() as u64;
    // Copying never reads a value, but the rate is still counted in keys issued:
    // a throttled run has to sit out the same budget a dump walk would.
    tally.dumped += names.len() as u64;
    if let Some(last) = names.last() {
        tally.current = last.clone();
    }

    let taken = if options.conflict.must_ask() {
        target.taken_names(names).await?
    } else {
        HashSet::new()
    };
    let plan = plan_names(names, &taken, options);
    for conflict in &plan.conflicts {
        tally.note_conflict(conflict);
    }
    if plan.copies.is_empty() {
        return Ok(Vec::new());
    }

    let replace = matches!(options.conflict, MigrationConflict::Replace);
    let commands: Vec<Vec<String>> = plan
        .copies
        .iter()
        .map(|copy| copy_command(&copy.from, &copy.to, target_db, replace))
        .collect();
    let replies = source.pipeline_ints_lenient(&commands).await?;
    let mut landed: Vec<String> = Vec::new();
    let mut landed_from: Vec<String> = Vec::new();
    for (copy, reply) in plan.copies.iter().zip(replies) {
        if reply == 1 {
            tally.moved += 1;
            landed.push(copy.to.clone());
            landed_from.push(copy.from.clone());
        } else {
            // A name that vanished between the walk and the copy, or a
            // destination that changed under us, is a skip rather than a
            // failure: the copy did not take, and nothing was harmed.
            tally.note_conflict(&copy.to);
        }
    }
    if landed.is_empty() {
        return Ok(landed_from);
    }
    // A copy carries the source's expiry by nature; an operator who asked for
    // fresh keys has to be given them, one `PERSIST` per landed name.
    if !options.keep_ttl {
        let commands: Vec<Vec<String>> = landed
            .iter()
            .map(|name| vec!["PERSIST".to_string(), name.clone()])
            .collect();
        target.pipeline_ints_lenient(&commands).await?;
    }
    if options.verify {
        verify_copy(source, target, &landed_from, &landed, options, tally).await?;
    }
    // `bytes` stays zero: no payload crossed this process, and inventing a
    // figure for work the server did on its own would misread the report.
    Ok(landed_from)
}

/// Drop names from the source once their copies are in.
///
/// `UNLINK` hands the freeing of the value to the server's background thread, so
/// a move of a million keys does not stop the server it runs against. A server
/// older than 4.0 has no such command; the same names are then sent as `DEL`,
/// which is the same answer asked in the foreground.
async fn unlink_names(session: &mut RedisSession, names: &[String]) -> Result<(), CoreError> {
    if names.is_empty() {
        return Ok(());
    }
    let mut command = vec!["UNLINK".to_string()];
    command.extend(names.iter().cloned());
    let batch = std::slice::from_ref(&command);
    if session.pipeline_ints(batch).await.is_ok() {
        return Ok(());
    }
    command[0] = "DEL".to_string();
    session
        .pipeline_ints(std::slice::from_ref(&command))
        .await?;
    Ok(())
}

/// Ask both sides what they hold and report a copy that does not match.
///
/// A copied value is the source's own bytes, so only the shape is worth asking
/// after: the same type, and an expiry the source's countdown explains.
async fn verify_copy(
    source: &mut RedisSession,
    target: &mut RedisSession,
    from: &[String],
    to: &[String],
    options: &MigrationOptions,
    tally: &mut MigrationTally,
) -> Result<(), CoreError> {
    let source_meta = source.fetch_meta(from).await?;
    let target_meta = target.fetch_meta(to).await?;
    for (from, to) in from.iter().zip(to) {
        let (Some((source_type, source_ttl)), Some((target_type, target_ttl))) =
            (source_meta.get(from), target_meta.get(to))
        else {
            tally.note_failure(to, "the key is not in the destination");
            continue;
        };
        if *source_type == KeyType::None {
            continue;
        }
        if source_type != target_type {
            tally.note_failure(
                to,
                format!(
                    "is {} where the source held {}",
                    target_type.as_str(),
                    source_type.as_str()
                ),
            );
            continue;
        }
        if options.keep_ttl && !ttl_within(*source_ttl, *target_ttl) {
            tally.note_failure(
                to,
                format!("expires in {target_ttl} ms, the source had {source_ttl} ms"),
            );
            continue;
        }
        if !options.keep_ttl && *target_ttl > 0 {
            tally.note_failure(to, "still expires though the source's ttl was not carried");
        }
    }
    Ok(())
}

/// `COPY from to DB n [REPLACE]`: the one command that duplicates a value
/// inside its own server, with the destination named explicitly.
fn copy_command(from: &str, to: &str, target_db: u8, replace: bool) -> Vec<String> {
    let mut args = vec![
        "COPY".to_string(),
        from.to_string(),
        to.to_string(),
        "DB".to_string(),
        target_db.to_string(),
    ];
    if replace {
        args.push("REPLACE".to_string());
    }
    args
}

/// Sit out whatever the rate budget says this chunk has left.
async fn pace(
    tally: &MigrationTally,
    options: &MigrationOptions,
    started: Instant,
) -> Result<(), CoreError> {
    if let Some(delay) = pace_delay(tally.dumped, options.keys_per_second, started.elapsed()) {
        tokio::time::sleep(delay).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn taken(names: &[&str]) -> HashSet<String> {
        names.iter().map(|name| (*name).to_string()).collect()
    }

    fn dump(key: &str, key_type: KeyType, ttl_ms: i64) -> KeyDump {
        KeyDump {
            key: key.to_string(),
            key_type,
            ttl_ms,
            payload: vec![0x00, 0x01],
        }
    }

    fn options(conflict: MigrationConflict) -> MigrationOptions {
        MigrationOptions {
            conflict,
            ..MigrationOptions::default()
        }
    }

    #[test]
    fn a_free_name_takes_the_plain_copy_suffix_and_an_occupied_one_counts_up() {
        assert_eq!(copy_name("user:1", &taken(&[])), "user:1-copy");
        assert_eq!(
            copy_name("user:1", &taken(&["user:1-copy"])),
            "user:1-copy-2",
        );
        assert_eq!(
            copy_name("user:1", &taken(&["user:1-copy", "user:1-copy-2"])),
            "user:1-copy-3",
        );
    }

    #[test]
    fn only_the_shape_of_never_is_compared_exactly() {
        assert!(ttl_within(0, 0), "neither side expires");
        assert!(ttl_within(-1, 0), "a missing ttl reads as no expiry");
        assert!(!ttl_within(0, 60_000), "an expiry the source never had");
        assert!(!ttl_within(60_000, 0), "an expiry the copy lost");
        assert!(
            ttl_within(60_000, 58_500),
            "the copy took a second and a half"
        );
        assert!(
            !ttl_within(60_000, 55_000),
            "five seconds of a minute is not drift"
        );
        // A day-long countdown forgives a twentieth of itself, and no more.
        assert!(ttl_within(86_400_000, 82_500_000));
        assert!(!ttl_within(86_400_000, 60_000_000));
    }

    #[test]
    fn a_key_that_did_not_land_is_reported_rather_than_guessed_at() {
        let source = dump("a", KeyType::Hash, 0);
        let reason = verify_verdict(&source, Some(3), None, None, true).unwrap_or_default();
        assert_eq!(reason, "the key is not in the destination");
    }

    #[test]
    fn type_and_element_count_must_survive_the_trip() {
        let source = dump("a", KeyType::Hash, 0);
        let same = dump("a", KeyType::Hash, 0);
        assert_eq!(
            verify_verdict(&source, Some(3), Some(&same), Some(3), true),
            None,
        );

        let wrong_type = dump("a", KeyType::Set, 0);
        assert_eq!(
            verify_verdict(&source, Some(3), Some(&wrong_type), Some(3), true),
            Some("is set where the source held hash".to_string()),
        );

        let short = dump("a", KeyType::Hash, 0);
        assert_eq!(
            verify_verdict(&source, Some(3), Some(&short), Some(2), true),
            Some("holds 2 of the 3 the source had".to_string()),
        );
    }

    #[test]
    fn a_type_with_nothing_to_count_is_checked_for_type_only() {
        let source = dump("m", KeyType::Module, 0);
        assert_eq!(
            verify_verdict(&source, None, Some(&source), None, true),
            None,
            "no element figure is invented for a module",
        );
    }

    #[test]
    fn an_expiry_deliberately_left_behind_is_not_a_complaint() {
        let source = dump("a", KeyType::String, 60_000);
        let fresh = dump("a", KeyType::String, 0);
        assert_eq!(
            verify_verdict(&source, Some(5), Some(&fresh), Some(5), false),
            None,
        );
        assert!(
            verify_verdict(&source, Some(5), Some(&fresh), Some(5), true).is_some(),
            "the same pair is a complaint when the ttl was meant to be carried",
        );
    }

    #[test]
    fn the_rate_budget_covers_the_whole_run() {
        assert_eq!(pace_delay(0, 1_000, Duration::ZERO), None, "nothing issued");
        assert_eq!(
            pace_delay(1_000, 0, Duration::ZERO),
            None,
            "0 means as fast as the servers allow",
        );
        // 200 keys at 100 a second were owed two seconds; one second was spent.
        assert_eq!(
            pace_delay(200, 100, Duration::from_secs(1)),
            Some(Duration::from_secs(1)),
        );
        assert_eq!(
            pace_delay(100, 100, Duration::from_millis(1_500)),
            None,
            "a run that is already ahead of its budget does not wait",
        );
    }

    #[test]
    fn a_free_key_is_copied_under_its_own_name() {
        let plan = plan_chunk(
            &[dump("a", KeyType::String, 0)],
            &taken(&[]),
            &options(MigrationConflict::Skip),
        );
        assert_eq!(plan.copies.len(), 1);
        assert_eq!(plan.copies[0].dump.key, "a");
        assert_eq!(plan.copies[0].from, "a");
        assert!(plan.conflicts.is_empty());
    }

    #[test]
    fn skipping_refuses_the_name_and_replacing_writes_over_it() {
        let occupied = taken(&["a"]);
        let skipped = plan_chunk(
            &[dump("a", KeyType::String, 0)],
            &occupied,
            &options(MigrationConflict::Skip),
        );
        assert!(skipped.copies.is_empty());
        assert_eq!(skipped.conflicts, ["a"]);

        let replaced = plan_chunk(
            &[dump("a", KeyType::String, 0)],
            &occupied,
            &options(MigrationConflict::Replace),
        );
        assert!(replaced.conflicts.is_empty());
        assert_eq!(replaced.copies[0].dump.key, "a");
    }

    #[test]
    fn a_copied_name_in_the_way_is_written_over_kept_or_suffixed() {
        let names: Vec<String> = ["a", "b"].iter().map(|name| (*name).to_string()).collect();
        let taken = taken(&["a"]);

        let replaced = plan_names(&names, &taken, &options(MigrationConflict::Replace));
        assert!(replaced.conflicts.is_empty());
        assert_eq!(
            replaced
                .copies
                .iter()
                .map(|copy| copy.to.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"],
        );

        // A skip names the occupied key and moves only the free one.
        let skipped = plan_names(&names, &taken, &options(MigrationConflict::Skip));
        assert_eq!(skipped.conflicts, ["a"]);
        assert_eq!(skipped.copies.len(), 1);
        assert_eq!(skipped.copies[0].to, "b");

        // A suffix keeps the original name as the source of the copy.
        let suffixed = plan_names(&names, &taken, &options(MigrationConflict::Suffix));
        assert_eq!(suffixed.copies[0].from, "a");
        assert_eq!(suffixed.copies[0].to, "a-copy");
    }

    #[test]
    fn two_copies_in_the_same_chunk_do_not_both_take_copy() {
        // The source holds `a` and `a-copy`; the destination holds both. `a`
        // wants `a-copy`, finds it named in this run, and steps past it.
        let records = [
            dump("a", KeyType::String, 0),
            dump("a-copy", KeyType::String, 0),
        ];
        let plan = plan_chunk(
            &records,
            &taken(&["a", "a-copy"]),
            &options(MigrationConflict::Suffix),
        );
        assert!(plan.conflicts.is_empty());
        assert_eq!(plan.copies[0].dump.key, "a-copy-2");
        assert_eq!(plan.copies[0].from, "a");
        assert_eq!(plan.copies[1].dump.key, "a-copy-copy");
        assert_eq!(plan.copies[1].from, "a-copy");
    }

    #[test]
    fn dropping_the_expiry_restores_a_key_fresh() {
        let mut fresh = options(MigrationConflict::Skip);
        fresh.keep_ttl = false;
        let plan = plan_chunk(&[dump("a", KeyType::String, 60_000)], &taken(&[]), &fresh);
        assert_eq!(plan.copies[0].dump.ttl_ms, 0);

        let kept = plan_chunk(
            &[dump("a", KeyType::String, 60_000)],
            &taken(&[]),
            &options(MigrationConflict::Skip),
        );
        assert_eq!(kept.copies[0].dump.ttl_ms, 60_000);
    }

    #[test]
    fn only_the_types_redis_counts_get_a_command() {
        assert_eq!(size_command(KeyType::String), Some("STRLEN"));
        assert_eq!(size_command(KeyType::Hash), Some("HLEN"));
        assert_eq!(size_command(KeyType::List), Some("LLEN"));
        assert_eq!(size_command(KeyType::Set), Some("SCARD"));
        assert_eq!(size_command(KeyType::ZSet), Some("ZCARD"));
        assert_eq!(size_command(KeyType::Stream), Some("XLEN"));
        assert_eq!(size_command(KeyType::Module), None);
        assert_eq!(size_command(KeyType::None), None);
    }

    #[test]
    fn tallies_of_several_databases_add_up() {
        let mut first = MigrationTally {
            scanned: 4,
            moved: 3,
            bytes: 100,
            ..MigrationTally::default()
        };
        first.note_failure("gone", "expired");
        first.note_conflict("kept");

        let mut whole = MigrationTally::default();
        whole.absorb(&first);
        whole.absorb(&first);
        assert_eq!(whole.scanned, 8);
        assert_eq!(whole.moved, 6);
        assert_eq!(whole.failed, 2);
        assert_eq!(whole.skipped, 2);
        assert_eq!(whole.bytes, 200);
        assert_eq!(whole.failures.len(), 2, "both databases are named");
        assert_eq!(whole.conflicts.len(), 2);
        assert!(!whole.done, "the whole run says when it is done");
    }

    #[test]
    fn a_folded_tally_keeps_its_complaints_bounded() {
        let mut part = MigrationTally::default();
        for nth in 0..MAX_FAILURES + 10 {
            part.note_failure(&format!("key:{nth}"), "refused");
        }
        let mut whole = MigrationTally::default();
        whole.absorb(&part);
        whole.absorb(&part);
        assert_eq!(whole.failed, 2 * (MAX_FAILURES as u64 + 10));
        assert_eq!(whole.failures.len(), MAX_FAILURES);
        assert!(whole.failures_truncated);
    }

    #[test]
    fn the_complaint_list_stays_bounded_and_says_so() {
        let mut tally = MigrationTally::default();
        for nth in 0..MAX_FAILURES + 50 {
            tally.note_failure(&format!("key:{nth}"), "refused");
        }
        assert_eq!(tally.failed, MAX_FAILURES as u64 + 50);
        assert_eq!(tally.failures.len(), MAX_FAILURES);
        assert!(tally.failures_truncated);

        let mut conflicts = MigrationTally::default();
        for nth in 0..MAX_CONFLICTS + 20 {
            conflicts.note_conflict(&format!("key:{nth}"));
        }
        assert_eq!(conflicts.skipped, MAX_CONFLICTS as u64 + 20);
        assert_eq!(conflicts.conflicts.len(), MAX_CONFLICTS);
    }
}
