//! Portable key snapshots: `DUMP` out, `RESTORE` in.
//!
//! A dump payload is opaque — the RDB serialization of one key, including its
//! idle time and encoding — so anything carrying it must stay binary-safe end
//! to end. That is why the archive formats live in `redis-codec` rather than
//! being written here: this module only ever moves bytes between Redis and the
//! caller, and never interprets them.

use rediscat_sdk::KeyType;

use crate::server::{value_to_i64, value_to_text};
use crate::{CoreError, RedisSession};

/// Commands pipelined per key: the payload, its remaining life, its type.
const COMMANDS_PER_KEY: usize = 3;

/// Names checked per pipelined `EXISTS` batch — one reply each, so a chunk can
/// be far bigger than a chunk of dumps.
const EXISTS_CHUNK: usize = 500;

/// One key as it left (or should enter) the server.
#[derive(Debug, Clone)]
pub struct KeyDump {
    pub key: String,
    /// Type name as the server reported it (`string`, `hash`, …).
    pub key_type: KeyType,
    /// Milliseconds left before expiry. `0` means "no expiry", which is also
    /// what `RESTORE` reads from a zero ttl.
    pub ttl_ms: i64,
    pub payload: Vec<u8>,
}

/// One key the server would not take, and the sentence it answered with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreRefusal {
    pub key: String,
    pub reason: String,
    /// The name was already taken and the caller did not ask to replace it.
    /// That is a policy answering, not a fault: a run that stops on its first
    /// refusal still skips these and carries on.
    pub conflict: bool,
}

/// What one `RESTORE` batch accomplished.
#[derive(Debug, Clone, Default)]
pub struct RestoreOutcome {
    pub restored: u64,
    /// Keys the server refused — an occupied name under `replace = false`, or a
    /// payload it would not accept. Named so the caller can report which keys
    /// were left alone instead of guessing from a count.
    pub conflicts: Vec<String>,
    /// The same refusals with what the server said about each, which is the
    /// difference between a payload a newer server wrote and a name already in
    /// the way.
    pub refusals: Vec<RestoreRefusal>,
}

impl RestoreOutcome {
    /// Fold another chunk's tally in, keeping the refusal names.
    pub fn absorb(&mut self, other: Self) {
        self.restored += other.restored;
        self.conflicts.extend(other.conflicts);
        self.refusals.extend(other.refusals);
    }

    /// Record one key the server would not take.
    fn refuse(&mut self, key: String, reason: String, conflict: bool) {
        self.conflicts.push(key.clone());
        self.refusals.push(RestoreRefusal {
            key,
            reason,
            conflict,
        });
    }
}

impl RedisSession {
    /// `DUMP` + `PTTL` + `TYPE` for one chunk of keys, in a single round trip.
    ///
    /// A key that expired between the caller's listing and this round trip
    /// answers with an error, and is simply left out: an archive must not carry
    /// an empty payload under a name that no longer exists.
    pub async fn dump_keys(&mut self, keys: &[String]) -> Result<Vec<KeyDump>, CoreError> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let mut pipe = redis::pipe();
        // One vanished key must not fail the other forty-nine: without this a
        // pipeline turns any server error into one error for the whole batch.
        pipe.ignore_errors();
        for key in keys {
            pipe.cmd("DUMP")
                .arg(key)
                .cmd("PTTL")
                .arg(key)
                .cmd("TYPE")
                .arg(key);
        }
        let replies: Vec<redis::Value> = pipe.query_async(&mut self.connection).await?;
        Ok(records_from_replies(keys, &replies))
    }

    /// How many of these names the database already holds, in pipelined
    /// `EXISTS` batches. An import asks before it restores anything so the
    /// person can choose what to do about the collisions rather than learn
    /// afterwards.
    pub async fn count_existing(&mut self, keys: &[String]) -> Result<u64, CoreError> {
        let mut taken = 0u64;
        for chunk in keys.chunks(EXISTS_CHUNK) {
            let mut pipe = redis::pipe();
            pipe.ignore_errors();
            for key in chunk {
                pipe.cmd("EXISTS").arg(key);
            }
            let replies: Vec<redis::Value> = pipe.query_async(&mut self.connection).await?;
            taken += taken_count(&replies);
        }
        Ok(taken)
    }

    /// One `RESTORE`, with the payload handed over byte for byte.
    pub async fn restore(
        &mut self,
        key: &str,
        ttl_ms: i64,
        payload: &[u8],
        replace: bool,
    ) -> Result<(), CoreError> {
        let mut command = redis::cmd("RESTORE");
        command.arg(key).arg(ttl_ms.max(0)).arg(payload);
        if replace {
            command.arg("REPLACE");
        }
        command.query_async::<()>(&mut self.connection).await?;
        Ok(())
    }

    /// `RESTORE` a whole chunk in one round trip, reporting which keys the
    /// server refused rather than stopping at the first one. A refused restore
    /// arrives as an error reply held inside the reply list.
    pub async fn restore_many(
        &mut self,
        records: &[KeyDump],
        replace: bool,
    ) -> Result<RestoreOutcome, CoreError> {
        let mut outcome = RestoreOutcome::default();
        if records.is_empty() {
            return Ok(outcome);
        }
        let mut pipe = redis::pipe();
        pipe.ignore_errors();
        for record in records {
            let mut command = redis::cmd("RESTORE");
            command
                .arg(record.key.as_str())
                .arg(record.ttl_ms.max(0))
                .arg(record.payload.as_slice());
            if replace {
                command.arg("REPLACE");
            }
            pipe.add_command(command);
        }
        let replies: Vec<redis::Value> = pipe.query_async(&mut self.connection).await?;
        for (record, reply) in records.iter().zip(replies) {
            match reply {
                redis::Value::Okay | redis::Value::SimpleString(_) => outcome.restored += 1,
                // The reply says what was wrong — a payload newer than this
                // server, a name already taken — and that sentence is the whole
                // reason a person needs to read.
                redis::Value::ServerError(error) => {
                    // A taken name is the conflict policy doing its job, not a
                    // fault worth stopping an import over.
                    let taken = error.code().eq_ignore_ascii_case("BUSYKEY");
                    outcome.refuse(record.key.clone(), refusal_reason(&error), taken);
                }
                _ => outcome.refuse(
                    record.key.clone(),
                    "the destination refused the key".to_string(),
                    false,
                ),
            }
        }
        Ok(outcome)
    }

    /// Replay write commands in file order, one round trip per chunk.
    ///
    /// The commands come from a `RESP` or `COMMAND` export, so a value may be
    /// binary and goes out byte for byte. A refusal is reported against the
    /// command that earned it rather than ending the batch: an import that stops
    /// at the first key a server dislikes leaves the rest unread.
    pub async fn replay_many(
        &mut self,
        commands: &[Vec<Vec<u8>>],
    ) -> Result<Vec<Option<String>>, CoreError> {
        if commands.is_empty() {
            return Ok(Vec::new());
        }
        let mut pipe = redis::pipe();
        pipe.ignore_errors();
        for command in commands {
            let Some((verb, args)) = command.split_first() else {
                return Err(CoreError::InvalidConfig("empty command".into()));
            };
            let name = std::str::from_utf8(verb)
                .map_err(|_| CoreError::InvalidConfig("a command name is not text".into()))?;
            let mut replayed = redis::cmd(name);
            for arg in args {
                replayed.arg(arg.as_slice());
            }
            pipe.add_command(replayed);
        }
        let replies: Vec<redis::Value> = pipe.query_async(&mut self.connection).await?;
        Ok(replies
            .into_iter()
            .map(|reply| match reply {
                redis::Value::ServerError(error) => Some(refusal_reason(&error)),
                _ => None,
            })
            .collect())
    }
}

/// The sentence a server put behind a refusal. Its code alone (`ERR`,
/// `BUSYKEY`) says nothing a person can act on, so the detail is preferred and
/// the whole reply is only shown when there is no detail to show.
fn refusal_reason(error: &redis::ServerError) -> String {
    error
        .details()
        .map(str::to_string)
        .unwrap_or_else(|| error.to_string())
}

/// Count the `EXISTS` replies that said "there is one". `EXISTS` answers 0 or 1
/// for a single key; anything else is a failed reply and is not counted.
fn taken_count(replies: &[redis::Value]) -> u64 {
    replies
        .iter()
        .filter(|reply| value_to_i64(reply).is_some_and(|found| found > 0))
        .count() as u64
}

/// Zip one chunk's interleaved replies into records. Anything that is not a
/// payload — an error reply, a nil, an empty bulk string — drops that key.
fn records_from_replies(keys: &[String], replies: &[redis::Value]) -> Vec<KeyDump> {
    let mut records = Vec::with_capacity(keys.len());
    for (key, group) in keys
        .iter()
        .zip(replies.as_chunks::<COMMANDS_PER_KEY>().0)
    {
        let payload = match &group[0] {
            redis::Value::BulkString(bytes) if !bytes.is_empty() => bytes.clone(),
            _ => continue,
        };
        let ttl_ms = value_to_i64(&group[1]).filter(|ttl| *ttl > 0).unwrap_or(0);
        let key_type = KeyType::from_redis_type(&value_to_text(&group[2]));
        records.push(KeyDump {
            key: key.clone(),
            key_type,
            ttl_ms,
            payload,
        });
    }
    records
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bulk(bytes: &[u8]) -> redis::Value {
        redis::Value::BulkString(bytes.to_vec())
    }

    fn keys(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| (*name).to_string()).collect()
    }

    #[test]
    fn zips_payload_ttl_and_type_per_key() {
        let records = records_from_replies(
            &keys(&["user:1", "cache:hit"]),
            &[
                bulk(b"\x00payload"),
                redis::Value::Int(60_000),
                redis::Value::SimpleString("string".into()),
                bulk(b"\x00other"),
                redis::Value::Int(-1),
                redis::Value::SimpleString("hash".into()),
            ],
        );

        assert_eq!(records.len(), 2);
        assert_eq!(records[0].key, "user:1");
        assert_eq!(records[0].payload, b"\x00payload");
        assert_eq!(records[0].ttl_ms, 60_000);
        assert_eq!(records[0].key_type, KeyType::String);
        // A key without an expiry is archived as "never", not as a negative ttl.
        assert_eq!(records[1].ttl_ms, 0);
        assert_eq!(records[1].key_type, KeyType::Hash);
    }

    #[test]
    fn a_key_that_vanished_mid_flight_is_left_out() {
        let records = records_from_replies(
            &keys(&["gone", "kept"]),
            &[
                redis::Value::Nil,
                redis::Value::Int(-2),
                redis::Value::SimpleString("none".into()),
                bulk(b"\x00body"),
                redis::Value::Int(1_500),
                redis::Value::SimpleString("set".into()),
            ],
        );

        assert_eq!(records.len(), 1);
        assert_eq!(records[0].key, "kept");
        assert_eq!(records[0].key_type, KeyType::Set);
    }

    #[test]
    fn a_truncated_reply_carries_no_record_forward() {
        // Two keys, replies for one and a half: the partial group is dropped
        // rather than read as a key with an empty payload.
        let records = records_from_replies(
            &keys(&["a", "b"]),
            &[
                bulk(b"\x00body"),
                redis::Value::Int(0),
                redis::Value::SimpleString("string".into()),
                redis::Value::Int(1),
            ],
        );
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].key, "a");
    }

    #[test]
    fn an_empty_payload_is_not_a_key_worth_archiving() {
        let records = records_from_replies(
            &keys(&["empty"]),
            &[
                bulk(b""),
                redis::Value::Int(1_000),
                redis::Value::SimpleString("string".into()),
            ],
        );
        assert!(records.is_empty());
    }

    #[test]
    fn counts_only_the_names_that_are_taken() {
        let replies = [
            redis::Value::Int(1),
            redis::Value::Int(0),
            redis::Value::Int(2),
            redis::Value::Nil,
            redis::Value::SimpleString("taken".into()),
        ];
        // Anything positive is a collision, whether the server counted one key
        // or two; a nil and a word are not counts and are left out rather than
        // guessed at.
        assert_eq!(taken_count(&replies), 2);
        assert_eq!(taken_count(&[]), 0);
    }

    #[test]
    fn outcome_tallies_across_chunks_and_keeps_refusals() {
        let mut outcome = RestoreOutcome {
            restored: 2,
            conflicts: vec!["taken:1".into()],
            refusals: vec![RestoreRefusal {
                key: "taken:1".into(),
                reason: "BUSYKEY".into(),
                conflict: true,
            }],
        };
        outcome.absorb(RestoreOutcome {
            restored: 3,
            conflicts: vec!["taken:2".into(), "taken:3".into()],
            ..RestoreOutcome::default()
        });
        assert_eq!(outcome.restored, 5);
        assert_eq!(outcome.conflicts, ["taken:1", "taken:2", "taken:3"]);
        assert_eq!(outcome.refusals.len(), 1, "a reason survives the fold");
    }

    #[test]
    fn a_refusal_keeps_the_servers_own_sentence() {
        let reply =
            redis::parse_redis_value(b"-ERR DUMP payload version or checksum are wrong\r\n")
                .expect("an error reply parses");
        let redis::Value::ServerError(error) = reply else {
            panic!("expected an error reply");
        };
        assert_eq!(
            refusal_reason(&error),
            "DUMP payload version or checksum are wrong"
        );
    }
}
