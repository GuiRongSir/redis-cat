//! Console command execution with the same read-only guard as the editor.

use redis_core::{is_write_command, parse_command_line};
use rediscat_sdk::{CommandResult, CommandValue, ErrorCode, IpcError, KeyValue};
use tauri::State;
use uuid::Uuid;

use super::value::{fold_db, guard_session, record_op};
use crate::state::AppState;

/// The protocol layer has already materialized the full reply, but nothing
/// bigger than these caps may cross IPC into the webview — one unbounded
/// `GET`/`SMEMBERS` would otherwise freeze the renderer and pin the transcript.
const MAX_TEXT_CHARS: usize = 16 * 1024;
const MAX_ITEMS: usize = 500;
const MAX_TOTAL_CHARS: usize = 512 * 1024;
const MAX_DEPTH: usize = 8;

/// Shrink a reply tree to the console's display budget, marking what was cut.
fn bound_output(value: CommandValue) -> CommandValue {
    let mut budget = MAX_TOTAL_CHARS;
    bounded(value, &mut budget, 0)
}

fn bounded(value: CommandValue, budget: &mut usize, depth: usize) -> CommandValue {
    match value {
        CommandValue::Status { value } => CommandValue::Status {
            value: bounded_text(&value, budget),
        },
        CommandValue::String { value } => CommandValue::String {
            value: bounded_text(&value, budget),
        },
        CommandValue::Error { message } => CommandValue::Error {
            message: bounded_text(&message, budget),
        },
        CommandValue::Integer { value } => CommandValue::Integer { value },
        CommandValue::Empty => CommandValue::Empty,
        CommandValue::Array { value } => {
            if depth >= MAX_DEPTH {
                return placeholder("nested output omitted");
            }
            let total = value.len();
            let mut items: Vec<CommandValue> = Vec::new();
            for item in value {
                if items.len() >= MAX_ITEMS || *budget == 0 {
                    break;
                }
                items.push(bounded(item, budget, depth + 1));
            }
            if total > items.len() {
                items.push(placeholder(&format!("{} more items", total - items.len())));
            }
            CommandValue::Array { value: items }
        }
        CommandValue::Map { value } => {
            if depth >= MAX_DEPTH {
                return placeholder("nested output omitted");
            }
            let total = value.len();
            let mut entries: Vec<KeyValue> = Vec::new();
            for entry in value {
                if entries.len() >= MAX_ITEMS || *budget == 0 {
                    break;
                }
                entries.push(KeyValue {
                    key: bounded_text(&entry.key, budget),
                    value: bounded(entry.value, budget, depth + 1),
                });
            }
            if total > entries.len() {
                entries.push(KeyValue {
                    key: String::new(),
                    value: placeholder(&format!("{} more entries", total - entries.len())),
                });
            }
            CommandValue::Map { value: entries }
        }
    }
}

fn bounded_text(text: &str, budget: &mut usize) -> String {
    let allowed = (*budget).min(MAX_TEXT_CHARS);
    let count = text.chars().count();
    if count <= allowed {
        *budget = budget.saturating_sub(count);
        return text.to_string();
    }
    *budget = 0;
    let head: String = text.chars().take(allowed).collect();
    format!("{head}… [truncated, {allowed} of {count} chars]")
}

fn placeholder(note: &str) -> CommandValue {
    CommandValue::String {
        value: format!("(… {note})"),
    }
}

/// Whether this line is the bare `RESET` that clears a connection's own state.
///
/// Only the command on its own counts: `SLOWLOG RESET` and `CONFIG RESETSTAT`
/// name the same word but reset the server's bookkeeping, not the caller.
fn resets_connection(args: &[String]) -> bool {
    args.len() == 1 && args[0].eq_ignore_ascii_case("reset")
}

/// Execute a raw command line against the console's own session.
///
/// `db` is where the console currently stands. The app keeps that pointer
/// rather than sending `SELECT` down the wire: the same `(connection, database)`
/// session is shared with the keyspace browser, so a `SELECT` executed here
/// would move the socket the browser is reading through. The frontend moves its
/// own pointer and passes it on with every line instead.
///
/// In read-only mode every write-flagged command is rejected here, before
/// anything reaches the socket.
#[tauri::command]
pub async fn console_exec(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    input: String,
) -> Result<CommandResult, IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, false).await?;
    let args = parse_command_line(&input)
        .map_err(|error| IpcError::new(ErrorCode::InvalidConfig, error.to_string()))?;
    let Some(name) = args.first() else {
        return Err(IpcError::new(ErrorCode::InvalidConfig, "empty command"));
    };
    if profile.read_only && is_write_command(name) {
        return Err(IpcError::new(
            ErrorCode::ReadOnly,
            format!("{name} is a write command and the connection is read-only"),
        ));
    }
    // A console write touches the same keyspace as a typed edit, so it gets the
    // same best-effort pre-write snapshot when history is enabled. Commands
    // without a leading key (FLUSHDB, SCRIPT LOAD, ...) have nothing to restore.
    if is_write_command(name)
        && let Some(key) = args.get(1)
    {
        crate::commands::value::snapshot_before_write(
            &state,
            &mut session,
            id,
            db,
            key,
            "console",
            Some(&input),
        )
        .await;
    }
    let result = session
        .execute(&args)
        .await
        .map_err(|error| error.to_ipc())?;
    if resets_connection(&args) {
        // `RESET` leaves the socket unauthenticated and standing on db0, while
        // this registry's handle still promises `db` with the profile's
        // credentials. The next command on it would answer NOAUTH — or, on a
        // server without a password, quietly run against db0 under this
        // database's name. Dropping the handle makes the next call open a
        // socket that authenticates and selects again.
        state.sessions.drop_session(id, fold_db(&state, id, db));
    }
    if is_write_command(name) {
        record_op(
            &state,
            &profile,
            db,
            "console",
            args.get(1).map(String::as_str),
            Some(&input),
        );
    }
    Ok(CommandResult {
        elapsed_ms: result.elapsed_ms,
        value: bound_output(result.value),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_len(value: &CommandValue) -> usize {
        match value {
            CommandValue::Status { value } | CommandValue::String { value } => {
                value.chars().count()
            }
            CommandValue::Integer { value } => value.to_string().chars().count(),
            CommandValue::Error { message } => message.chars().count(),
            CommandValue::Array { value } => value.iter().map(text_len).sum(),
            CommandValue::Map { value } => value
                .iter()
                .map(|entry| entry.key.chars().count() + text_len(&entry.value))
                .sum(),
            CommandValue::Empty => 0,
        }
    }

    #[test]
    fn only_the_bare_reset_counts_as_a_connection_reset() {
        let line = |input: &str| parse_command_line(input).expect("parses");
        assert!(resets_connection(&line("RESET")));
        assert!(resets_connection(&line("reset")));
        assert!(!resets_connection(&line("SLOWLOG RESET")));
        assert!(!resets_connection(&line("CONFIG RESETSTAT")));
        assert!(!resets_connection(&line("RESET now")));
        assert!(!resets_connection(&line("")));
    }

    #[test]
    fn small_replies_pass_through_untouched() {
        let value = CommandValue::Array {
            value: vec![
                CommandValue::Integer { value: 1 },
                CommandValue::Status { value: "OK".into() },
            ],
        };
        assert_eq!(bound_output(value.clone()), value);
    }

    #[test]
    fn oversized_strings_are_cut_with_a_marker() {
        let big = "x".repeat(100_000);
        let CommandValue::String { value } = bound_output(CommandValue::String { value: big })
        else {
            panic!("expected a string reply");
        };
        assert!(value.chars().count() < MAX_TEXT_CHARS + 64);
        assert!(value.contains("truncated, 16384 of 100000 chars"));
    }

    #[test]
    fn huge_arrays_keep_a_counted_tail() {
        let value = CommandValue::Array {
            value: (0..5_000i64)
                .map(|index| CommandValue::Integer { value: index })
                .collect(),
        };
        let CommandValue::Array { value: items } = bound_output(value) else {
            panic!("expected an array reply");
        };
        assert_eq!(items.len(), MAX_ITEMS + 1);
        let CommandValue::String { value } = &items[MAX_ITEMS] else {
            panic!("expected a tail note");
        };
        assert!(value.contains("4500 more items"));
    }

    #[test]
    fn total_budget_caps_the_whole_tree() {
        let value = CommandValue::Array {
            value: (0..200)
                .map(|_| CommandValue::String {
                    value: "y".repeat(MAX_TEXT_CHARS),
                })
                .collect(),
        };
        let capped = bound_output(value);
        assert!(text_len(&capped) <= MAX_TOTAL_CHARS + 128);
        let CommandValue::Array { value: items } = &capped else {
            panic!("expected an array reply");
        };
        assert!(items.len() < 200);
    }

    #[test]
    fn deep_nesting_is_cut() {
        let mut value = CommandValue::Integer { value: 7 };
        for _ in 0..20 {
            value = CommandValue::Array { value: vec![value] };
        }
        let json = serde_json::to_string(&bound_output(value)).expect("serialize");
        assert!(json.contains("nested output omitted"));
    }

    #[test]
    fn maps_are_capped_like_arrays() {
        let value = CommandValue::Map {
            value: (0..600i64)
                .map(|index| KeyValue {
                    key: format!("field-{index}"),
                    value: CommandValue::Integer { value: index },
                })
                .collect(),
        };
        let CommandValue::Map { value: entries } = bound_output(value) else {
            panic!("expected a map reply");
        };
        assert_eq!(entries.len(), MAX_ITEMS + 1);
        let text = serde_json::to_string(&entries[MAX_ITEMS]).expect("serialize");
        assert!(text.contains("100 more entries"));
    }
}
