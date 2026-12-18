use std::collections::HashSet;
use std::sync::LazyLock;

use crate::CoreError;

/// Parse a console command line using shell-like quoting.
///
/// Supported: whitespace separation, single quotes, double quotes and
/// backslash escapes inside double quotes. No variable expansion or globbing.
pub fn parse_command_line(input: &str) -> Result<Vec<String>, CoreError> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut started = false;

    for character in input.chars() {
        if escaped {
            current.push(character);
            escaped = false;
            started = true;
            continue;
        }

        match quote {
            Some(delimiter) => {
                if character == '\\' && delimiter == '"' {
                    escaped = true;
                } else if character == delimiter {
                    quote = None;
                } else {
                    current.push(character);
                }
            }
            None => {
                if character == '\\' {
                    escaped = true;
                    started = true;
                } else if character == '\'' || character == '"' {
                    quote = Some(character);
                    started = true;
                } else if character.is_whitespace() {
                    if started {
                        args.push(std::mem::take(&mut current));
                        started = false;
                    }
                } else {
                    current.push(character);
                    started = true;
                }
            }
        }
    }

    if escaped {
        current.push('\\');
    }
    if quote.is_some() {
        return Err(CoreError::InvalidConfig(
            "unterminated quote in command".into(),
        ));
    }
    if started {
        args.push(current);
    }
    Ok(args)
}

/// Conservative static write-command list for read-only mode.
///
/// The UI will eventually prefer `COMMAND INFO` flags; this list is the
/// fallback when capability detection is unavailable.
pub fn is_write_command(name: &str) -> bool {
    static WRITE_COMMANDS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
        [
            "append",
            "bitfield",
            "bitop",
            "blmove",
            "blmpop",
            "blpop",
            "brpop",
            "brpoplpush",
            "bzmpop",
            "bzpopmax",
            "bzpopmin",
            "copy",
            "decr",
            "decrby",
            "del",
            "expire",
            "expireat",
            "flushall",
            "flushdb",
            "geoadd",
            "geosearchstore",
            "getdel",
            "getex",
            "getset",
            "hdel",
            "hincrby",
            "hincrbyfloat",
            "hmset",
            "hset",
            "hsetnx",
            "incr",
            "incrby",
            "incrbyfloat",
            "linsert",
            "lmove",
            "lmpop",
            "lpop",
            "lpush",
            "lpushx",
            "lrem",
            "lset",
            "ltrim",
            "move",
            "mset",
            "msetnx",
            "persist",
            "pexpire",
            "pexpireat",
            "pfadd",
            "pfmerge",
            "rename",
            "renamenx",
            "restore",
            "rpop",
            "rpoplpush",
            "rpush",
            "rpushx",
            "sadd",
            "sdiffstore",
            "set",
            "setbit",
            "setex",
            "setnx",
            "setrange",
            "sinterstore",
            "smove",
            "sort",
            "spop",
            "srem",
            "sunionstore",
            "swapdb",
            "unlink",
            "xack",
            "xadd",
            "xautoclaim",
            "xclaim",
            "xdel",
            "xgroup",
            "xreadgroup",
            "xsetid",
            "xtrim",
            "zadd",
            "zdiffstore",
            "zincrby",
            "zinterstore",
            "zmpop",
            "zpopmax",
            "zpopmin",
            "zrangestore",
            "zrem",
            "zremrangebylex",
            "zremrangebyrank",
            "zremrangebyscore",
            "zunionstore",
        ]
        .into_iter()
        .collect()
    });

    WRITE_COMMANDS.contains(name.to_ascii_lowercase().as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plain_arguments() {
        let args = parse_command_line("GET user:42").expect("parse");
        assert_eq!(args, vec!["GET", "user:42"]);
    }

    #[test]
    fn parses_quoted_values() {
        let args = parse_command_line(r#"SET greeting "hello world""#).expect("parse");
        assert_eq!(args, vec!["SET", "greeting", "hello world"]);
    }

    #[test]
    fn parses_escaped_quotes() {
        let args = parse_command_line(r#"SET note "a \"quoted\" word""#).expect("parse");
        assert_eq!(args, vec!["SET", "note", "a \"quoted\" word"]);
    }

    #[test]
    fn parses_single_quotes_literally() {
        let args = parse_command_line("SET note 'a \\ b'").expect("parse");
        assert_eq!(args, vec!["SET", "note", "a \\ b"]);
    }

    #[test]
    fn rejects_unterminated_quotes() {
        assert!(parse_command_line("SET key \"oops").is_err());
    }

    #[test]
    fn detects_write_commands() {
        assert!(is_write_command("SET"));
        assert!(is_write_command("hset"));
        assert!(!is_write_command("GET"));
    }
}
