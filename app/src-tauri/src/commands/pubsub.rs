//! Live publish/subscribe for one connection.
//!
//! Subscribing needs a socket that hears nothing but messages, so it is opened
//! apart from the session pool and driven by a task that owns it for as long as
//! the connection holds at least one subscription. `PUBLISH` and the `PUBSUB`
//! introspection are ordinary commands and keep using the pooled session.

use std::sync::Arc;
use std::time::Duration;

use redis_core::{ConnectSecrets, CoreError, Subscriber};
use rediscat_sdk::{
    ConnectionProfile, ErrorCode, IpcError, PubSubMessage, PubSubOverview, PubSubSubscription,
};
use serde::Serialize;
use tauri::{Emitter, State};
use tokio::sync::mpsc;
use uuid::Uuid;

use super::connection::resolve_credentials;
use super::server::admin_session;
use crate::runtime::{Claim, Control, MAX_SUBSCRIPTIONS, PubSubRegistry};
use crate::state::AppState;

/// Messages pushed at once. A hot channel outproduces the interface by orders
/// of magnitude, and one event per message spends the webview's time on rows
/// nobody can read that fast.
///
/// This caps how long a single event lasts, not how much a frame has to chew:
/// the interface gathers pushes into a frame of its own, so a burst arrives as
/// one commit either way. A push this size parses in well under a millisecond.
pub const BATCH_LIMIT: usize = 500;

/// How long a partly filled batch waits before it goes anyway, so a quiet
/// stretch still arrives at once instead of waiting for a full batch.
///
/// Half a display frame. The interface commits once per frame regardless, so
/// this only shortens what a lone message waits — and the stretch in which a
/// reader who just emptied the feed can still be handed a message that was
/// already on its way.
pub const BATCH_WINDOW: Duration = Duration::from_millis(8);

/// One push of the live feed: every message read since the last push.
pub const MESSAGES_EVENT: &str = "pubsub://messages";

/// The subscriber socket went away, together with what it used to hear.
pub const DROPPED_EVENT: &str = "pubsub://dropped";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MessagesEvent {
    id: Uuid,
    /// Oldest first: a batch is always a run of one socket's stream, so the
    /// interface can append it as it stands.
    messages: Vec<PubSubMessage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DroppedEvent {
    id: Uuid,
    /// What stopped hearing, so the interface can show which subscriptions went
    /// silent instead of leaving a list that quietly stops updating.
    subscriptions: Vec<PubSubSubscription>,
    reason: String,
}

/// What the socket has read and the interface has not been told yet.
#[derive(Default)]
struct Batch {
    messages: Vec<PubSubMessage>,
}

impl Batch {
    fn is_empty(&self) -> bool {
        self.messages.is_empty()
    }

    /// Takes one message off the socket. Returns whether the batch is now full
    /// and has to go before its deadline.
    fn ingest(&mut self, message: PubSubMessage) -> bool {
        self.messages.push(message);
        self.messages.len() >= BATCH_LIMIT
    }

    /// Hands the batch over, oldest first. `false` means the emitter could not
    /// deliver it: a stream nobody can receive must not keep the socket open.
    fn push(&mut self, app: &tauri::AppHandle, id: Uuid) -> bool {
        if self.messages.is_empty() {
            return true;
        }
        let batch = MessagesEvent {
            id,
            messages: std::mem::take(&mut self.messages),
        };
        if let Err(error) = app.emit(MESSAGES_EVENT, batch) {
            tracing::warn!(%id, %error, "pub/sub batch could not be delivered");
            return false;
        }
        true
    }
}

fn emit_dropped(
    app: &tauri::AppHandle,
    id: Uuid,
    subscriptions: &[PubSubSubscription],
    reason: &str,
) {
    if let Err(error) = app.emit(
        DROPPED_EVENT,
        DroppedEvent {
            id,
            subscriptions: subscriptions.to_vec(),
            reason: reason.to_string(),
        },
    ) {
        tracing::warn!(%id, %error, "pub/sub status listener unavailable");
    }
}

fn no_session_error(id: Uuid) -> IpcError {
    IpcError::new(
        ErrorCode::NotFound,
        format!("no live session for connection {id}; connect first"),
    )
}

/// A name the server can actually match. Surrounding space is almost always a
/// paste artefact rather than part of the channel someone meant to hear.
fn validated(subscription: PubSubSubscription) -> Result<PubSubSubscription, IpcError> {
    let name = subscription.name.trim().to_string();
    if name.is_empty() {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "channel or pattern name cannot be empty",
        ));
    }
    Ok(PubSubSubscription {
        name,
        pattern: subscription.pattern,
    })
}

/// Profile and secrets for a dedicated subscriber socket. The connection has
/// to be live already: subscribing from a closed tab would leave a socket no
/// command can reach again.
async fn subscriber_target(
    state: &AppState,
    id: Uuid,
) -> Result<(ConnectionProfile, ConnectSecrets), IpcError> {
    if state.sessions.any_session(id).is_none() {
        return Err(no_session_error(id));
    }
    resolve_credentials(state, id).await
}

async fn listen(
    subscriber: &mut Subscriber,
    subscription: &PubSubSubscription,
) -> Result<(), CoreError> {
    if subscription.pattern {
        subscriber.psubscribe(&subscription.name).await
    } else {
        subscriber.subscribe(&subscription.name).await
    }
}

async fn silence(
    subscriber: &mut Subscriber,
    subscription: &PubSubSubscription,
) -> Result<(), CoreError> {
    if subscription.pattern {
        subscriber.punsubscribe(&subscription.name).await
    } else {
        subscriber.unsubscribe(&subscription.name).await
    }
}

/// Closes the socket and reports what stopped hearing.
fn drop_socket(app: &tauri::AppHandle, registry: &PubSubRegistry, id: Uuid, reason: String) {
    let lost = registry.close(id);
    emit_dropped(app, id, &lost, &reason);
}

/// Owns the socket until its last subscription is gone, the server drops it, or
/// the registry closes it. Every way out reports what went silent, so the
/// interface never shows a subscription that cannot fire again.
fn spawn_subscriber(
    app: tauri::AppHandle,
    registry: Arc<PubSubRegistry>,
    id: Uuid,
    mut subscriber: Subscriber,
    initial: PubSubSubscription,
    mut control: mpsc::UnboundedReceiver<Control>,
) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = listen(&mut subscriber, &initial).await {
            tracing::warn!(%id, channel = %initial.name, %error, "first subscribe failed");
            // Whatever the slot came to hold never became a server subscription.
            drop_socket(&app, &registry, id, error.to_string());
            return;
        }

        let mut batch = Batch::default();
        // The deadline moves to whenever a batch starts filling, so a partial
        // batch never waits on a clock that began with an empty one.
        let mut deadline = tokio::time::Instant::now() + BATCH_WINDOW;

        loop {
            tokio::select! {
                message = subscriber.next_message() => match message {
                    Some(message) => {
                        if batch.is_empty() {
                            deadline = tokio::time::Instant::now() + BATCH_WINDOW;
                        }
                        // `ingest` answers "is the batch full", not "keep going":
                        // a message that only fills the buffer has to fall through
                        // to the next read, or the reader ends on its first one.
                        if batch.ingest(message) && !batch.push(&app, id) {
                            return;
                        }
                    }
                    // `None` means the socket is gone: keep waiting would spin.
                    None => {
                        // What was already read still happened, so it goes out
                        // before the socket is called dead.
                        batch.push(&app, id);
                        tracing::warn!(%id, "subscriber connection closed by the server");
                        drop_socket(
                            &app,
                            &registry,
                            id,
                            "subscriber connection closed".to_string(),
                        );
                        return;
                    }
                },
                command = control.recv() => {
                    match command {
                        // The registry is gone with the app.
                        None => {
                            batch.push(&app, id);
                            return;
                        }
                        Some(Control::Close) => {
                            batch.push(&app, id);
                            return;
                        }
                        Some(Control::Subscribe(subscription)) => {
                            if let Err(error) = listen(&mut subscriber, &subscription).await {
                                // The rows already read are still the reader's.
                                batch.push(&app, id);
                                tracing::warn!(%id, channel = %subscription.name, %error, "subscribe failed");
                                drop_socket(&app, &registry, id, error.to_string());
                                return;
                            }
                        }
                        Some(Control::Unsubscribe(subscription)) => {
                            if let Err(error) = silence(&mut subscriber, &subscription).await {
                                batch.push(&app, id);
                                tracing::warn!(%id, channel = %subscription.name, %error, "unsubscribe failed");
                                drop_socket(&app, &registry, id, error.to_string());
                                return;
                            }
                        }
                    }
                }
                _ = tokio::time::sleep_until(deadline), if !batch.is_empty() => {
                    batch.push(&app, id);
                }
            }
        }
    });
}

/// Add one subscription, opening the dedicated socket on the first one. Returns
/// everything the connection now hears.
#[tauri::command]
pub async fn pubsub_subscribe(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    subscription: PubSubSubscription,
) -> Result<Vec<PubSubSubscription>, IpcError> {
    let subscription = validated(subscription)?;
    match state.pubsub.claim(id, subscription.clone()) {
        // Nothing to tell the server: it already hears this one.
        Claim::Duplicate => Ok(state.pubsub.subscriptions(id)),
        Claim::Full => Err(IpcError::new(
            ErrorCode::LimitExceeded,
            format!("a connection can hold at most {MAX_SUBSCRIPTIONS} subscriptions"),
        )),
        Claim::Detached => Err(IpcError::new(
            ErrorCode::ConnectionRefused,
            format!("subscriber socket for connection {id} closed; subscribe again"),
        )),
        Claim::Added => Ok(state.pubsub.subscriptions(id)),
        Claim::Start { control } => {
            let (profile, secrets) = match subscriber_target(&state, id).await {
                Ok(target) => target,
                Err(error) => {
                    state.pubsub.close(id);
                    return Err(error);
                }
            };
            let subscriber = match Subscriber::connect(&profile, &secrets).await {
                Ok(subscriber) => subscriber,
                Err(error) => {
                    state.pubsub.close(id);
                    return Err(error.to_ipc());
                }
            };
            spawn_subscriber(
                app.clone(),
                Arc::clone(&state.pubsub),
                id,
                subscriber,
                subscription,
                control,
            );
            Ok(state.pubsub.subscriptions(id))
        }
    }
}

/// Drop one subscription, closing the socket when it hears nothing else.
#[tauri::command]
pub async fn pubsub_unsubscribe(
    state: State<'_, AppState>,
    id: Uuid,
    subscription: PubSubSubscription,
) -> Result<Vec<PubSubSubscription>, IpcError> {
    let subscription = validated(subscription)?;
    let remaining = state.pubsub.release(id, &subscription);
    if remaining.is_empty() {
        // An empty subscriber is a idle server client for nothing.
        state.pubsub.close(id);
    }
    Ok(remaining)
}

/// What the connection hears, so the interface can rehydrate after a restart
/// of its own view.
#[tauri::command]
pub async fn pubsub_subscriptions(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<PubSubSubscription>, IpcError> {
    Ok(state.pubsub.subscriptions(id))
}

/// Send one message and report how many clients the server counted.
#[tauri::command]
pub async fn pubsub_publish(
    state: State<'_, AppState>,
    id: Uuid,
    channel: String,
    message: String,
) -> Result<i64, IpcError> {
    let channel = channel.trim();
    if channel.is_empty() {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "channel name cannot be empty",
        ));
    }
    let mut session = admin_session(&state, id, true).await?;
    session
        .publish(channel, &message)
        .await
        .map_err(|error| error.to_ipc())
}

/// Which channels carry traffic and how many clients hear them.
#[tauri::command]
pub async fn pubsub_overview(
    state: State<'_, AppState>,
    id: Uuid,
    pattern: Option<String>,
) -> Result<PubSubOverview, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    session
        .pubsub_overview(pattern.as_deref().filter(|value| !value.is_empty()))
        .await
        .map_err(|error| error.to_ipc())
}

/// A connection closing takes its subscriber socket with it, because the socket
/// would otherwise outlive the credentials and session it was opened from. The
/// event is what clears the interface's subscription list.
pub(crate) fn drop_connection(app: &tauri::AppHandle, registry: &PubSubRegistry, id: Uuid) {
    let lost = registry.close(id);
    if !lost.is_empty() {
        emit_dropped(app, id, &lost, "connection closed");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subscription(name: &str, pattern: bool) -> PubSubSubscription {
        PubSubSubscription {
            name: name.to_string(),
            pattern,
        }
    }

    #[test]
    fn blank_names_are_rejected_before_the_server_is_asked() {
        assert!(validated(subscription("  ", false)).is_err());
        assert!(validated(subscription("", true)).is_err());
    }

    #[test]
    fn a_name_is_trimmed_but_its_shape_is_kept() {
        let trimmed = validated(subscription(" news.* ", true)).expect("valid name");
        assert_eq!(trimmed.name, "news.*");
        assert!(trimmed.pattern);
        // Interior space is part of the channel, not padding.
        assert_eq!(
            validated(subscription("new user:1", false))
                .expect("valid name")
                .name,
            "new user:1"
        );
    }

    fn message(payload: &str) -> PubSubMessage {
        PubSubMessage {
            channel: "news".to_string(),
            payload: payload.to_string(),
            from_pattern: false,
        }
    }

    #[test]
    fn a_batch_keeps_the_order_the_socket_gave() {
        let mut batch = Batch::default();
        batch.ingest(message("first"));
        batch.ingest(message("second"));
        let held: Vec<&str> = batch
            .messages
            .iter()
            .map(|item| item.payload.as_str())
            .collect();
        assert_eq!(held, ["first", "second"]);
    }

    #[test]
    fn a_batch_goes_out_the_moment_it_is_full() {
        let mut batch = Batch::default();
        for index in 0..BATCH_LIMIT - 1 {
            assert!(!batch.ingest(message(&index.to_string())));
        }
        assert!(!batch.is_empty());
        // The message that fills the batch is the one that sends it.
        assert!(batch.ingest(message("last")));
    }
}
