//! Jobs that move a selection of keys between a database and a file.
//!
//! An export writes its file chunk by chunk and an import restores chunk by
//! chunk, so both outlive the command that started them. What has to survive is
//! small: the cancel flag, and — for an import — the records a dry run staged
//! while the user decided what to do about the keys already in the way. This
//! module only holds that state; the command layer drives the work, talks to
//! Redis and the disk, and posts progress.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::RwLock;
use redis_codec::KeyRecord;
use uuid::Uuid;

/// How many jobs may run at once, across every connection.
///
/// Each one is a dedicated Redis session hammering the server plus an open file,
/// so a dozen of them is already more load than a person can watch meaningfully.
pub const MAX_JOBS: usize = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveKind {
    Export,
    Import,
    /// A dump file written back into a database.
    Restore,
}

struct Job {
    kind: ArchiveKind,
    connection: Uuid,
    /// Database the job was asked for, so a later command cannot aim the same
    /// job at a different one.
    db: u8,
    cancel: Arc<AtomicBool>,
    /// Staged by an import's dry run, taken by the run that follows it. `None`
    /// once handed over, so a second run of the same job restores nothing twice.
    staged: Option<Staged>,
    /// Staged by a dump restore's dry run: the file that was read and how many
    /// keys it holds, which is the total its progress is measured against.
    dump: Option<Dump>,
}

/// What a caller gets back when a job starts: the handle progress arrives under.
pub type JobId = Uuid;

/// The work an import staged, in the order the file held it.
#[derive(Debug, Clone)]
pub enum Staged {
    /// One record per key, each carrying a `DUMP` payload for `RESTORE`.
    Records(Vec<KeyRecord>),
    /// Commands to replay as they stand, and how many keys they name — a key
    /// takes several commands, so the count is not the length of the list.
    Commands {
        commands: Vec<Vec<Vec<u8>>>,
        keys: u64,
    },
}

impl Staged {
    /// How many keys the staged work names, which is what a run is measured
    /// against and what a licence counts.
    pub fn keys(&self) -> u64 {
        match self {
            Self::Records(records) => records.len() as u64,
            Self::Commands { keys, .. } => *keys,
        }
    }
}

/// An import's staged work, handed over as one piece so a job cannot be run by
/// two commands at once.
pub struct Pending {
    pub connection: Uuid,
    pub db: u8,
    pub staged: Staged,
}

/// A dump restore's staged work: the file its dry run read.
#[derive(Debug, Clone)]
pub struct Dump {
    pub connection: Uuid,
    pub path: PathBuf,
    /// Keys the file holds, as its analysis counted them.
    pub keys: u64,
}

#[derive(Default)]
pub struct JobRegistry {
    jobs: RwLock<HashMap<Uuid, Job>>,
}

impl JobRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Jobs already running, excluding plans that are only staged. A staged
    /// plan is not concurrent work: it becomes a run only when handed over.
    pub fn running_count(&self) -> usize {
        self.jobs
            .read()
            .values()
            .filter(|job| job.staged.is_none() && job.dump.is_none())
            .count()
    }

    /// Register an export. Nothing is staged: the keys are read as the task goes.
    pub fn begin_export(&self, connection: Uuid, db: u8) -> Result<JobId, usize> {
        self.insert(Job {
            kind: ArchiveKind::Export,
            connection,
            db,
            cancel: Arc::new(AtomicBool::new(false)),
            staged: None,
            dump: None,
        })
    }

    /// Register an import and hand it the work its dry run staged, in file order.
    pub fn stage_import(&self, connection: Uuid, db: u8, staged: Staged) -> Result<JobId, usize> {
        self.insert(Job {
            kind: ArchiveKind::Import,
            connection,
            db,
            cancel: Arc::new(AtomicBool::new(false)),
            staged: Some(staged),
            dump: None,
        })
    }

    /// Register a dump restore and give it the file its dry run read.
    pub fn stage_restore(
        &self,
        connection: Uuid,
        path: PathBuf,
        keys: u64,
    ) -> Result<JobId, usize> {
        self.insert(Job {
            kind: ArchiveKind::Restore,
            connection,
            db: 0,
            cancel: Arc::new(AtomicBool::new(false)),
            staged: None,
            dump: Some(Dump {
                connection,
                path,
                keys,
            }),
        })
    }

    fn insert(&self, job: Job) -> Result<JobId, usize> {
        let mut jobs = self.jobs.write();
        if jobs.len() >= MAX_JOBS {
            // A plan that was read but never run is not work: it holds a file
            // or a set of records a dialog staged while the person decided.
            // Dropping one of them makes room, rather than telling someone who
            // re-picked a file that the server is busy with jobs they cannot
            // see. A job that is running has already given its staged work up,
            // so it is never the one evicted.
            let staged = jobs
                .iter()
                .find(|(_, job)| job.staged.is_some() || job.dump.is_some())
                .map(|(id, _)| *id);
            match staged {
                Some(id) => {
                    jobs.remove(&id);
                }
                None => return Err(jobs.len()),
            }
        }
        let id = Uuid::new_v4();
        jobs.insert(id, job);
        Ok(id)
    }

    /// How many keys an import has staged, without consuming them. Lets a
    /// refused run leave the staging intact so the operator can retry.
    pub fn import_size(&self, id: Uuid) -> Option<usize> {
        let jobs = self.jobs.read();
        let job = jobs.get(&id)?;
        if job.kind != ArchiveKind::Import {
            return None;
        }
        job.staged.as_ref().map(|staged| staged.keys() as usize)
    }

    /// Take the work an import staged. Nothing the second time, so one dry run
    /// cannot be restored twice over.
    pub fn take_import(&self, id: Uuid) -> Option<Pending> {
        let mut jobs = self.jobs.write();
        let job = jobs.get_mut(&id)?;
        if job.kind != ArchiveKind::Import {
            return None;
        }
        let staged = job.staged.take()?;
        Some(Pending {
            connection: job.connection,
            db: job.db,
            staged,
        })
    }

    /// How many keys a staged restore holds, without consuming the file.
    pub fn restore_size(&self, id: Uuid) -> Option<u64> {
        let jobs = self.jobs.read();
        let job = jobs.get(&id)?;
        if job.kind != ArchiveKind::Restore {
            return None;
        }
        job.dump.as_ref().map(|dump| dump.keys)
    }

    /// Take the file a dump restore staged. Nothing the second time, for the
    /// same reason an import hands its records over once.
    pub fn take_restore(&self, id: Uuid) -> Option<Dump> {
        let mut jobs = self.jobs.write();
        let job = jobs.get_mut(&id)?;
        if job.kind != ArchiveKind::Restore {
            return None;
        }
        job.dump.take()
    }

    /// Ask a running job to stop between chunks. Answers false when the job has
    /// already finished, which is the same outcome as a completed cancellation.
    pub fn request_cancel(&self, id: Uuid) -> bool {
        let jobs = self.jobs.read();
        match jobs.get(&id) {
            Some(job) => {
                job.cancel.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }

    /// Whether the task driving this job must stop between two chunks: asked to
    /// cancel, or its entry is gone because the connection closed. Answers true
    /// for an unknown handle, so a job can never outrun its own registry.
    pub fn is_stopped(&self, id: Uuid) -> bool {
        self.jobs
            .read()
            .get(&id)
            .is_none_or(|job| job.cancel.load(Ordering::Relaxed))
    }

    /// Forget a finished job. Its cancel flag goes with it.
    pub fn finish(&self, id: Uuid) {
        self.jobs.write().remove(&id);
    }

    /// Cancel and drop every job of one connection. Called when a connection
    /// closes: an export writing to a file is fine to abandon, and an import
    /// restoring into a session that no longer exists cannot continue anyway.
    pub fn forget_connection(&self, connection: Uuid) -> usize {
        let mut jobs = self.jobs.write();
        let mut dropped = 0;
        jobs.retain(|_, job| {
            let keep = job.connection != connection;
            if !keep {
                job.cancel.store(true, Ordering::Relaxed);
                dropped += 1;
            }
            keep
        });
        dropped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(key: &str) -> KeyRecord {
        KeyRecord {
            key: key.to_string(),
            key_type: "string".to_string(),
            ttl_ms: 0,
            payload: vec![0x00, 0x01],
        }
    }

    fn records(names: &[&str]) -> Staged {
        Staged::Records(names.iter().map(|name| record(name)).collect())
    }

    #[test]
    fn a_staged_import_survives_until_it_is_taken() {
        let registry = JobRegistry::default();
        let connection = Uuid::new_v4();
        let job = registry
            .stage_import(connection, 7, records(&["user:1", "user:2"]))
            .expect("room for one job");

        assert!(
            registry.take_import(connection).is_none(),
            "the handle is the job, not the connection",
        );
        let pending = registry.take_import(job).expect("staged work");
        assert_eq!(pending.connection, connection);
        assert_eq!(pending.db, 7);
        assert_eq!(pending.staged.keys(), 2);
        assert!(
            registry.take_import(job).is_none(),
            "one dry run restores once",
        );
    }

    #[test]
    fn a_staged_command_replay_holds_its_commands_and_key_count() {
        let registry = JobRegistry::default();
        let connection = Uuid::new_v4();
        let commands = vec![
            vec![b"DEL".to_vec(), b"a".to_vec()],
            vec![b"RPUSH".to_vec(), b"a".to_vec(), b"1".to_vec()],
        ];
        let job = registry
            .stage_import(connection, 2, Staged::Commands { commands, keys: 1 })
            .expect("room");
        // Two commands, one key: a run is measured against keys, so the size
        // a licence counts is the smaller number.
        assert_eq!(registry.import_size(job), Some(1));
        let pending = registry.take_import(job).expect("staged");
        let Staged::Commands { commands, keys } = pending.staged else {
            panic!("a command replay should not stage records");
        };
        assert_eq!(keys, 1);
        assert_eq!(commands.len(), 2);
    }

    #[test]
    fn an_export_hands_over_no_work_and_cannot_be_run_as_an_import() {
        let registry = JobRegistry::default();
        let connection = Uuid::new_v4();
        let job = registry.begin_export(connection, 0).expect("room");
        assert!(registry.take_import(job).is_none());
        assert!(!registry.is_stopped(job), "the export may keep running");
    }

    #[test]
    fn cancelling_stops_the_running_task_and_a_finished_job_is_stopped() {
        let registry = JobRegistry::default();
        let connection = Uuid::new_v4();
        let job = registry.begin_export(connection, 3).expect("room");
        assert!(!registry.is_stopped(job));
        assert!(registry.request_cancel(job));
        assert!(registry.is_stopped(job));

        registry.finish(job);
        assert!(!registry.request_cancel(job), "nothing left to stop");
        assert!(registry.is_stopped(job), "a job that is gone is stopped");
    }

    #[test]
    fn closing_a_connection_drops_only_its_own_jobs() {
        let registry = JobRegistry::default();
        let closed = Uuid::new_v4();
        let kept = Uuid::new_v4();
        let first = registry.begin_export(closed, 0).expect("room");
        let second = registry
            .stage_import(kept, 1, records(&["a"]))
            .expect("room");

        assert_eq!(registry.forget_connection(closed), 1);
        assert!(registry.is_stopped(first), "its task must stop writing");
        assert!(
            !registry.is_stopped(second),
            "the other connection's job keeps running",
        );
        assert_eq!(registry.take_import(second).expect("kept").staged.keys(), 1);
    }

    #[test]
    fn a_staged_plan_is_dropped_before_it_blocks_a_new_one() {
        let registry = JobRegistry::default();
        let connection = Uuid::new_v4();
        let mut earlier = Vec::new();
        for _ in 0..MAX_JOBS {
            earlier.push(
                registry
                    .stage_import(connection, 0, records(&["a"]))
                    .expect("room"),
            );
        }

        // The cap is full of plans nobody ran, so a fresh one takes one of them
        // on its way in rather than refusing a dialog that just picked a file.
        let fresh = registry
            .stage_import(connection, 0, records(&["b"]))
            .expect("a staged plan makes room for another");
        let dropped = earlier
            .iter()
            .filter(|id| registry.take_import(**id).is_none())
            .count();
        assert_eq!(dropped, 1, "exactly one staged plan made way");
        assert_eq!(registry.take_import(fresh).expect("kept").staged.keys(), 1);
    }

    #[test]
    fn jobs_are_capped_so_a_runaway_selection_cannot_hog_the_server() {
        let registry = JobRegistry::default();
        let connection = Uuid::new_v4();
        let mut accepted = 0;
        for _ in 0..MAX_JOBS + 1 {
            if registry.begin_export(connection, 0).is_ok() {
                accepted += 1;
            }
        }
        assert_eq!(accepted, MAX_JOBS, "only the cap is refused");
    }
}
