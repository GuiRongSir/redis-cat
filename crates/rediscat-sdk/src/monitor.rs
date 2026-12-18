use serde::{Deserialize, Serialize};

/// One command the server reported through `MONITOR`.
///
/// `MONITOR` gives no per-command duration, so the interface measures the gap
/// between consecutive lines instead — that is what the "interval" column shows,
/// and it is a property of the stream, not of the command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorLine {
    /// Server clock, in microseconds since the epoch. The line carries
    /// microseconds and they are kept because the intervals worth spotting are
    /// shorter than a millisecond.
    pub at_us: i64,
    /// Database the command ran against. Not the one this client is browsing.
    pub db: u16,
    /// `address:port`, or the name the server uses for a client that has no
    /// peer address: `lua`, `replica`, an unix socket.
    pub client: String,
    /// Command name as the server reported it, upper case as sent.
    pub command: String,
    /// The arguments, unquoted and cut to a preview: a `SET` can carry a
    /// megabyte payload and the stream must not be judged by it. This is the
    /// value a filter matches and an export writes.
    pub args_preview: String,
    /// The same operands as the line printed them: each one quoted, escapes
    /// visible, cut to the same preview budget. A joined preview cannot put an
    /// operand's own spaces back, so the grid reads this one.
    pub args_quoted: String,
    /// How many arguments the line held before the preview cut it short.
    pub arg_count: u32,
}

/// Lines handed to the interface in one push.
///
/// A busy server produces far more lines than a webview can be sent one by one,
/// so the reading task batches them and reports what it discarded on the way.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorBatch {
    pub lines: Vec<MonitorLine>,
    /// Lines the reader let go since it started: whatever the server sent while
    /// the feed was paused, plus the lines it could not parse. The count is
    /// cumulative so a quiet stretch can still be told apart from a lost one.
    pub dropped: u64,
}
