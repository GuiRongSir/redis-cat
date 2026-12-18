//! Server-side operations: slow log, client list, config, and persistence
//! triggers. These are instance-wide (not tied to one database), so the command
//! layer reaches them through any live session.

use rediscat_sdk::{ClientInfo, ConfigEntry, SlowlogEntry};

use crate::{CoreError, RedisSession};

impl RedisSession {
    /// `SLOWLOG GET count`, newest first as the server returns them. Parsed from
    /// the raw reply because the shape is a heterogeneous nested array.
    pub async fn slowlog_get(&mut self, count: i64) -> Result<Vec<SlowlogEntry>, CoreError> {
        let raw: redis::Value = redis::cmd("SLOWLOG")
            .arg("GET")
            .arg(count)
            .query_async(&mut self.connection)
            .await?;
        let entries = match raw {
            redis::Value::Array(items) => items,
            _ => return Ok(Vec::new()),
        };
        let mut out = Vec::with_capacity(entries.len());
        for entry in entries {
            let parts = match entry {
                redis::Value::Array(parts) => parts,
                _ => continue,
            };
            if parts.len() < 4 {
                continue;
            }
            let id = value_to_i64(&parts[0]).unwrap_or(0);
            let time_unix = value_to_i64(&parts[1]).unwrap_or(0);
            let duration_us = value_to_i64(&parts[2]).unwrap_or(0);
            let args = match &parts[3] {
                redis::Value::Array(items) => items.iter().map(value_to_text).collect(),
                _ => Vec::new(),
            };
            // Redis 4.0 appended the caller's `ip:port` after the arguments;
            // a shorter reply (or a nil slot) simply leaves it unknown.
            let client_addr = parts
                .get(4)
                .map(value_to_text)
                .filter(|text| !text.is_empty());
            out.push(SlowlogEntry {
                id,
                time_unix,
                duration_us,
                args,
                client_addr,
            });
        }
        Ok(out)
    }

    pub async fn slowlog_reset(&mut self) -> Result<(), CoreError> {
        redis::cmd("SLOWLOG")
            .arg("RESET")
            .query_async::<()>(&mut self.connection)
            .await?;
        Ok(())
    }

    /// `CLIENT LIST` parsed into rows. Replies are newline-separated `k=v`
    /// tokens; unknown keys are ignored and missing ones fall back to empty.
    pub async fn client_list(&mut self) -> Result<Vec<ClientInfo>, CoreError> {
        let text: String = redis::cmd("CLIENT")
            .arg("LIST")
            .query_async(&mut self.connection)
            .await?;
        let clients = text
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(parse_client_line)
            .collect();
        Ok(clients)
    }

    /// Drop a client by its numeric id. Returns the server's `OK`/error as-is.
    pub async fn client_kill(&mut self, id: &str) -> Result<(), CoreError> {
        redis::cmd("CLIENT")
            .arg("KILL")
            .arg("ID")
            .arg(id)
            .query_async::<()>(&mut self.connection)
            .await?;
        Ok(())
    }

    /// Every configurable parameter via `CONFIG GET *`, flattened to pairs.
    pub async fn config_list(&mut self) -> Result<Vec<ConfigEntry>, CoreError> {
        let flat = self.config_get("*").await?;
        let entries = flat
            .chunks(2)
            .filter(|pair| pair.len() == 2)
            .map(|pair| ConfigEntry {
                param: pair[0].clone(),
                value: pair[1].clone(),
            })
            .collect();
        Ok(entries)
    }

    /// Blocking `SAVE`; only used deliberately (it stalls the server).
    pub async fn save(&mut self) -> Result<(), CoreError> {
        redis::cmd("SAVE")
            .query_async::<()>(&mut self.connection)
            .await?;
        Ok(())
    }

    pub async fn bgsave(&mut self) -> Result<(), CoreError> {
        redis::cmd("BGSAVE")
            .query_async::<()>(&mut self.connection)
            .await?;
        Ok(())
    }

    pub async fn bgrewriteaof(&mut self) -> Result<(), CoreError> {
        redis::cmd("BGREWRITEAOF")
            .query_async::<()>(&mut self.connection)
            .await?;
        Ok(())
    }

    /// Where the next snapshot lands, as `dir` + `dbfilename` joined. `INFO`
    /// reports persistence counters but never the path, so `CONFIG GET` is the
    /// only way to ask. A server that refuses it — an ACL without `config|get`,
    /// or the command renamed away — answers `None` rather than an error: the
    /// path is a caption next to the trigger, not the operation itself.
    pub async fn snapshot_path(&mut self) -> Option<String> {
        let dir = self.setting("dir").await?;
        let name = self.setting("dbfilename").await?;
        snapshot_path_of(&dir, &name)
    }

    /// The value half of a `CONFIG GET <param>` pair.
    async fn setting(&mut self, param: &str) -> Option<String> {
        self.config_get(param).await.ok()?.into_iter().nth(1)
    }
}

/// `/var/lib/redis` + `dump.rdb`, with one separator whatever the directory
/// carried: a root trims to nothing and still reads as an absolute path. An
/// empty file name is how Redis 6.2+ switches snapshots off, so that, like a
/// missing directory, has no path to point at.
fn snapshot_path_of(dir: &str, name: &str) -> Option<String> {
    if dir.is_empty() || name.is_empty() {
        return None;
    }
    Some(format!("{}/{name}", dir.trim_end_matches(['/', '\\'])))
}

fn parse_client_line(line: &str) -> ClientInfo {
    // Fields are space-separated `key=value` tokens; match on the key so values
    // never bleed across `=` and missing keys default to empty.
    let get = |name: &str| -> String {
        line.split(' ')
            .find_map(|token| {
                let (key, val) = token.split_once('=')?;
                if key == name {
                    Some(val.to_string())
                } else {
                    None
                }
            })
            .unwrap_or_default()
    };
    ClientInfo {
        id: get("id"),
        addr: get("addr"),
        name: get("name"),
        age: get("age"),
        idle: get("idle"),
        flags: get("flags"),
        db: get("db"),
        cmd: get("cmd"),
        user: get("user"),
    }
}

pub(crate) fn value_to_i64(value: &redis::Value) -> Option<i64> {
    match value {
        redis::Value::Int(v) => Some(*v),
        other => value_to_text(other).parse().ok(),
    }
}

pub(crate) fn value_to_text(value: &redis::Value) -> String {
    match value {
        redis::Value::BulkString(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        redis::Value::SimpleString(s) => s.clone(),
        redis::Value::VerbatimString { text, .. } => text.clone(),
        redis::Value::Int(v) => v.to_string(),
        redis::Value::Nil => String::new(),
        other => format!("{other:?}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_client_list_line() {
        let line = "id=13 addr=127.0.0.1:52895 laddr=127.0.0.1:6379 fd=8 name=redis-cli \
                    age=42 idle=0 flags=N db=0 sub=0 psub=0 cmd=get type=external user=default";
        let client = parse_client_line(line);
        assert_eq!(client.id, "13");
        assert_eq!(client.addr, "127.0.0.1:52895");
        assert_eq!(client.name, "redis-cli");
        assert_eq!(client.db, "0");
        assert_eq!(client.cmd, "get");
        assert_eq!(client.user, "default");
    }

    #[test]
    fn missing_tokens_default_to_empty() {
        let client = parse_client_line("id=1 addr=1.2.3.4:5 db=3");
        assert_eq!(client.id, "1");
        assert_eq!(client.name, "");
        assert_eq!(client.cmd, "");
        assert_eq!(client.user, "");
    }

    #[test]
    fn joins_the_snapshot_path_with_one_separator() {
        let path = snapshot_path_of("/var/lib/redis", "dump.rdb");
        assert_eq!(path.as_deref(), Some("/var/lib/redis/dump.rdb"));
        let path = snapshot_path_of("/var/lib/redis/", "dump.rdb");
        assert_eq!(path.as_deref(), Some("/var/lib/redis/dump.rdb"));
        let path = snapshot_path_of("/", "dump.rdb");
        assert_eq!(path.as_deref(), Some("/dump.rdb"));
    }

    #[test]
    fn a_missing_directory_or_file_name_has_no_path() {
        assert_eq!(snapshot_path_of("", "dump.rdb"), None);
        assert_eq!(snapshot_path_of("/var/lib/redis", ""), None);
    }
}
