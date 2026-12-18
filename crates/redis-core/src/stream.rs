//! Stream consumer-group operations: `XINFO`/`XPENDING` reads plus the
//! `XGROUP`/`XACK`/`XAUTOCLAIM` mutations that manage groups and their pending
//! messages. These are keyed to one stream, so the command layer reaches them
//! through the per-database session (unlike the instance-wide server ops).

use rediscat_sdk::{StreamConsumerInfo, StreamGroupInfo, StreamPendingEntry};

use crate::server::{value_to_i64, value_to_text};
use crate::{CoreError, RedisSession};

/// Max pending entries pulled per `XPENDING` call.
const PENDING_LIMIT: i64 = 200;

/// A reply entity as ordered `(field, value)` pairs. Handles both the RESP2
/// flattened array (`[k, v, k, v]`) and the RESP3 map shape so a single parser
/// works regardless of the negotiated protocol.
fn pairs_of(value: &redis::Value) -> Vec<(String, redis::Value)> {
    match value {
        redis::Value::Map(entries) => entries
            .iter()
            .map(|(k, v)| (value_to_text(k), v.clone()))
            .collect(),
        redis::Value::Array(items) => items
            .chunks(2)
            .filter(|pair| pair.len() == 2)
            .map(|pair| (value_to_text(&pair[0]), pair[1].clone()))
            .collect(),
        _ => Vec::new(),
    }
}

fn text_at(pairs: &[(String, redis::Value)], name: &str) -> String {
    pairs
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, val)| value_to_text(val))
        .unwrap_or_default()
}

fn int_at(pairs: &[(String, redis::Value)], name: &str) -> Option<i64> {
    pairs
        .iter()
        .find(|(key, _)| key == name)
        .and_then(|(_, val)| value_to_i64(val))
}

/// Unwrap the top-level array of a reply, or an empty slice for anything else.
fn rows_of(value: redis::Value) -> Vec<redis::Value> {
    match value {
        redis::Value::Array(items) => items,
        _ => Vec::new(),
    }
}

impl RedisSession {
    /// `XINFO GROUPS key` — one row per consumer group.
    pub async fn xinfo_groups(&mut self, key: &str) -> Result<Vec<StreamGroupInfo>, CoreError> {
        let raw: redis::Value = redis::cmd("XINFO")
            .arg("GROUPS")
            .arg(key)
            .query_async(&mut self.connection)
            .await?;
        let groups = rows_of(raw)
            .into_iter()
            .map(|entry| {
                let pairs = pairs_of(&entry);
                StreamGroupInfo {
                    name: text_at(&pairs, "name"),
                    consumers: int_at(&pairs, "consumers").unwrap_or(0),
                    pending: int_at(&pairs, "pending").unwrap_or(0),
                    last_delivered_id: text_at(&pairs, "last-delivered-id"),
                    entries_read: int_at(&pairs, "entries-read"),
                    lag: int_at(&pairs, "lag"),
                }
            })
            .collect();
        Ok(groups)
    }

    /// `XINFO CONSUMERS key group` — one row per consumer in the group.
    pub async fn xinfo_consumers(
        &mut self,
        key: &str,
        group: &str,
    ) -> Result<Vec<StreamConsumerInfo>, CoreError> {
        let raw: redis::Value = redis::cmd("XINFO")
            .arg("CONSUMERS")
            .arg(key)
            .arg(group)
            .query_async(&mut self.connection)
            .await?;
        let consumers = rows_of(raw)
            .into_iter()
            .map(|entry| {
                let pairs = pairs_of(&entry);
                StreamConsumerInfo {
                    name: text_at(&pairs, "name"),
                    pending: int_at(&pairs, "pending").unwrap_or(0),
                    idle_ms: int_at(&pairs, "idle").unwrap_or(0),
                    inactive_ms: int_at(&pairs, "inactive"),
                }
            })
            .collect();
        Ok(consumers)
    }

    /// Extended `XPENDING key group IDLE 0 - + count` — the delivered-but-not-
    /// acknowledged messages, oldest first. Each row is
    /// `[id, consumer, delivery-time-ms, delivery-count]`.
    pub async fn xpending(
        &mut self,
        key: &str,
        group: &str,
    ) -> Result<Vec<StreamPendingEntry>, CoreError> {
        let raw: redis::Value = redis::cmd("XPENDING")
            .arg(key)
            .arg(group)
            .arg("IDLE")
            .arg(0)
            .arg("-")
            .arg("+")
            .arg(PENDING_LIMIT)
            .query_async(&mut self.connection)
            .await?;
        let entries = rows_of(raw)
            .into_iter()
            .filter_map(|entry| {
                let cols = match entry {
                    redis::Value::Array(cols) => cols,
                    _ => return None,
                };
                if cols.len() < 4 {
                    return None;
                }
                Some(StreamPendingEntry {
                    id: value_to_text(&cols[0]),
                    consumer: value_to_text(&cols[1]),
                    delivery_time_ms: value_to_i64(&cols[2]).unwrap_or(0),
                    delivery_count: value_to_i64(&cols[3]).unwrap_or(0),
                })
            })
            .collect();
        Ok(entries)
    }

    /// `XGROUP CREATE key group id [MKSTREAM]`. `id` is usually `"$"` (start at
    /// the tail) or `"0"` (deliver everything already in the stream).
    pub async fn xgroup_create(
        &mut self,
        key: &str,
        group: &str,
        id: &str,
        mkstream: bool,
    ) -> Result<(), CoreError> {
        let mut cmd = redis::cmd("XGROUP");
        cmd.arg("CREATE").arg(key).arg(group).arg(id);
        if mkstream {
            cmd.arg("MKSTREAM");
        }
        cmd.query_async::<()>(&mut self.connection).await?;
        Ok(())
    }

    /// `XGROUP DESTROY key group` — returns 1 when the group existed.
    pub async fn xgroup_destroy(&mut self, key: &str, group: &str) -> Result<i64, CoreError> {
        let deleted: i64 = redis::cmd("XGROUP")
            .arg("DESTROY")
            .arg(key)
            .arg(group)
            .query_async(&mut self.connection)
            .await?;
        Ok(deleted)
    }

    /// `XGROUP CREATECONSUMER key group consumer` — 1 if newly created, 0 if it
    /// already existed.
    pub async fn xgroup_create_consumer(
        &mut self,
        key: &str,
        group: &str,
        consumer: &str,
    ) -> Result<i64, CoreError> {
        let created: i64 = redis::cmd("XGROUP")
            .arg("CREATECONSUMER")
            .arg(key)
            .arg(group)
            .arg(consumer)
            .query_async(&mut self.connection)
            .await?;
        Ok(created)
    }

    /// `XGROUP DELCONSUMER key group consumer` — removes a consumer and its
    /// pending entries. Returns the number of messages it had claimed.
    pub async fn xgroup_del_consumer(
        &mut self,
        key: &str,
        group: &str,
        consumer: &str,
    ) -> Result<i64, CoreError> {
        let removed: i64 = redis::cmd("XGROUP")
            .arg("DELCONSUMER")
            .arg(key)
            .arg(group)
            .arg(consumer)
            .query_async(&mut self.connection)
            .await?;
        Ok(removed)
    }

    /// `XGROUP SETID key group id` — rewind the group's delivery cursor.
    pub async fn xgroup_set_id(
        &mut self,
        key: &str,
        group: &str,
        id: &str,
    ) -> Result<(), CoreError> {
        redis::cmd("XGROUP")
            .arg("SETID")
            .arg(key)
            .arg(group)
            .arg(id)
            .query_async::<()>(&mut self.connection)
            .await?;
        Ok(())
    }

    /// `XACK key group id...` — acknowledge messages; returns how many were
    /// actually pending and got removed.
    pub async fn xack(&mut self, key: &str, group: &str, ids: &[String]) -> Result<i64, CoreError> {
        let mut cmd = redis::cmd("XACK");
        cmd.arg(key).arg(group);
        for id in ids {
            cmd.arg(id);
        }
        let acked: i64 = cmd.query_async(&mut self.connection).await?;
        Ok(acked)
    }

    /// `XAUTOCLAIM key group consumer min-idle-time 0 [COUNT n]` — hand pending
    /// messages idle for at least `min_idle_ms` to `consumer`. Returns the count
    /// of entries claimed (claimed + logically deleted) so the UI can report it.
    pub async fn xautoclaim(
        &mut self,
        key: &str,
        group: &str,
        consumer: &str,
        min_idle_ms: i64,
        count: i64,
    ) -> Result<i64, CoreError> {
        let raw: redis::Value = redis::cmd("XAUTOCLAIM")
            .arg(key)
            .arg(group)
            .arg(consumer)
            .arg(min_idle_ms)
            .arg("0")
            .arg("COUNT")
            .arg(count)
            .query_async(&mut self.connection)
            .await?;
        // Reply: [next-cursor, [claimed...], [deleted-ids...]] (RESP2) or a map
        // with the same three fields (RESP3). Claimed lives at index 1.
        let claimed = match &raw {
            redis::Value::Array(parts) => parts.get(1).map(row_count).unwrap_or(0),
            redis::Value::Map(entries) => entries
                .iter()
                .find(|(k, _)| value_to_text(k) == "items")
                .map(|(_, v)| row_count(v))
                .unwrap_or(0),
            _ => 0,
        };
        Ok(claimed)
    }
}

/// Number of rows in an array reply, ignoring the flat scalar shape.
fn row_count(value: &redis::Value) -> i64 {
    match value {
        redis::Value::Array(items) => items.len() as i64,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bulk(text: &str) -> redis::Value {
        redis::Value::BulkString(text.as_bytes().to_vec())
    }

    #[test]
    fn reads_pairs_from_flattened_array() {
        let entry = redis::Value::Array(vec![
            bulk("name"),
            bulk("consumers-1"),
            bulk("pending"),
            redis::Value::Int(3),
            bulk("last-delivered-id"),
            bulk("1-1"),
        ]);
        let pairs = pairs_of(&entry);
        assert_eq!(text_at(&pairs, "name"), "consumers-1");
        assert_eq!(int_at(&pairs, "pending"), Some(3));
        assert_eq!(text_at(&pairs, "missing"), "");
        assert_eq!(int_at(&pairs, "missing"), None);
    }

    #[test]
    fn reads_pairs_from_map() {
        let entry = redis::Value::Map(vec![
            (bulk("name"), bulk("g1")),
            (bulk("consumers"), redis::Value::Int(2)),
        ]);
        let pairs = pairs_of(&entry);
        assert_eq!(text_at(&pairs, "name"), "g1");
        assert_eq!(int_at(&pairs, "consumers"), Some(2));
    }
}
