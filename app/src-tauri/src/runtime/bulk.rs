//!
//! A bulk delete or expiry runs as one job rather than one command per slice:
//! the loop lives on its own task, so a selection of a million keys costs the
//! window one call and reports itself through events. What has to survive
//! between the command that starts it and the task driving it is small: just
//! the cancel flag. This module only holds that state; the command layer does
//! the work.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::RwLock;
use uuid::Uuid;

/// How many bulk writes may run at once, across every connection.
///
/// Each one is a dedicated session streaming `UNLINK`s or `PEXPIRE`s at the
/// server; a handful at once is already more traffic than a person can follow,
/// and the cap keeps a stray click from opening a dozen sweeps over one
/// database.
pub const MAX_BULKS: usize = 4;

/// What a caller gets back when a job starts: the handle progress arrives under.
pub type BulkId = Uuid;

struct Job {
    connection: Uuid,
    cancel: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct BulkRegistry {
    jobs: RwLock<HashMap<Uuid, Job>>,
}

impl BulkRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Number of live jobs, used by the edition concurrency gate.
    pub fn count(&self) -> usize {
        self.jobs.read().len()
    }

    /// Register a job. Answers the occupancy when the cap is reached.
    pub fn begin(&self, connection: Uuid) -> Result<BulkId, usize> {
        let mut jobs = self.jobs.write();
        if jobs.len() >= MAX_BULKS {
            return Err(jobs.len());
        }
        let id = Uuid::new_v4();
        jobs.insert(
            id,
            Job {
                connection,
                cancel: Arc::new(AtomicBool::new(false)),
            },
        );
        Ok(id)
    }

    /// Ask a running job to stop between two slices. Answers false when the job
    /// has already finished, which is the same outcome as a completed stop.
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

    /// Whether the task driving this job must stop before its next slice: asked
    /// to stop, or its entry is gone because the connection closed. Answers true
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

    /// Stop and drop every job of one connection. Called when a connection
    /// closes: the session the job was streaming through no longer exists.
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

    #[test]
    fn cancelling_stops_the_running_task_and_a_finished_job_is_stopped() {
        let registry = BulkRegistry::default();
        let job = registry.begin(Uuid::new_v4()).expect("room");
        assert!(!registry.is_stopped(job));
        assert!(registry.request_cancel(job));
        assert!(registry.is_stopped(job));

        registry.finish(job);
        assert!(!registry.request_cancel(job), "nothing left to stop");
        assert!(registry.is_stopped(job), "a job that is gone is stopped");
    }

    #[test]
    fn closing_a_connection_stops_only_its_own_jobs() {
        let registry = BulkRegistry::default();
        let closed = Uuid::new_v4();
        let kept = Uuid::new_v4();
        let first = registry.begin(closed).expect("room");
        let second = registry.begin(kept).expect("room");

        assert_eq!(registry.forget_connection(closed), 1);
        assert!(registry.is_stopped(first));
        assert!(!registry.is_stopped(second), "the other job keeps running");
    }

    #[test]
    fn jobs_are_capped_so_a_stray_click_cannot_pile_up_sweeps() {
        let registry = BulkRegistry::default();
        let connection = Uuid::new_v4();
        let mut accepted = 0;
        for _ in 0..MAX_BULKS + 1 {
            if registry.begin(connection).is_ok() {
                accepted += 1;
            }
        }
        assert_eq!(accepted, MAX_BULKS, "only the cap is refused");
    }
}
