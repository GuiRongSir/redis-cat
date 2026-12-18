//! Live `MONITOR` readers, one socket per Redis connection.
//!
//! A monitoring socket is never answered again, so it cannot be the session pool
//! and it cannot be shared: exactly one task owns it, and commands reach that
//! task through a channel instead of a lock — holding one across I/O would let a
//! busy server stall every other panel.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::RwLock;
use tokio::sync::mpsc;
use uuid::Uuid;

/// Instructions from an IPC command to the task that owns the socket.
pub enum MonitorControl {
    /// Stop pushing lines to the interface, but keep reading the socket: a
    /// paused feed must not turn into a blocked server client.
    Pause,
    Resume,
    /// Close the socket and forget this connection.
    Stop,
}

struct Entry {
    control: mpsc::UnboundedSender<MonitorControl>,
    generation: u64,
}

/// The slot a new reader took, and what came with it.
pub struct Claimed {
    pub control: mpsc::UnboundedReceiver<MonitorControl>,
    /// Marks this reader in the registry, so only it can free the slot again.
    pub generation: u64,
}

/// Per-connection monitor sockets.
#[derive(Default)]
pub struct MonitorRegistry {
    entries: RwLock<HashMap<Uuid, Entry>>,
    generations: AtomicU64,
}

impl MonitorRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes the slot for one connection, retiring whatever reader held it.
    ///
    /// Starting is deliberately idempotent rather than an error: a reader that
    /// outlived its interface would leave a connection unmonitable with no way
    /// for the user to notice, so the stream goes to whoever asked last.
    pub fn claim(&self, id: Uuid) -> Claimed {
        let mut entries = self.entries.write();
        let previous = entries.remove(&id);
        let generation = self.generations.fetch_add(1, Ordering::Relaxed) + 1;
        let (control, receiver) = mpsc::unbounded_channel();
        entries.insert(
            id,
            Entry {
                control,
                generation,
            },
        );
        if let Some(previous) = previous {
            let _ = previous.control.send(MonitorControl::Stop);
        }
        Claimed {
            control: receiver,
            generation,
        }
    }

    /// Forwards one instruction. A reader whose task already exited is removed
    /// here, so the registry cannot claim something is streaming when it is not.
    pub fn command(&self, id: Uuid, control: MonitorControl) -> bool {
        let mut entries = self.entries.write();
        let Some(entry) = entries.get_mut(&id) else {
            return false;
        };
        if entry.control.send(control).is_ok() {
            return true;
        }
        entries.remove(&id);
        false
    }

    pub fn running(&self, id: Uuid) -> bool {
        self.entries.read().contains_key(&id)
    }

    /// Stops a connection's reader and reports whether one was reading.
    ///
    /// A task that already exited still had the slot until now, so the answer is
    /// about what was registered rather than whether the instruction landed.
    pub fn stop(&self, id: Uuid) -> bool {
        let previous = self.entries.write().remove(&id);
        if let Some(entry) = &previous {
            let _ = entry.control.send(MonitorControl::Stop);
        }
        previous.is_some()
    }

    /// Frees the slot when the reader itself ends — a socket closed by the
    /// server, or an interface that went away. A stale reader that is being
    /// replaced must not take the new one's slot with it, so only its own
    /// generation is removed.
    pub fn release(&self, id: Uuid, generation: u64) {
        let mut entries = self.entries.write();
        if entries
            .get(&id)
            .is_some_and(|entry| entry.generation == generation)
        {
            entries.remove(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_reader_gets_the_socket_and_nothing_is_running_before_it() {
        let id = Uuid::new_v4();
        let registry = MonitorRegistry::new();
        assert!(!registry.running(id));
        assert!(!registry.command(id, MonitorControl::Pause));

        let claimed = registry.claim(id);
        assert!(registry.running(id));
        // The slot was held, so stopping it is something that happened.
        assert!(registry.stop(id));
        assert!(!registry.running(id));
        // Nothing is left to stop.
        assert!(!registry.stop(id));
        drop(claimed);
    }

    #[test]
    fn starting_again_hands_the_stream_to_the_reader_that_asked_last() {
        let id = Uuid::new_v4();
        let registry = MonitorRegistry::new();
        let mut first = registry.claim(id);
        let second = registry.claim(id);
        assert_ne!(first.generation, second.generation);
        assert!(registry.running(id));
        // The retired reader is told to stop, which is how its socket is closed.
        assert!(matches!(first.control.try_recv(), Ok(MonitorControl::Stop)));
        drop(second);
    }

    #[test]
    fn instructions_reach_the_reader_that_holds_the_slot() {
        let id = Uuid::new_v4();
        let registry = MonitorRegistry::new();
        let claimed = registry.claim(id);
        let mut receiver = claimed.control;
        for instruction in [
            MonitorControl::Pause,
            MonitorControl::Resume,
            MonitorControl::Stop,
        ] {
            assert!(registry.command(id, instruction));
        }
        // The channel keeps them in order, so the reader cannot see a resume it
        // never asked for before the pause that came first.
        assert!(matches!(receiver.try_recv(), Ok(MonitorControl::Pause)));
        assert!(matches!(receiver.try_recv(), Ok(MonitorControl::Resume)));
        assert!(matches!(receiver.try_recv(), Ok(MonitorControl::Stop)));
        drop(receiver);
    }

    #[test]
    fn a_dead_reader_is_forgotten_when_next_it_is_addressed() {
        let id = Uuid::new_v4();
        let registry = MonitorRegistry::new();
        let claimed = registry.claim(id);
        // The task exited without releasing its slot: the receiver goes away.
        drop(claimed.control);
        assert!(registry.running(id));
        assert!(!registry.command(id, MonitorControl::Resume));
        assert!(!registry.running(id));
    }

    #[test]
    fn a_reader_only_frees_the_slot_it_still_owns() {
        let id = Uuid::new_v4();
        let registry = MonitorRegistry::new();
        let first = registry.claim(id);
        let second = registry.claim(id);
        // The replaced reader exiting late must not take the new slot with it.
        registry.release(id, first.generation);
        assert!(registry.running(id));
        registry.release(id, second.generation);
        assert!(!registry.running(id));
        // Releasing a slot nobody holds is nothing to report.
        registry.release(id, second.generation);
    }

    #[test]
    fn one_connection_stopping_leaves_another_streaming() {
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let registry = MonitorRegistry::new();
        let _ = registry.claim(first);
        let _ = registry.claim(second);
        assert!(registry.stop(first));
        assert!(registry.running(second));
    }
}
