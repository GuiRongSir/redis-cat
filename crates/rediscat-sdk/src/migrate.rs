//! The contract for moving keys between two live connections.
//!
//! A migration is asked for in one shape, answered with an estimate, and then
//! reported as it goes. The estimate is deliberately honest about being an
//! estimate: counting a pattern's matches means walking the keyspace, so the
//! size figures come from a sample and say so.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// What to do about a name the destination already holds.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MigrationConflict {
    /// Leave the occupant alone and report the name as a conflict.
    #[default]
    Skip,
    /// Write over it, payload and all.
    Replace,
    /// Keep both by giving the copy a second name.
    Suffix,
}

impl MigrationConflict {
    /// Whether the destination has to be asked what is already there. Only
    /// `Replace` may answer that without looking.
    pub fn must_ask(self) -> bool {
        !matches!(self, Self::Replace)
    }
}

/// How a key is carried from one server to the other.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MigrationMode {
    /// `DUMP` out, `RESTORE` in: byte-exact, and refused whole by a destination
    /// whose own RDB version is older than the payload's.
    #[default]
    Payload,
    /// Read the value as elements and write them back with ordinary commands.
    /// A version gap no longer stops the copy, at the cost of the source's own
    /// encoding — and of anything only a payload can express.
    Rebuild,
}

/// Why one key did not arrive intact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationFailure {
    pub key: String,
    pub reason: String,
}

/// What should move, and how.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationRequest {
    /// Connection the keys are read from, already open.
    pub source_id: Uuid,
    pub source_db: u8,
    /// Connection the keys are written to. Its read-only flag is enforced here.
    pub target_id: Uuid,
    pub target_db: u8,
    /// A Redis glob, or nothing for every key in the database.
    pub pattern: Option<String>,
    pub conflict: MigrationConflict,
    /// How each key crosses. `#[serde(default)]` keeps a request from a client
    /// that predates the field reading as a plain payload move.
    #[serde(default)]
    pub mode: MigrationMode,
    /// Carry each key's expiry over. Without it every key arrives fresh.
    pub keep_ttl: bool,
    /// Keys per second; `0` runs as fast as the two servers allow.
    pub keys_per_second: u32,
    /// Ask the destination what it made of each key and report what differs.
    pub verify: bool,
    /// Stop once this many keys have been read.
    pub limit: Option<u64>,
    /// Walk every database the source keeps, writing each into the destination's
    /// database of the same number. `source_db` / `target_db` are then only the
    /// database the saved task was written from.
    #[serde(default)]
    pub all_dbs: bool,
    /// Keys the run is expected to read, taken from [`MigrationEstimate`] before
    /// it starts. A walk has no total of its own — a glob is only counted by
    /// walking — so the progress bar is built from the number the person agreed
    /// to. `0` says nobody looked, and the bar reports counts without a whole.
    pub expected_keys: u64,
}

/// What a migration is expected to cost, before it starts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationEstimate {
    /// Keys the run would read. Exact for a whole database, counted for a glob.
    pub keys: u64,
    /// Payload bytes, from the sample. `sampled` says how many keys it saw.
    pub bytes: u64,
    /// Keys the destination already holds, from the same sample.
    pub occupied: u64,
    /// Keys the size sample was taken from.
    pub sampled: u64,
    /// Version of the server the keys come from.
    pub source_version: String,
    /// Version of the server they go to. A payload from a newer server than
    /// this is refused on restore, so the two are shown side by side.
    pub target_version: String,
}

impl MigrationEstimate {
    /// Whether the destination is too old to read what the source will write.
    ///
    /// A `DUMP` payload carries the RDB version of the server that made it, and
    /// a server refuses anything newer than itself. That version moves with the
    /// minor release, not with the patch, so only `major.minor` is compared: a
    /// `7.4.3` source and a `7.4.0` destination speak the same RDB format.
    pub fn target_too_old(&self) -> bool {
        match (
            version_numbers(&self.source_version),
            version_numbers(&self.target_version),
        ) {
            (Some(source), Some(target)) => (target.0, target.1) < (source.0, source.1),
            _ => false,
        }
    }
}

/// The three numbers of a `x.y.z` version string, or nothing if it is shaped
/// unlike a version at all.
fn version_numbers(raw: &str) -> Option<(u32, u32, u32)> {
    let mut parts = raw.trim().split('.').map(|part| {
        part.chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
            .parse::<u32>()
            .unwrap_or(0)
    });
    Some((parts.next()?, parts.next()?, parts.next()?))
}

/// A saved migration task: where keys come from, where they go, and the rules
/// they move by.
///
/// A task holds no keys of its own — it is the definition a run is made from,
/// and running it again makes another run rather than overwriting the last
/// one. The two connection names are copied in at save time so a list still
/// names both ends after a connection has been renamed or deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateTask {
    /// A fresh id when saving a new task; the existing one when editing.
    pub id: Uuid,
    pub name: String,
    pub source_id: Uuid,
    pub source_name: String,
    pub source_db: u8,
    pub target_id: Uuid,
    pub target_name: String,
    pub target_db: u8,
    pub pattern: Option<String>,
    pub conflict: MigrationConflict,
    #[serde(default)]
    pub mode: MigrationMode,
    pub keep_ttl: bool,
    pub keys_per_second: u32,
    pub verify: bool,
    pub limit: Option<u64>,
    /// Walk every database on the source instead of the one named above.
    #[serde(default)]
    pub all_dbs: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl MigrateTask {
    /// The walk this task asks for. A task is the only thing a start reads, so
    /// the rules a run moved by are the rules its record was saved with.
    pub fn request(&self, expected_keys: u64) -> MigrationRequest {
        MigrationRequest {
            source_id: self.source_id,
            source_db: self.source_db,
            target_id: self.target_id,
            target_db: self.target_db,
            pattern: self.pattern.clone(),
            conflict: self.conflict,
            mode: self.mode,
            keep_ttl: self.keep_ttl,
            keys_per_second: self.keys_per_second,
            verify: self.verify,
            limit: self.limit,
            all_dbs: self.all_dbs,
            expected_keys,
        }
    }
}

/// How a run ended, which is the badge a history row wears.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    /// Its walk still holds the keyspace.
    Running,
    /// Every key read crossed.
    Done,
    /// It finished, but something was left behind — a kept occupant, a refused
    /// key, a value that did not read back the same.
    Partial,
    /// Somebody stopped it.
    Cancelled,
    /// It stopped partway and left a cursor, so a resume can pick it up.
    Stopped,
    /// The walk failed on its own.
    Error,
}

impl RunStatus {
    /// The badge a settled walk earns. An error outranks everything; a walk that
    /// left a cursor partway is `stopped` rather than merely `cancelled`,
    /// because it can be taken up again from where it stands.
    pub fn settled(
        error: Option<&str>,
        done: bool,
        cancelled: bool,
        cursor: u64,
        failed: bool,
        left_behind: bool,
    ) -> Self {
        if error.is_some() {
            return Self::Error;
        }
        if !done && cursor != 0 {
            return Self::Stopped;
        }
        if cancelled {
            return Self::Cancelled;
        }
        if failed || left_behind {
            return Self::Partial;
        }
        Self::Done
    }
}

/// One run of a task: what it read, what crossed, and what stopped it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateRun {
    /// The migration job itself — progress and settlement name this id.
    pub id: Uuid,
    pub task_id: Uuid,
    pub status: RunStatus,
    pub started_at: i64,
    /// `None` while the walk is still going.
    pub finished_at: Option<i64>,
    pub total: u64,
    pub scanned: u64,
    pub moved: u64,
    pub skipped: u64,
    pub failed: u64,
    pub bytes: u64,
    pub cursor: u64,
    /// The stopped run this one picked up from, for a resumed walk.
    pub resumed_from: Option<Uuid>,
    pub error: Option<String>,
    pub conflicts: Vec<String>,
    pub failures: Vec<MigrationFailure>,
    pub failures_truncated: bool,
}

impl MigrateRun {
    /// A run about to begin.
    pub fn starting(
        id: Uuid,
        task_id: Uuid,
        total: u64,
        resumed_from: Option<Uuid>,
        at: i64,
    ) -> Self {
        Self {
            id,
            task_id,
            status: RunStatus::Running,
            started_at: at,
            finished_at: None,
            total,
            scanned: 0,
            moved: 0,
            skipped: 0,
            failed: 0,
            bytes: 0,
            cursor: 0,
            resumed_from,
            error: None,
            conflicts: Vec::new(),
            failures: Vec::new(),
            failures_truncated: false,
        }
    }

    /// Write a settled result over the run, keeping the identity and the start.
    pub fn settled_by(&mut self, result: &MigrationResult, at: i64) {
        self.status = RunStatus::settled(
            result.error.as_deref(),
            result.done,
            result.cancelled,
            result.cursor,
            result.failed > 0,
            !result.conflicts.is_empty(),
        );
        self.finished_at = Some(at);
        self.total = result.total;
        self.scanned = result.scanned;
        self.moved = result.moved;
        self.skipped = result.skipped;
        self.failed = result.failed;
        self.bytes = result.bytes;
        self.cursor = result.cursor;
        self.error.clone_from(&result.error);
        self.conflicts.clone_from(&result.conflicts);
        self.failures.clone_from(&result.failures);
        self.failures_truncated = result.failures_truncated;
    }
}

/// A task beside the run it made last, which is what a list shows as its state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateTaskView {
    pub task: MigrateTask,
    pub last_run: Option<MigrateRun>,
    /// How many runs the task has made, settled or in flight.
    pub run_count: u64,
}

/// Where a run has got to. Posted while it walks, and again when it settles.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationProgress {
    pub job: Uuid,
    /// The task this run belongs to, when it was started as one. A walk started
    /// without a task leaves it absent, so an old client keeps its shape.
    #[serde(default)]
    pub task_id: Option<Uuid>,
    /// Keys the run meant to read, as the request named them. `0` when nothing
    /// was estimated, which is the shape of an open-ended glob walk.
    pub total: u64,
    pub scanned: u64,
    pub moved: u64,
    pub skipped: u64,
    pub failed: u64,
    pub bytes: u64,
    /// The key being worked on when this report was made.
    pub current: String,
    /// Whether the walk has come around to the start of the keyspace.
    pub done: bool,
    /// Whether the run was asked to stop.
    pub cancelled: bool,
}

/// What a finished, cancelled, or stopped migration has to say about itself.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationResult {
    pub job: Uuid,
    /// The task this run belongs to, when it was started as one.
    #[serde(default)]
    pub task_id: Option<Uuid>,
    /// Keys the run meant to read, as the request named them.
    pub total: u64,
    pub scanned: u64,
    /// Keys the destination accepted.
    pub moved: u64,
    /// Names left alone because the policy refused to write over them.
    pub skipped: u64,
    /// Keys refused by the server, or checked and found different.
    pub failed: u64,
    pub bytes: u64,
    /// Occupied names, up to the bound the reader keeps.
    pub conflicts: Vec<String>,
    /// What could not be moved.
    pub failures: Vec<MigrationFailure>,
    /// Whether `failures` stopped short.
    pub failures_truncated: bool,
    pub done: bool,
    pub cancelled: bool,
    /// The cursor a resume would start from, and whether one is possible.
    pub cursor: u64,
    pub resumable: bool,
    /// Why the walk ended by itself rather than with the keyspace running out.
    pub error: Option<String>,
}

/// A walk that stopped partway, still holding the cursor it left behind. Listed
/// so the offer to resume survives the panel being closed and reopened — the run
/// itself is long gone, and only its two ends, its rules and its place in the
/// keyspace are kept.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoppedMigration {
    pub job: Uuid,
    pub source_id: Uuid,
    pub source_db: u8,
    pub target_id: Uuid,
    pub target_db: u8,
    pub pattern: Option<String>,
    pub conflict: MigrationConflict,
    pub keep_ttl: bool,
    /// Keys the run was started with as its total.
    pub total: u64,
    /// Where the stopped walk left its cursor.
    pub cursor: u64,
}

/// The handle a run reports progress under.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedMigration {
    pub job: Uuid,
    /// Keys the run intends to read, taken from the request or the estimate.
    pub total: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn estimate(source: &str, target: &str) -> MigrationEstimate {
        MigrationEstimate {
            keys: 10,
            bytes: 20,
            occupied: 0,
            sampled: 10,
            source_version: source.to_string(),
            target_version: target.to_string(),
        }
    }

    #[test]
    fn a_destination_older_than_the_source_would_refuse_the_payload() {
        assert!(estimate("7.2.4", "6.2.0").target_too_old());
        assert!(estimate("8.0.0", "7.4.1").target_too_old());
        assert!(estimate("7.3.0", "7.2.9").target_too_old());
    }

    #[test]
    fn a_destination_as_new_or_newer_accepts_the_payload() {
        assert!(!estimate("7.2.4", "7.2.4").target_too_old());
        assert!(!estimate("7.2.4", "7.4.0").target_too_old());
        assert!(!estimate("7.2.4", "8.0.0").target_too_old());
    }

    #[test]
    fn a_version_that_is_not_a_version_raises_no_alarm() {
        // Refusing to guess is the honest answer: the figures come from a
        // server that answered oddly, not from a destination that is too old.
        assert!(!estimate("", "7.2.0").target_too_old());
        assert!(!estimate("unknown", "unknown").target_too_old());
        assert!(
            !estimate("7.2", "7").target_too_old(),
            "three numbers make a version; two do not, so nothing is guessed",
        );
        assert!(
            !estimate("8.0.1", "7.2").target_too_old(),
            "a destination that did not name a patch is not called too old either",
        );
    }

    #[test]
    fn a_build_suffix_still_reads_as_a_version() {
        assert!(estimate("7.2.4-rc1", "6.2.0").target_too_old());
        assert!(!estimate("7.2.4", "7.2.4-1").target_too_old());
    }

    #[test]
    fn a_patch_difference_is_the_same_rdb_format() {
        // The RDB version moves with the minor release; a patch on either end
        // does not change what a payload is written as.
        assert!(!estimate("7.4.3", "7.4.0").target_too_old());
        assert!(!estimate("7.4.0", "7.4.3").target_too_old());
    }

    #[test]
    fn only_replacing_skips_asking_the_destination() {
        assert!(!MigrationConflict::Replace.must_ask());
        assert!(MigrationConflict::Skip.must_ask());
        assert!(MigrationConflict::Suffix.must_ask());
        assert_eq!(MigrationConflict::default(), MigrationConflict::Skip);
    }

    #[test]
    fn the_wire_names_are_the_words_the_interface_uses() {
        // Serde renames are a contract with the front end, so they are pinned.
        assert_eq!(
            serde_json::to_string(&MigrationConflict::Suffix).unwrap_or_default(),
            "\"suffix\"",
        );
        assert_eq!(
            serde_json::to_string(&MigrationMode::Rebuild).unwrap_or_default(),
            "\"rebuild\"",
        );
        let request = MigrationRequest {
            source_id: Uuid::nil(),
            source_db: 0,
            target_id: Uuid::nil(),
            target_db: 1,
            pattern: None,
            conflict: MigrationConflict::Skip,
            mode: MigrationMode::Payload,
            keep_ttl: true,
            keys_per_second: 2_000,
            verify: true,
            limit: None,
            all_dbs: false,
            expected_keys: 4_000,
        };
        let wire = serde_json::to_string(&request).unwrap_or_default();
        for name in [
            "\"sourceId\"",
            "\"mode\"",
            "\"keepTtl\"",
            "\"keysPerSecond\"",
            "\"expectedKeys\"",
        ] {
            assert!(wire.contains(name), "{wire} is missing {name}");
        }
    }

    #[test]
    fn a_walk_reports_the_total_it_was_given_and_the_names_it_kept() {
        let progress = serde_json::to_string(&MigrationProgress {
            job: Uuid::nil(),
            total: 12,
            scanned: 5,
            moved: 4,
            ..MigrationProgress::default()
        })
        .unwrap_or_default();
        for name in ["\"total\"", "\"scanned\"", "\"current\""] {
            assert!(progress.contains(name), "{progress} is missing {name}");
        }

        let stopped = StoppedMigration {
            job: Uuid::nil(),
            source_id: Uuid::nil(),
            source_db: 2,
            target_id: Uuid::nil(),
            target_db: 9,
            pattern: Some("user:*".into()),
            conflict: MigrationConflict::Suffix,
            keep_ttl: false,
            total: 900,
            cursor: 4_096,
        };
        let wire = serde_json::to_string(&stopped).unwrap_or_default();
        for name in ["\"sourceDb\"", "\"targetDb\"", "\"keepTtl\"", "\"cursor\""] {
            assert!(wire.contains(name), "{wire} is missing {name}");
        }
    }

    #[test]
    fn a_stopped_walk_names_its_failure_and_whether_a_cursor_is_left() {
        let settled = MigrationResult {
            job: Uuid::nil(),
            total: 10,
            cursor: 4_096,
            resumable: true,
            error: Some("destination refused the payload".into()),
            ..MigrationResult::default()
        };
        let wire = serde_json::to_string(&settled).unwrap_or_default();
        for name in ["\"total\"", "\"cursor\"", "\"resumable\"", "\"error\""] {
            assert!(wire.contains(name), "{wire} is missing {name}");
        }
    }

    fn task() -> MigrateTask {
        MigrateTask {
            id: Uuid::nil(),
            name: "nightly user keys".into(),
            source_id: Uuid::nil(),
            source_name: "cache-a".into(),
            source_db: 2,
            target_id: Uuid::nil(),
            target_name: "cache-b".into(),
            target_db: 5,
            pattern: Some("user:*".into()),
            conflict: MigrationConflict::Suffix,
            mode: MigrationMode::Rebuild,
            keep_ttl: false,
            keys_per_second: 500,
            verify: true,
            limit: Some(900),
            all_dbs: false,
            created_at: 1,
            updated_at: 2,
        }
    }

    #[test]
    fn a_task_asks_for_exactly_the_walk_it_describes() {
        let request = task().request(4_000);
        assert_eq!(request.source_db, 2);
        assert_eq!(request.target_db, 5);
        assert_eq!(request.pattern.as_deref(), Some("user:*"));
        assert_eq!(request.conflict, MigrationConflict::Suffix);
        assert_eq!(request.mode, MigrationMode::Rebuild);
        assert!(!request.keep_ttl);
        assert_eq!(request.keys_per_second, 500);
        assert!(request.verify);
        assert_eq!(request.limit, Some(900));
        assert_eq!(
            request.expected_keys, 4_000,
            "the estimate is the caller's, not the task's"
        );
    }

    #[test]
    fn a_settled_run_is_named_by_how_it_ended() {
        // An error outranks the rest: a walk that failed is not merely partial.
        assert_eq!(
            RunStatus::settled(Some("link died"), false, true, 4_096, true, true),
            RunStatus::Error
        );
        // A cursor left behind is a stopped run, whether or not it was stopped
        // on purpose, because that is the one that can be picked up again.
        assert_eq!(
            RunStatus::settled(None, false, true, 4_096, false, false),
            RunStatus::Stopped
        );
        assert_eq!(
            RunStatus::settled(None, false, true, 0, false, false),
            RunStatus::Cancelled,
            "a walk stopped before its first cursor starts over, not continues"
        );
        assert_eq!(
            RunStatus::settled(None, true, false, 0, true, false),
            RunStatus::Partial
        );
        assert_eq!(
            RunStatus::settled(None, true, false, 0, false, true),
            RunStatus::Partial,
            "a kept occupant is a miss even when nothing failed"
        );
        assert_eq!(
            RunStatus::settled(None, true, false, 0, false, false),
            RunStatus::Done
        );
    }

    #[test]
    fn a_run_takes_its_settled_figures_from_the_result() {
        let mut run = MigrateRun::starting(Uuid::max(), Uuid::nil(), 300, Some(Uuid::max()), 10);
        assert_eq!(run.status, RunStatus::Running);
        assert_eq!(run.finished_at, None);
        run.settled_by(
            &MigrationResult {
                job: Uuid::max(),
                total: 300,
                scanned: 300,
                moved: 297,
                skipped: 3,
                failed: 0,
                bytes: 8_192,
                conflicts: vec!["user:1".into()],
                failures: vec![MigrationFailure {
                    key: "user:9".into(),
                    reason: "the destination refused the payload".into(),
                }],
                done: true,
                ..MigrationResult::default()
            },
            20,
        );
        assert_eq!(run.status, RunStatus::Partial);
        assert_eq!(run.finished_at, Some(20));
        assert_eq!(run.started_at, 10, "a run keeps the moment it began");
        assert_eq!(run.moved, 297);
        assert_eq!(run.skipped, 3);
        assert_eq!(run.bytes, 8_192);
        assert_eq!(run.failures.len(), 1);
        assert_eq!(run.resumed_from, Some(Uuid::max()));
    }

    #[test]
    fn the_task_and_run_wire_names_are_the_words_the_interface_uses() {
        let wire = serde_json::to_string(&MigrateTask {
            id: Uuid::nil(),
            source_name: "a".into(),
            ..task()
        })
        .unwrap_or_default();
        for name in [
            "\"sourceName\"",
            "\"sourceDb\"",
            "\"targetName\"",
            "\"createdAt\"",
            "\"keysPerSecond\"",
        ] {
            assert!(wire.contains(name), "{wire} is missing {name}");
        }
        assert_eq!(
            serde_json::to_string(&RunStatus::Stopped).unwrap_or_default(),
            "\"stopped\"",
        );
        assert_eq!(
            serde_json::to_string(&RunStatus::Error).unwrap_or_default(),
            "\"error\"",
        );
        let run =
            serde_json::to_string(&MigrateRun::starting(Uuid::nil(), Uuid::nil(), 1, None, 0))
                .unwrap_or_default();
        for name in [
            "\"taskId\"",
            "\"startedAt\"",
            "\"finishedAt\"",
            "\"resumedFrom\"",
        ] {
            assert!(run.contains(name), "{run} is missing {name}");
        }
    }
}
