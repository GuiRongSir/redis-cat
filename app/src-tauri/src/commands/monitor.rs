//! Live `MONITOR` for one connection.
//!
//! `MONITOR` makes a socket stop answering anything else, so it is opened apart
//! from the session pool and driven by one task that owns it. A busy server
//! outproduces a webview by orders of magnitude, so lines travel in batches over
//! the event emitter rather than as one event each; pausing keeps reading the
//! socket and counts what it let go, because the alternative is holding the
//! server's output buffer open for a feed nobody is looking at.

use std::sync::Arc;
use std::time::Duration;

use redis_core::{ConnectSecrets, MonitorSource, parse_monitor_line};
use rediscat_sdk::{ConnectionProfile, ErrorCode, IpcError, MonitorLine};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

use super::connection::resolve_credentials;
use crate::runtime::{Claimed, MonitorControl, MonitorRegistry};
use crate::state::AppState;

/// Lines pushed at once. A server doing a few thousand commands a second would
/// otherwise spend the interface rebuilding rows nobody can read that fast.
pub const BATCH_LIMIT: usize = 200;

/// How long a partly filled batch waits before it goes anyway, so a quiet
/// moment still looks quiet instead of missing.
pub const BATCH_WINDOW: Duration = Duration::from_millis(120);

/// The monitor socket went away, together with what the reader could not show.
pub const DROPPED_EVENT: &str = "monitor://dropped";

/// One push of the live feed.
///
/// Batches travel on the event emitter, the same road every other long-running
/// stream in this app takes — archive, migrate, and this module's own
/// `monitor://dropped` — so a batch and those reports cannot fail in two
/// different ways. The id rides along so a window watching more than one
/// connection can route each push to the right feed.
pub const BATCH_EVENT: &str = "monitor://batch";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchEvent {
    id: Uuid,
    lines: Vec<MonitorLine>,
    dropped: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DroppedEvent {
    id: Uuid,
    reason: String,
    /// What the reader let go before it stopped, so an interface that lost the
    /// tail of a burst can say so instead of looking like it saw everything.
    dropped: u64,
}

fn emit_dropped(app: &AppHandle, id: Uuid, reason: &str, dropped: u64) {
    if let Err(error) = app.emit(
        DROPPED_EVENT,
        DroppedEvent {
            id,
            reason: reason.to_string(),
            dropped,
        },
    ) {
        tracing::warn!(%id, %error, "monitor listener unavailable");
    }
}

/// Profile and secrets for a dedicated monitor socket. The connection has to be
/// live already: starting from a closed tab would leave a socket no command can
/// reach again, and no panel to show it in.
async fn monitor_target(
    state: &AppState,
    id: Uuid,
) -> Result<(ConnectionProfile, ConnectSecrets), IpcError> {
    if state.sessions.any_session(id).is_none() {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            format!("no live session for connection {id}; connect first"),
        ));
    }
    resolve_credentials(state, id).await
}

/// What the reader holds between pushes.
#[derive(Default)]
struct Feed {
    lines: Vec<MonitorLine>,
    /// Lines let go since the reader started: a paused stretch, and anything the
    /// server sent in a shape this parser did not recognise.
    dropped: u64,
    paused: bool,
}

impl Feed {
    /// Takes one line off the socket. Returns whether the batch is now full and
    /// has to go before its deadline.
    ///
    /// A paused feed and a line this parser cannot read are both counted as
    /// dropped rather than quietly forgotten.
    fn ingest(&mut self, raw: &str) -> bool {
        if self.paused {
            self.dropped += 1;
            return false;
        }
        match parse_monitor_line(raw) {
            None => {
                self.dropped += 1;
                tracing::debug!(%raw, "unrecognised monitor line");
                false
            }
            Some(line) => {
                self.lines.push(line);
                self.lines.len() >= BATCH_LIMIT
            }
        }
    }

    /// Hands the batch to the interface. `false` means the emitter could not
    /// deliver, which ends the reader — a stream nobody can receive must not keep
    /// the server client open.
    fn push(&mut self, app: &AppHandle, id: Uuid) -> bool {
        if self.lines.is_empty() {
            return true;
        }
        let batch = BatchEvent {
            id,
            lines: std::mem::take(&mut self.lines),
            dropped: self.dropped,
        };
        if let Err(error) = app.emit(BATCH_EVENT, batch) {
            tracing::warn!(%error, "monitor batch could not be delivered");
            return false;
        }
        true
    }
}

/// Whether the reader keeps reading after one line. A line that only fills the
/// buffer always does; a full batch does only if it could be handed over — a
/// stream nobody can receive must not keep the server client open.
fn keeps_going(full_batch: bool, push: impl FnOnce() -> bool) -> bool {
    !full_batch || push()
}

/// Owns the socket until the connection is stopped, the server drops it, or the
/// interface can take no more. Every way out says what went silent, so the grid
/// never keeps showing a stream that cannot continue.
fn spawn_reader(
    app: AppHandle,
    registry: Arc<MonitorRegistry>,
    id: Uuid,
    mut source: MonitorSource,
    claimed: Claimed,
) {
    tauri::async_runtime::spawn(async move {
        let Claimed {
            control: mut commands,
            generation,
            ..
        } = claimed;
        let mut feed = Feed::default();
        // The deadline moves to whenever a batch starts filling, so a partial
        // batch never waits on a clock that began with an empty buffer.
        let mut deadline = tokio::time::Instant::now() + BATCH_WINDOW;
        let mut kept_running = true;

        while kept_running {
            kept_running = tokio::select! {
                line = source.next_line() => match line {
                    None => {
                        // The lines already read still happened, and the count of
                        // what could not be read is what the interface has to
                        // report, so both go out before the feed is called dead.
                        feed.push(&app, id);
                        tracing::warn!(%id, "monitor connection closed by the server");
                        emit_dropped(&app, id, "monitor connection closed", feed.dropped);
                        false
                    }
                    Some(raw) => {
                        if feed.lines.is_empty() && !feed.paused {
                            deadline = tokio::time::Instant::now() + BATCH_WINDOW;
                        }
                        // `ingest` answers "is the batch full", not "keep going":
                        // a line that only fills the buffer has to fall through to
                        // the next read, or the reader ends on its first line.
                        let full = feed.ingest(&raw);
                        keeps_going(full, || feed.push(&app, id))
                    }
                },
                command = commands.recv() => match command {
                    // The registry is gone with the app, or this reader was
                    // replaced by one the interface can still hear. Either way
                    // nothing more is for here.
                    None => false,
                    Some(MonitorControl::Stop) => {
                        // The lines already read belong to the stretch that was
                        // monitored, so they go out before the socket closes.
                        feed.push(&app, id);
                        false
                    }
                    Some(MonitorControl::Pause) => {
                        // What was already gathered is the answer to what the
                        // reader saw before it was told to stop showing it.
                        feed.paused = true;
                        feed.push(&app, id)
                    }
                    Some(MonitorControl::Resume) => {
                        feed.paused = false;
                        true
                    }
                },
                _ = tokio::time::sleep_until(deadline), if !feed.lines.is_empty() => {
                    feed.push(&app, id)
                }
            };
        }
        registry.release(id, generation);
    });
}

/// Start hearing one connection's commands. Starting again hands the stream to
/// the interface that asked last, so a panel that was closed and reopened can
/// never be locked out by a reader the interface can no longer hear.
#[tauri::command]
pub async fn monitor_start(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<(), IpcError> {
    let (profile, secrets) = monitor_target(&state, id).await?;
    let claimed = state.monitors.claim(id);
    let source = match MonitorSource::connect(&profile, &secrets).await {
        Ok(source) => source,
        Err(error) => {
            state.monitors.release(id, claimed.generation);
            return Err(error.to_ipc());
        }
    };
    spawn_reader(app, Arc::clone(&state.monitors), id, source, claimed);
    Ok(())
}

/// Stop showing lines while keeping the socket reading, so resuming misses
/// nothing it could have been given.
#[tauri::command]
pub async fn monitor_pause(state: State<'_, AppState>, id: Uuid) -> Result<bool, IpcError> {
    Ok(state.monitors.command(id, MonitorControl::Pause))
}

#[tauri::command]
pub async fn monitor_resume(state: State<'_, AppState>, id: Uuid) -> Result<bool, IpcError> {
    Ok(state.monitors.command(id, MonitorControl::Resume))
}

/// Close the socket. Returns whether one was open.
#[tauri::command]
pub async fn monitor_stop(state: State<'_, AppState>, id: Uuid) -> Result<bool, IpcError> {
    Ok(state.monitors.stop(id))
}

/// Whether this connection is being monitored, so an interface that mounted
/// again can tell what it is looking at.
#[tauri::command]
pub async fn monitor_running(state: State<'_, AppState>, id: Uuid) -> Result<bool, IpcError> {
    Ok(state.monitors.running(id))
}

/// A connection closing takes its monitor socket with it, because the socket
/// would otherwise outlive the credentials and session it was opened from. The
/// event is what tells the interface the feed is frozen, whether or not it asked
/// for that — the reader's last batch carries the lines already read.
pub(crate) fn drop_connection(app: &AppHandle, registry: &MonitorRegistry, id: Uuid) {
    if registry.stop(id) {
        emit_dropped(app, id, "connection closed", 0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed() -> Feed {
        Feed::default()
    }

    const LINE: &str = "1700000000.000000 [0 127.0.0.1:1] \"get\" \"k\"";

    #[test]
    fn a_quiet_line_never_forces_a_batch_out_early() {
        let mut feed = feed();
        assert!(!feed.ingest(LINE));
        assert_eq!(feed.lines.len(), 1);
        assert_eq!(feed.dropped, 0);
    }

    #[test]
    fn a_line_that_only_fills_the_buffer_keeps_the_reader_alive() {
        let mut feed = feed();
        let full = feed.ingest(LINE);
        assert!(
            keeps_going(full, || panic!("a partial batch must not be pushed")),
            "a partial batch must not end the reader"
        );
    }

    #[test]
    fn a_full_batch_ends_the_reader_only_when_it_cannot_be_pushed() {
        assert!(keeps_going(true, || true));
        assert!(!keeps_going(true, || false));
    }

    #[test]
    fn a_batch_is_full_at_the_limit_and_not_one_line_before_it() {
        let mut feed = feed();
        for filled in 1..BATCH_LIMIT {
            assert!(!feed.ingest(LINE), "{filled} lines is not a full batch");
        }
        assert!(feed.ingest(LINE));
        assert_eq!(feed.lines.len(), BATCH_LIMIT);
    }

    #[test]
    fn a_paused_reader_counts_what_it_let_go() {
        let mut feed = feed();
        feed.paused = true;
        assert!(!feed.ingest(LINE));
        assert!(feed.lines.is_empty());
        assert_eq!(feed.dropped, 1);
        // Resuming keeps the count: it is what the interface owes the reader.
        feed.paused = false;
        assert!(!feed.ingest(LINE));
        assert_eq!(feed.lines.len(), 1);
        assert_eq!(feed.dropped, 1);
    }

    #[test]
    fn a_line_that_is_not_a_command_is_counted_and_kept_out_of_the_feed() {
        let mut feed = feed();
        assert!(!feed.ingest("still monitoring"));
        assert!(feed.lines.is_empty());
        assert_eq!(feed.dropped, 1);
    }
}
