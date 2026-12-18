//! The `MONITOR` stream: one socket that hears every command the server runs.
//!
//! A monitoring connection is never answered again after `MONITOR`, so it cannot
//! ride the session pool — the same reason pub/sub gets a socket of its own.
//! [`MonitorSource`] owns that socket, while [`parse_monitor_line`] is pure so
//! the format can be tested without a server.

use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use futures_util::stream::BoxStream;
use redis::Client;
use redis_ssh::SshTunnel;
use rediscat_sdk::{ConnectionProfile, MonitorLine};

use crate::{ConnectSecrets, CoreError, RedisSession, build_redis_url};

/// How much of a command's arguments a row carries. One `SET` can hold a
/// megabyte, and a stream that prints all of it is unreadable. The quoted copy
/// the grid reads and the joined copy a filter matches share this budget.
pub const PREVIEW_LIMIT: usize = 240;

/// A live `MONITOR` socket.
pub struct MonitorSource {
    lines: BoxStream<'static, String>,
    /// Kept alive so a tunnelled profile keeps its forward while monitoring.
    _tunnel: Option<Arc<SshTunnel>>,
}

impl MonitorSource {
    /// Opens a dedicated socket and asks the server to report its commands. The
    /// handshake runs the profile's own `AUTH` and `SELECT` first, so the stream
    /// belongs to the connection the user configured rather than an anonymous one.
    pub async fn connect(
        profile: &ConnectionProfile,
        secrets: &ConnectSecrets,
    ) -> Result<Self, CoreError> {
        let reached = RedisSession::reach(profile, secrets).await?;
        let url = build_redis_url(&reached.profile, secrets.password())?;
        let mut source = Self::connect_url_with_timeout(&url, profile.connect_timeout_ms).await?;
        source._tunnel = reached.tunnel;
        Ok(source)
    }

    /// A monitor socket from a URL alone, for a caller that has no saved profile.
    pub async fn connect_url(url: &str) -> Result<Self, CoreError> {
        Self::connect_url_with_timeout(url, 5_000).await
    }

    async fn connect_url_with_timeout(url: &str, timeout_ms: u64) -> Result<Self, CoreError> {
        let client =
            Client::open(url).map_err(|error| CoreError::InvalidConfig(error.to_string()))?;
        let timeout = Duration::from_millis(timeout_ms.clamp(500, 60_000));
        let monitor = tokio::time::timeout(timeout, client.get_async_monitor())
            .await
            .map_err(|_| {
                CoreError::Timeout(format!("monitor handshake timed out after {timeout:?}"))
            })??;
        Ok(Self {
            lines: Box::pin(monitor.into_on_message::<String>()),
            _tunnel: None,
        })
    }

    /// The next line exactly as the server wrote it. `None` means the socket is
    /// gone, so the reader must stop rather than wait forever.
    ///
    /// Parsing happens outside so an unexpected format stays visible to the
    /// caller instead of looking like a closed connection.
    pub async fn next_line(&mut self) -> Option<String> {
        self.lines.next().await
    }
}

/// Reads one `MONITOR` line:
/// `1730419200.123456 [3 127.0.0.1:52318] "set" "key" "value"`.
///
/// Anything the shape does not match yields `None`: inventing a row is worse
/// than losing one.
pub fn parse_monitor_line(raw: &str) -> Option<MonitorLine> {
    let (clock, rest) = raw.trim().split_once(char::is_whitespace)?;
    let at_us = parse_clock(clock)?;
    let rest = rest.trim_start();
    // The first `]` closes the bracket: an address never holds one, and the
    // arguments that may follow are past it.
    let (bracket, tail) = rest.strip_prefix('[')?.split_once(']')?;
    let mut fields = bracket.split_whitespace();
    let db = fields.next()?.parse().ok()?;
    // The address is what identifies the client; some builds add the client name
    // after it, and that belongs in the same column.
    let mut client = fields.next()?.to_string();
    for field in fields {
        client.push(' ');
        client.push_str(field);
    }

    let mut tokens = split_tokens(tail.as_bytes())
        .into_iter()
        .map(|token| String::from_utf8_lossy(&token).into_owned());
    let command = tokens.next()?;
    let args: Vec<String> = tokens.collect();
    let args_preview = preview(&args);
    let args_quoted = quoted_preview(&args);
    Some(MonitorLine {
        at_us,
        db,
        client,
        command,
        args_preview,
        args_quoted,
        arg_count: args.len() as u32,
    })
}

/// The line's own clock in microseconds since the epoch.
///
/// Seconds and fraction are read apart on purpose: pushing them through an
/// `f64` would round away the sub-millisecond detail the interval column exists
/// to show.
fn parse_clock(clock: &str) -> Option<i64> {
    let (seconds, fraction) = clock.split_once('.')?;
    let seconds: i64 = seconds.parse().ok()?;
    // A byte that is not a digit ends the fraction: `wrapping_sub` pushes it
    // past the range instead of quietly skipping it.
    let digits: Vec<u8> = fraction
        .bytes()
        .map(|byte| byte.wrapping_sub(b'0'))
        .take_while(|digit| *digit <= 9)
        .collect();
    if digits.is_empty() {
        return None;
    }
    // Shorter than six digits still means the same instant: `0.5` is half a
    // second, not half a microsecond.
    let mut micros: i64 = 0;
    for place in 0..6 {
        micros = micros * 10 + i64::from(*digits.get(place).unwrap_or(&0));
    }
    seconds.checked_mul(1_000_000)?.checked_add(micros)
}

/// Splits the argument tail into tokens.
///
/// `sdscatrepr` quotes every operand, but a server that redacts a password may
/// print a bare placeholder instead, so an unquoted run counts as a token too.
fn split_tokens(input: &[u8]) -> Vec<Vec<u8>> {
    let mut tokens = Vec::new();
    let mut index = 0;
    while index < input.len() {
        if input[index].is_ascii_whitespace() {
            index += 1;
            continue;
        }
        let (token, next) = if input[index] == b'"' {
            read_quoted(input, index + 1)
        } else {
            read_bare(input, index)
        };
        tokens.push(token);
        index = next;
    }
    tokens
}

/// One quoted operand with the escapes reversed: `\"`, `\\`, `\n`, `\r`, `\t`,
/// and `\xNN` for every byte the server does not consider printable — which
/// includes all of UTF-8, so the result is reassembled from bytes.
///
/// An unterminated quote runs to the end of the line rather than eating the
/// operand that would have followed it.
fn read_quoted(input: &[u8], mut index: usize) -> (Vec<u8>, usize) {
    let mut token = Vec::new();
    while index < input.len() {
        match input[index] {
            b'"' => return (token, index + 1),
            b'\\' if index + 1 < input.len() => {
                let (byte, next) = unescape(input, index + 1);
                token.push(byte);
                index = next;
            }
            byte => {
                token.push(byte);
                index += 1;
            }
        }
    }
    (token, index)
}

/// Turns `\xNN` and the single-character escapes into bytes. Anything else keeps
/// the character itself: a server that invents an escape should not cost the
/// whole line.
fn unescape(input: &[u8], at: usize) -> (u8, usize) {
    let marker = input[at];
    if marker == b'x'
        && let (Some(high), Some(low)) = (
            input.get(at + 1).copied().and_then(hex_digit),
            input.get(at + 2).copied().and_then(hex_digit),
        )
    {
        return ((high << 4) | low, at + 3);
    }
    let byte = match marker {
        b'n' => b'\n',
        b'r' => b'\r',
        b't' => b'\t',
        b'b' => 0x08,
        b'f' => 0x0c,
        b'0' => 0,
        other => other,
    };
    (byte, at + 1)
}

fn hex_digit(byte: u8) -> Option<u8> {
    (byte as char).to_digit(16).map(|value| value as u8)
}

/// A run of characters the server left unquoted.
fn read_bare(input: &[u8], mut index: usize) -> (Vec<u8>, usize) {
    let start = index;
    while index < input.len() && !input[index].is_ascii_whitespace() {
        index += 1;
    }
    (input[start..index].to_vec(), index)
}

/// Operands joined for a filter and a sheet, cut at [`PREVIEW_LIMIT`]
/// characters. The counter still reports how many there really were, and
/// [`quoted_preview`] keeps the boundaries this spelling loses.
fn preview(args: &[String]) -> String {
    let joined = args.join(" ");
    let mut chars = joined.chars();
    let head: String = chars.by_ref().take(PREVIEW_LIMIT).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// The operands as the line printed them: each one wrapped in quotes, with the
/// escapes `sdscatrepr` writes made visible again, and the whole run held to the
/// same [`PREVIEW_LIMIT`] budget as [`preview`].
///
/// This is what the grid shows: a joined preview cannot tell `"a b"` from
/// `"a" "b"`, and the quotes are the only thing that can. A run that was cut
/// ends inside an unclosed quote, which is exactly what it is.
fn quoted_preview(args: &[String]) -> String {
    let mut out = String::new();
    let mut budget = PREVIEW_LIMIT;
    for (index, arg) in args.iter().enumerate() {
        if index > 0 {
            if budget < 2 {
                out.push('…');
                return out;
            }
            out.push(' ');
            budget -= 1;
        }
        out.push('"');
        budget -= 1;
        for ch in arg.chars() {
            let width = escaped_width(ch);
            if width > budget {
                out.push('…');
                return out;
            }
            push_escaped(&mut out, ch);
            budget -= width;
        }
        if budget == 0 {
            out.push('…');
            return out;
        }
        out.push('"');
        budget -= 1;
    }
    out
}

/// How many characters [`push_escaped`] writes for one character. Control bytes
/// are the only multi-digit case: the server's own `\xNN` is four characters
/// wide and Unicode's control range stops at U+009f.
fn escaped_width(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\n' | '\r' | '\t' => 2,
        control if control.is_control() => 4,
        _ => 1,
    }
}

/// The escapes the server itself prints, so a quoted operand can be read back
/// by [`split_tokens`]. Anything printable — Chinese included — stays as it is:
/// this is a log to read, not a wire format to replay.
fn push_escaped(out: &mut String, ch: char) {
    match ch {
        '"' => out.push_str("\\\""),
        '\\' => out.push_str("\\\\"),
        '\n' => out.push_str("\\n"),
        '\r' => out.push_str("\\r"),
        '\t' => out.push_str("\\t"),
        control if control.is_control() => out.push_str(&format!("\\x{:02x}", control as u32)),
        printable => out.push(printable),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Lines captured from a real server rather than invented: `redis-cli
    /// monitor` against Redis 6.2, with a script, a wrong password and a
    /// binary payload in the same session.
    const SAMPLES: &str = concat!(
        "1793468449.076804 [3 127.0.0.1:60193] \"SELECT\" \"3\"\n",
        "1793468449.088288 [3 lua] \"get\" \"probe:1\"\n",
        "1793468449.091638 [3 127.0.0.1:60197] \"auth\" \"(redacted)\"\n",
        "1793468473.888395 [0 127.0.0.1:60211] \"set\" \"probe:bin\" \"bin\\xff\\x01tab\\there\\r\\nnl end\\\\slash\\\"quote\"\n",
        "1793468549.382859 [0 127.0.0.1:60249] \"set\" \"probe:zh\" \"\\xe4\\xbd\\x8d\\xe7\\xbd\\xae\\xe5\\x80\\xbc\"\n",
    );

    #[test]
    fn reads_the_shape_a_real_server_sends() {
        let line = parse_monitor_line("1793468449.076804 [3 127.0.0.1:60193] \"SELECT\" \"3\"")
            .expect("well-formed line");
        assert_eq!(line.at_us, 1_793_468_449_076_804);
        assert_eq!(line.db, 3);
        assert_eq!(line.client, "127.0.0.1:60193");
        assert_eq!(line.command, "SELECT");
        assert_eq!(line.args_preview, "3");
        assert_eq!(line.args_quoted, "\"3\"");
        assert_eq!(line.arg_count, 1);
    }

    #[test]
    fn keeps_the_microseconds_that_make_intervals_worth_showing() {
        let first = parse_monitor_line("1700000000.000100 [0 127.0.0.1:1] \"ping\"").unwrap();
        let second = parse_monitor_line("1700000000.000900 [0 127.0.0.1:1] \"ping\"").unwrap();
        assert_eq!(second.at_us - first.at_us, 800);
        // A command name with no operands is still a row.
        assert_eq!(first.arg_count, 0);
        assert_eq!(first.args_preview, "");
        assert_eq!(first.args_quoted, "");
    }

    #[test]
    fn reads_the_sample_lines_without_losing_any() {
        let parsed: Vec<MonitorLine> = SAMPLES.lines().filter_map(parse_monitor_line).collect();
        assert_eq!(parsed.len(), 5, "every captured line should parse");
        assert_eq!(parsed[1].client, "lua");
        assert_eq!(parsed[1].command, "get");
        // Redaction is a placeholder, not a secret worth recovering.
        assert_eq!(parsed[2].args_preview, "(redacted)");
        assert_eq!(parsed[4].args_preview, "probe:zh 位置值");
        // A placeholder the server left bare is quoted too, and Chinese stays
        // readable rather than being spelled out as \xNN.
        assert_eq!(parsed[2].args_quoted, "\"(redacted)\"");
        assert_eq!(parsed[4].args_quoted, "\"probe:zh\" \"位置值\"");
    }

    #[test]
    fn reverses_the_escapes_the_server_prints() {
        let line = parse_monitor_line("1.0 [0 c] \"set\" \"k\" \"a\\tb\\nc\\\\d\\\"e\\x00f\"")
            .expect("escaped line");
        assert_eq!(line.args_preview, "k a\tb\nc\\d\"e\0f");
        assert_eq!(line.arg_count, 2);
    }

    #[test]
    fn a_placeholder_the_server_leaves_unquoted_still_counts_as_an_operand() {
        let line = parse_monitor_line("1.0 [0 c] \"AUTH\" [REDACTED]").expect("bare placeholder");
        assert_eq!(line.command, "AUTH");
        assert_eq!(line.args_preview, "[REDACTED]");
        assert_eq!(line.arg_count, 1);
    }

    #[test]
    fn an_operand_is_cut_but_still_counted() {
        let payload = "x".repeat(PREVIEW_LIMIT + 40);
        let line = parse_monitor_line(&format!("1.0 [0 c] \"set\" \"k\" \"{payload}\""))
            .expect("long payload");
        assert_eq!(line.arg_count, 2);
        assert_eq!(line.args_preview.chars().count(), PREVIEW_LIMIT + 1);
        assert!(line.args_preview.ends_with('…'));
    }

    #[test]
    fn quotes_every_operand_the_way_the_server_printed_it() {
        let line = parse_monitor_line("1.0 [0 c] \"set\" \"order:1\" \"paid in full\"").unwrap();
        assert_eq!(line.args_quoted, "\"order:1\" \"paid in full\"");
        // The joined preview is the same text with its boundaries thrown away,
        // which is why the grid cannot read it.
        assert_eq!(line.args_preview, "order:1 paid in full");
    }

    #[test]
    fn keeps_the_escapes_on_the_quoted_operands() {
        let line = parse_monitor_line("1.0 [0 c] \"set\" \"k\" \"a\\tb\\nc\\\\d\\\"e\"").unwrap();
        assert_eq!(line.args_quoted, "\"k\" \"a\\tb\\nc\\\\d\\\"e\"");
    }

    #[test]
    fn a_quoted_preview_is_cut_to_the_same_budget() {
        let payload = "x".repeat(PREVIEW_LIMIT + 40);
        let line = parse_monitor_line(&format!("1.0 [0 c] \"set\" \"k\" \"{payload}\""))
            .expect("long payload");
        assert_eq!(line.args_quoted.chars().count(), PREVIEW_LIMIT + 1);
        assert!(line.args_quoted.ends_with('…'));
    }

    #[test]
    fn a_truncated_or_malformed_line_is_refused_not_guessed() {
        // No clock, no bracket, no command.
        assert!(parse_monitor_line("1700000000.000000").is_none());
        assert!(parse_monitor_line("1700000000.000000 0 127.0.0.1:1 \"ping\"").is_none());
        assert!(parse_monitor_line("1700000000.000000 [0 127.0.0.1:1]").is_none());
        // A clock that is not a clock.
        assert!(parse_monitor_line("soon [0 c] \"ping\"").is_none());
        assert!(parse_monitor_line("1700000000. [0 c] \"ping\"").is_none());
        // A database number the server would never send.
        assert!(parse_monitor_line("1700000000.0 [not-a-db c] \"ping\"").is_none());
    }

    #[test]
    fn a_client_name_after_the_address_is_kept_with_it() {
        let line = parse_monitor_line("1.0 [2 10.0.0.1:6379 \"worker-7\"] \"info\"").unwrap();
        assert_eq!(line.db, 2);
        assert_eq!(line.client, "10.0.0.1:6379 \"worker-7\"");
    }
}
