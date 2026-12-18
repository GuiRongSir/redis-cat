//! Jobs that copy keys from one live database into another.
//!
//! A migration walks the source with a `SCAN` cursor, so it outlives the command
//! that started it by as long as the keyspace does. Two things have to survive
//! the task that drives it, and both are small: the flag that tells it to stop,
//! and the cursor it reached — which is what makes a stopped run resumable
//! instead of something to start over from the first key.
//!
//! A job belongs to two connections, because a migration that has lost either
//! side can neither read nor write. Closing either one stops it. A walk that
//! finishes is settled by its own task and then either dropped — the keyspace was
//! walked to the end — or left behind as an offer to come back from the cursor,
//! which somebody can take up or throw away.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::RwLock;
use redis_core::MigrationOptions;
use uuid::Uuid;

/// How many migrations may run at once, across every pair of connections.
///
/// Each one holds a session on two servers and pipelines `DUMP` and `RESTORE`
/// between them, so a handful is already more than a person can watch, and far
/// more than a server should be asked to do on someone's behalf.
pub const MAX_MIGRATIONS: usize = 4;

/// The walk a job is driving, for as long as it drives one.
struct Running {
    cancel: Arc<AtomicBool>,
}

/// The two ends a walk moves keys between: a connection and a database each.
/// A job owns one for its whole life, live or stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Route {
    pub source: Uuid,
    pub source_db: u8,
    pub target: Uuid,
    pub target_db: u8,
}

impl Route {
    /// Whether one connection is either end of this route — which is what makes
    /// closing it a reason for the walk to stop.
    fn touches(&self, connection: Uuid) -> bool {
        self.source == connection || self.target == connection
    }
}

/// What a job remembers about the pair it moves keys between, and how far its
/// last walk got.
struct Entry {
    route: Route,
    /// The saved task this run belongs to, when it was started as one. A walk
    /// without a task is still a job; it simply has no record to answer to.
    task_id: Option<Uuid>,
    options: MigrationOptions,
    total: u64,
    running: Option<Running>,
    /// The task has reported for the last time. Until it says so, a job is a
    /// walk in progress and nothing about it is up for resuming.
    settled: bool,
    /// Where the task reported its cursor last. A run that never got as far as
    /// a second round trip leaves it at the start of the keyspace, which is
    /// where a resume would go anyway.
    cursor: u64,
}

impl Entry {
    /// Whether this job is an offer to come back: its walk is over, it stopped
    /// partway through the keyspace, and nobody has taken it up yet.
    fn resumable(&self) -> bool {
        self.settled && self.running.is_none() && self.cursor != 0
    }
}

/// What a caller gets back when a walk starts: the handle progress arrives under.
pub type MigrationId = Uuid;

/// Everything a resumed run needs: the same connection pair, the same rules, and
/// the cursor the stopped walk left behind.
pub struct Resumable {
    pub route: Route,
    /// The task whose run stopped, so the resumed run is recorded under it.
    pub task_id: Option<Uuid>,
    pub options: MigrationOptions,
    pub cursor: u64,
    pub total: u64,
}

/// A stopped walk as the interface sees it: where it was going, and how far it
/// got. Enough to name the offer without promising anything still moves.
pub struct Stopped {
    pub id: MigrationId,
    pub route: Route,
    pub pattern: Option<String>,
    pub conflict: rediscat_sdk::MigrationConflict,
    pub keep_ttl: bool,
    pub cursor: u64,
    pub total: u64,
}

#[derive(Default)]
pub struct MigrationRegistry {
    jobs: RwLock<HashMap<Uuid, Entry>>,
}

impl MigrationRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Number of registered walks, used by the edition concurrency gate.
    pub fn count(&self) -> usize {
        self.jobs.read().len()
    }

    /// Register a walk about to start. It begins at `cursor`, which is where a
    /// resumed run picks up and where a first one does not: zero.
    pub fn begin(
        &self,
        route: Route,
        task_id: Option<Uuid>,
        options: MigrationOptions,
        cursor: u64,
        total: u64,
    ) -> Result<(MigrationId, Arc<AtomicBool>), usize> {
        let cancel = Arc::new(AtomicBool::new(false));
        let mut jobs = self.jobs.write();
        if jobs.len() >= MAX_MIGRATIONS {
            return Err(jobs.len());
        }
        let id = Uuid::new_v4();
        jobs.insert(
            id,
            Entry {
                route,
                task_id,
                options,
                total,
                running: Some(Running {
                    cancel: Arc::clone(&cancel),
                }),
                settled: false,
                cursor,
            },
        );
        Ok((id, cancel))
    }

    /// Drop a job whose task was never spawned. A start that fails after the
    /// job was registered but before a key was read leaves a handle nothing
    /// would ever settle, so it is dropped here rather than counted against the
    /// cap for the rest of the session.
    pub fn abandon(&self, id: Uuid) -> bool {
        let mut jobs = self.jobs.write();
        match jobs.remove(&id) {
            Some(entry) => {
                if let Some(run) = entry.running {
                    run.cancel.store(true, Ordering::Relaxed);
                }
                true
            }
            None => false,
        }
    }

    /// Where the walk has got to, reported between chunks. Answers false once the
    /// job is settled or gone, so a task cannot keep a dead handle alive.
    pub fn report_cursor(&self, id: Uuid, cursor: u64) -> bool {
        let mut jobs = self.jobs.write();
        match jobs.get_mut(&id) {
            Some(entry) if entry.running.is_some() && !entry.settled => {
                entry.cursor = cursor;
                true
            }
            _ => false,
        }
    }

    /// The walk has reported for the last time. The job stays either way: what
    /// it is worth keeping for is decided by [`MigrationRegistry::settle`].
    pub fn finish(&self, id: Uuid) {
        let mut jobs = self.jobs.write();
        if let Some(entry) = jobs.get_mut(&id) {
            entry.running = None;
            entry.settled = true;
        }
    }

    /// The cursor a walk last left behind, which is how a task that failed
    /// between two chunks can say where it stopped without a tally to hand.
    /// Answers `0` for a job that is gone, so nothing pretends to be resumable.
    pub fn cursor_of(&self, id: Uuid) -> u64 {
        self.jobs
            .read()
            .get(&id)
            .map(|entry| entry.cursor)
            .unwrap_or(0)
    }

    /// Drop a settled job. Answers false while a walk is still running, and for
    /// a job that is no longer an offer to resume — which is the case a finished
    /// keyspace lands in, and the one a withdrawn offer leaves behind.
    pub fn settle(&self, id: Uuid) -> bool {
        let mut jobs = self.jobs.write();
        let drop_it = jobs
            .get(&id)
            .is_some_and(|entry| entry.settled && !entry.resumable());
        if drop_it {
            jobs.remove(&id);
        }
        drop_it
    }

    /// The stopped walks this registry is holding an offer to resume.
    pub fn stopped(&self) -> Vec<Stopped> {
        let jobs = self.jobs.read();
        let mut offers: Vec<Stopped> = jobs
            .iter()
            .filter(|(_, entry)| entry.resumable())
            .map(|(id, entry)| Stopped {
                id: *id,
                route: entry.route,
                pattern: entry.options.pattern.clone(),
                conflict: entry.options.conflict,
                keep_ttl: entry.options.keep_ttl,
                cursor: entry.cursor,
                total: entry.total,
            })
            .collect();
        // The offers are named by the pair they move between and the cursor they
        // left, which is all a panel needs to show them; the order they were
        // started in is not something a hash map keeps, so none is pretended.
        offers.sort_by_key(|offer| offer.cursor);
        offers
    }

    /// Take a stopped walk to run it again. The job goes with it, so one cursor
    /// cannot be resumed twice over; the resumed run is a new handle.
    pub fn take_resumable(&self, id: Uuid) -> Option<Resumable> {
        let mut jobs = self.jobs.write();
        if !jobs.get(&id).is_some_and(Entry::resumable) {
            return None;
        }
        let entry = jobs.remove(&id)?;
        Some(Resumable {
            route: entry.route,
            task_id: entry.task_id,
            options: entry.options,
            cursor: entry.cursor,
            total: entry.total,
        })
    }

    /// Withdraw a stopped walk's offer without resuming it. What already moved
    /// stays moved, because a migration never takes anything back.
    pub fn discard(&self, id: Uuid) -> bool {
        let mut jobs = self.jobs.write();
        match jobs.get(&id) {
            Some(entry) if entry.settled => {
                jobs.remove(&id);
                true
            }
            _ => false,
        }
    }

    /// Ask a running walk to stop between two chunks. Answers false when it has
    /// already settled, which is the same outcome as a completed cancellation.
    pub fn request_cancel(&self, id: Uuid) -> bool {
        let jobs = self.jobs.read();
        match jobs.get(&id).and_then(|entry| entry.running.as_ref()) {
            Some(run) => {
                run.cancel.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }

    /// Cancel and drop every job one connection is part of. Called when either
    /// side closes: a walk that cannot read, or cannot write, is a walk that has
    /// to stop, and a stopped run whose only remaining half is gone has nowhere
    /// to resume to.
    pub fn forget_connection(&self, connection: Uuid) -> usize {
        let mut jobs = self.jobs.write();
        let mut dropped = 0;
        jobs.retain(|_, entry| {
            let mine = entry.route.touches(connection);
            if mine {
                if let Some(run) = &entry.running {
                    run.cancel.store(true, Ordering::Relaxed);
                }
                dropped += 1;
            }
            !mine
        });
        dropped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(source: Uuid, target: Uuid) -> Route {
        Route {
            source,
            source_db: 3,
            target,
            target_db: 7,
        }
    }

    fn begin(registry: &MigrationRegistry, source: Uuid, target: Uuid) -> MigrationId {
        registry
            .begin(
                route(source, target),
                None,
                MigrationOptions::default(),
                0,
                100,
            )
            .expect("room for one walk")
            .0
    }

    #[test]
    fn a_walk_that_stopped_with_a_cursor_offers_to_come_back() {
        let registry = MigrationRegistry::new();
        let (source, target) = (Uuid::new_v4(), Uuid::new_v4());
        let job = begin(&registry, source, target);

        registry.report_cursor(job, 4_096);
        registry.finish(job);
        assert!(
            !registry.settle(job),
            "a stopped walk is an offer, not a leftover"
        );
        let pending = registry.take_resumable(job).expect("the cursor it left");
        assert_eq!(pending.route, route(source, target));
        assert_eq!(pending.route.source_db, 3);
        assert_eq!(pending.route.target_db, 7);
        assert_eq!(pending.cursor, 4_096);
        assert_eq!(pending.total, 100);
        assert_eq!(
            pending.options.keys_per_second, 2_000,
            "the rules are the ones the run was started with",
        );
        assert!(
            registry.take_resumable(job).is_none(),
            "one stopped walk resumes once",
        );
    }

    #[test]
    fn a_walk_that_finished_the_keyspace_leaves_nothing_behind() {
        let registry = MigrationRegistry::new();
        let (source, target) = (Uuid::new_v4(), Uuid::new_v4());
        let job = begin(&registry, source, target);
        registry.report_cursor(job, 4_096);
        registry.report_cursor(job, 0);
        registry.finish(job);
        assert!(registry.settle(job), "the offer was never made");

        assert!(
            registry.take_resumable(job).is_none(),
            "nothing left to walk"
        );
        assert!(!registry.request_cancel(job), "and has no walk to stop");
    }

    #[test]
    fn a_walk_cancelled_before_its_first_round_trip_has_no_cursor_to_offer() {
        let registry = MigrationRegistry::new();
        let (source, target) = (Uuid::new_v4(), Uuid::new_v4());
        let job = begin(&registry, source, target);
        registry.finish(job);
        assert!(registry.settle(job));
        assert!(
            registry.take_resumable(job).is_none(),
            "a run that never got into the keyspace restarts from the start",
        );
    }

    #[test]
    fn a_live_walk_is_neither_resumable_nor_withdrawable() {
        let registry = MigrationRegistry::new();
        let (source, target) = (Uuid::new_v4(), Uuid::new_v4());
        let job = begin(&registry, source, target);
        registry.report_cursor(job, 4_096);

        assert!(
            registry.take_resumable(job).is_none(),
            "it is still walking"
        );
        assert!(!registry.discard(job), "and its cursor is not up for grabs");
        assert!(!registry.settle(job), "it cannot be dropped while it runs");
        assert!(registry.stopped().is_empty(), "and is not an offer yet");
        assert!(
            registry.request_cancel(job),
            "what it accepts is a cancellation"
        );
    }

    #[test]
    fn the_offers_a_registry_holds_are_the_ones_a_panel_can_list() {
        let registry = MigrationRegistry::new();
        let source = Uuid::new_v4();
        let resumable = begin(&registry, source, Uuid::new_v4());
        registry.report_cursor(resumable, 8_192);
        registry.finish(resumable);
        registry.settle(resumable);
        let finished = begin(&registry, source, Uuid::new_v4());
        registry.finish(finished);
        registry.settle(finished);

        let offers = registry.stopped();
        assert_eq!(
            offers.len(),
            1,
            "only the walk that stopped partway is offered"
        );
        assert_eq!(offers[0].id, resumable);
        assert_eq!(offers[0].route.source, source);
        assert_eq!(offers[0].route.source_db, 3);
        assert_eq!(offers[0].route.target_db, 7);
        assert_eq!(offers[0].cursor, 8_192);
        assert_eq!(offers[0].total, 100);
        assert!(
            offers[0].pattern.is_none(),
            "the whole database was the plan"
        );
    }

    #[test]
    fn a_failed_task_can_ask_where_its_walk_last_stopped() {
        let registry = MigrationRegistry::new();
        let (source, target) = (Uuid::new_v4(), Uuid::new_v4());
        let job = begin(&registry, source, target);
        assert_eq!(
            registry.cursor_of(job),
            0,
            "it has not reported a cursor yet"
        );
        registry.report_cursor(job, 8_192);
        assert_eq!(registry.cursor_of(job), 8_192, "and now it can be named");
        registry.finish(job);
        registry.discard(job);
        assert_eq!(
            registry.cursor_of(job),
            0,
            "a withdrawn offer leaves no cursor behind"
        );
    }

    #[test]
    fn cancelling_stops_the_driving_task() {
        let registry = MigrationRegistry::new();
        let (source, target) = (Uuid::new_v4(), Uuid::new_v4());
        let (job, cancel) = registry
            .begin(
                Route {
                    source,
                    source_db: 0,
                    target,
                    target_db: 1,
                },
                None,
                MigrationOptions::default(),
                0,
                1,
            )
            .expect("room for one walk");
        assert!(!cancel.load(Ordering::Relaxed), "the walk may keep running");
        assert!(registry.request_cancel(job));
        assert!(cancel.load(Ordering::Relaxed), "the task sees its own flag");
        assert!(
            !registry.request_cancel(Uuid::new_v4()),
            "an unknown handle has nothing to stop",
        );
    }

    #[test]
    fn closing_either_end_of_a_migration_stops_it_and_withdraws_the_offer() {
        let registry = MigrationRegistry::new();
        let source = Uuid::new_v4();
        let target = Uuid::new_v4();
        let (job, cancel) = registry
            .begin(
                route(source, target),
                None,
                MigrationOptions::default(),
                0,
                100,
            )
            .expect("room for one walk");
        registry.report_cursor(job, 4_096);
        let (_untouched, untouched_cancel) = registry
            .begin(
                Route {
                    source: Uuid::new_v4(),
                    source_db: 0,
                    target: Uuid::new_v4(),
                    target_db: 1,
                },
                None,
                MigrationOptions::default(),
                0,
                1,
            )
            .expect("room for a second walk");

        assert_eq!(
            registry.forget_connection(target),
            1,
            "the destination is half the job"
        );
        assert!(
            cancel.load(Ordering::Relaxed),
            "and its walk is told to stop"
        );
        assert!(
            registry.take_resumable(job).is_none(),
            "an offer whose source is gone is withdrawn with it",
        );
        assert!(
            !untouched_cancel.load(Ordering::Relaxed),
            "another pair keeps walking",
        );
    }

    #[test]
    fn walks_are_capped_so_a_runaway_batch_cannot_hog_two_servers() {
        let registry = MigrationRegistry::new();
        let source = Uuid::new_v4();
        let mut accepted = 0;
        for _ in 0..MAX_MIGRATIONS + 2 {
            if registry
                .begin(
                    Route {
                        source,
                        source_db: 0,
                        target: Uuid::new_v4(),
                        target_db: 1,
                    },
                    None,
                    MigrationOptions::default(),
                    0,
                    1,
                )
                .is_ok()
            {
                accepted += 1;
            }
        }
        assert_eq!(accepted, MAX_MIGRATIONS, "only the cap is refused");
    }

    #[test]
    fn a_job_that_was_never_driven_is_dropped_rather_than_counted() {
        let registry = MigrationRegistry::new();
        let (source, target) = (Uuid::new_v4(), Uuid::new_v4());
        let job = begin(&registry, source, target);
        assert!(registry.abandon(job), "a registered handle is dropped");
        assert!(!registry.abandon(job), "and only once");
        assert_eq!(registry.cursor_of(job), 0, "nothing of it is left behind");
    }

    #[test]
    fn the_task_a_run_belongs_to_survives_its_stop_and_resume() {
        let registry = MigrationRegistry::new();
        let (source, target) = (Uuid::new_v4(), Uuid::new_v4());
        let task = Uuid::new_v4();
        let (job, _cancel) = registry
            .begin(
                route(source, target),
                Some(task),
                MigrationOptions::default(),
                0,
                100,
            )
            .expect("room for one walk");
        registry.report_cursor(job, 4_096);
        registry.finish(job);
        let offers = registry.stopped();
        assert_eq!(offers.len(), 1);
        let pending = registry.take_resumable(job).expect("the cursor it left");
        assert_eq!(
            pending.task_id,
            Some(task),
            "a resumed run is recorded under the same task",
        );
    }

    #[test]
    fn a_report_from_a_walk_whose_connection_closed_is_not_taken() {
        let registry = MigrationRegistry::new();
        let (source, target) = (Uuid::new_v4(), Uuid::new_v4());
        let job = begin(&registry, source, target);
        registry.forget_connection(source);
        assert!(
            !registry.report_cursor(job, 512),
            "a task that lost its source cannot park a cursor anywhere",
        );
    }
}
