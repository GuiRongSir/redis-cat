//! Live pub/sub subscriber connections, one socket per Redis connection.
//!
//! A subscribed Redis socket stops answering ordinary commands, so it can never
//! be the session pool — this registry owns the dedicated socket's bookkeeping
//! while the driving task lives in `commands::pubsub`. Commands and messages
//! would fight over one `Subscriber`, so instructions travel through a channel
//! and the task owns the socket outright: no lock is ever held across I/O.

use std::collections::HashMap;

use parking_lot::RwLock;
use rediscat_sdk::PubSubSubscription;
use tokio::sync::mpsc;
use uuid::Uuid;

/// Subscriptions one connection may hold at a time. Every one of them rides a
/// real server client, so an unbounded list could exhaust the connection budget
/// of a server the user does not own. Kept visible so a command's error message
/// cannot drift from the check.
pub const MAX_SUBSCRIPTIONS: usize = 64;

/// Instructions from an IPC command to the task that owns the socket.
pub enum Control {
    Subscribe(PubSubSubscription),
    Unsubscribe(PubSubSubscription),
    /// Close the socket and forget this connection.
    Close,
}

struct Entry {
    control: mpsc::UnboundedSender<Control>,
    subscriptions: Vec<PubSubSubscription>,
}

/// Who has to act on a `subscribe` request.
pub enum Claim {
    /// The command must open a socket and start the task that reads `control`.
    Start {
        control: mpsc::UnboundedReceiver<Control>,
    },
    /// A task already owns the socket and has been handed the subscription.
    Added,
    /// The subscription was already held, so nothing was sent.
    Duplicate,
    /// Too many subscriptions on this connection.
    Full,
    /// The socket was closing while the claim was made; nothing is subscribed.
    Detached,
}

/// Per-connection subscriber sockets and the subscriptions held on them.
#[derive(Default)]
pub struct PubSubRegistry {
    entries: RwLock<HashMap<Uuid, Entry>>,
}

impl PubSubRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes the slot for one subscription before anything is connected, so two
    /// concurrent first subscribes can never each open a socket for the same
    /// connection.
    pub fn claim(&self, id: Uuid, subscription: PubSubSubscription) -> Claim {
        let mut entries = self.entries.write();
        if let Some(entry) = entries.get_mut(&id) {
            if entry.subscriptions.contains(&subscription) {
                return Claim::Duplicate;
            }
            if entry.subscriptions.len() >= MAX_SUBSCRIPTIONS {
                return Claim::Full;
            }
            entry.subscriptions.push(subscription.clone());
            // The task drops its entry before exiting, so a closed channel only
            // happens in the window between "socket died" and "entry removed".
            if entry
                .control
                .send(Control::Subscribe(subscription))
                .is_err()
            {
                entries.remove(&id);
                return Claim::Detached;
            }
            return Claim::Added;
        }
        let (control, receiver) = mpsc::unbounded_channel();
        entries.insert(
            id,
            Entry {
                control,
                subscriptions: vec![subscription],
            },
        );
        Claim::Start { control: receiver }
    }

    /// Drops one subscription and tells the task. Returns what is still held,
    /// which is empty when the caller should close the socket.
    pub fn release(&self, id: Uuid, subscription: &PubSubSubscription) -> Vec<PubSubSubscription> {
        let mut entries = self.entries.write();
        let Some(entry) = entries.get_mut(&id) else {
            return Vec::new();
        };
        let before = entry.subscriptions.len();
        entry.subscriptions.retain(|held| held != subscription);
        if entry.subscriptions.len() != before {
            let _ = entry
                .control
                .send(Control::Unsubscribe(subscription.clone()));
        }
        entry.subscriptions.clone()
    }

    pub fn subscriptions(&self, id: Uuid) -> Vec<PubSubSubscription> {
        self.entries
            .read()
            .get(&id)
            .map(|entry| entry.subscriptions.clone())
            .unwrap_or_default()
    }

    /// Closes a connection's socket and returns the subscriptions it dropped,
    /// so the caller can tell the interface what went silent.
    pub fn close(&self, id: Uuid) -> Vec<PubSubSubscription> {
        let dropped = self.entries.write().remove(&id);
        match dropped {
            Some(entry) => {
                let _ = entry.control.send(Control::Close);
                entry.subscriptions
            }
            None => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn channel(name: &str) -> PubSubSubscription {
        PubSubSubscription {
            name: name.to_string(),
            pattern: false,
        }
    }

    #[test]
    fn first_claim_hands_over_the_socket_to_create() {
        let id = Uuid::new_v4();
        let registry = PubSubRegistry::new();
        assert!(registry.subscriptions(id).is_empty());
        assert!(matches!(
            registry.claim(id, channel("news")),
            Claim::Start { .. }
        ));
        assert_eq!(registry.subscriptions(id), vec![channel("news")]);
    }

    #[test]
    fn running_sockets_take_extra_channels_and_ignore_repeats() {
        let id = Uuid::new_v4();
        let registry = PubSubRegistry::new();
        let Claim::Start { control } = registry.claim(id, channel("news")) else {
            panic!("first claim should need a socket");
        };
        // The receiver is what keeps the channel open; hold it like the task would.
        assert!(matches!(
            registry.claim(id, channel("alerts")),
            Claim::Added
        ));
        assert!(matches!(
            registry.claim(id, channel("news")),
            Claim::Duplicate
        ));
        assert_eq!(
            registry.subscriptions(id),
            vec![channel("news"), channel("alerts")]
        );
        let _ = registry.close(id);
        // A closed connection starts over rather than reusing a dead socket.
        assert!(matches!(
            registry.claim(id, channel("news")),
            Claim::Start { .. }
        ));
        drop(control);
    }

    #[test]
    fn a_closed_channel_detaches_the_claim() {
        let id = Uuid::new_v4();
        let registry = PubSubRegistry::new();
        let Claim::Start { control } = registry.claim(id, channel("news")) else {
            panic!("first claim should need a socket");
        };
        // Simulate the subscriber task exiting: its receiver goes away while the
        // entry is still registered.
        drop(control);
        assert!(matches!(
            registry.claim(id, channel("alerts")),
            Claim::Detached
        ));
        assert!(registry.subscriptions(id).is_empty());
    }

    #[test]
    fn subscriptions_are_capped() {
        let id = Uuid::new_v4();
        let registry = PubSubRegistry::new();
        let Claim::Start {
            control: _keep_alive,
        } = registry.claim(id, channel("first"))
        else {
            panic!("first claim should need a socket");
        };
        for index in 1..MAX_SUBSCRIPTIONS {
            let name = format!("channel:{index}");
            let claimed = registry.claim(id, channel(&name));
            assert!(
                matches!(claimed, Claim::Added),
                "slot {index} should be free"
            );
        }
        assert!(matches!(registry.claim(id, channel("over")), Claim::Full));
        assert_eq!(registry.subscriptions(id).len(), MAX_SUBSCRIPTIONS);
    }

    #[test]
    fn releasing_reports_what_survives_and_close_reports_everything() {
        let id = Uuid::new_v4();
        let registry = PubSubRegistry::new();
        let Claim::Start {
            control: _keep_alive,
        } = registry.claim(id, channel("news"))
        else {
            panic!("first claim should need a socket");
        };
        registry.claim(
            id,
            PubSubSubscription {
                name: "news.*".to_string(),
                pattern: true,
            },
        );

        // An exact channel and a glob over the same name are different holds.
        assert_eq!(registry.release(id, &channel("news")).len(), 1);
        // Releasing what is no longer held changes nothing.
        assert_eq!(registry.release(id, &channel("news")).len(), 1);

        let dropped = registry.close(id);
        assert_eq!(dropped.len(), 1);
        assert!(dropped[0].pattern);
        assert!(registry.subscriptions(id).is_empty());
        // Closing an already silent connection drops nothing.
        assert!(registry.close(id).is_empty());
    }

    #[test]
    fn one_connection_closing_leaves_another_running() {
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let registry = PubSubRegistry::new();
        let _ = registry.claim(first, channel("news"));
        let _ = registry.claim(second, channel("alerts"));
        assert_eq!(registry.close(first).len(), 1);
        assert_eq!(registry.subscriptions(second), vec![channel("alerts")]);
    }
}
