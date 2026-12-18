//! Rebuilding a key at the destination instead of carrying its payload.
//!
//! `DUMP`/`RESTORE` moves the source's own RDB serialization, and a server
//! older than that serialization refuses it whole. A key can still cross a
//! version gap: read its elements here and write them there with the ordinary
//! commands, so the destination stores what it understood rather than what the
//! source encoded. The cost is exactly that — the source's encoding is lost,
//! and a type with no command-level shape (a module's value) cannot be rebuilt
//! at all.
//!
//! A batch reads its elements and writes them a page at a time, pipelining
//! every key in the batch into one round trip per page. That is what keeps a
//! version gap from costing two round trips per command per key on a public
//! link.

use redis::{Cmd, FromRedisValue, Value, cmd};
use rediscat_sdk::ValueBundle;

use crate::server::{value_to_i64, value_to_text};
use crate::{CoreError, RedisSession};

/// Elements read and written per round trip.
pub const REBUILD_CHUNK: usize = 200;

/// The largest string this mode carries in one `GET`. A rebuild holds the
/// value in memory on both sides of the wire, which a payload move does not.
pub const MAX_REBUILD_STRING: u64 = 32 * 1024 * 1024;

/// Why one key did not make it to the destination.
#[derive(Debug)]
pub enum CopyFailure {
    /// The key itself could not be rebuilt. The walk carries on.
    Key(String),
    /// A connection broke; nothing after it is attempted.
    Link(CoreError),
}

/// One key a batch rebuild should move from the source to the destination.
#[derive(Debug, Clone)]
pub(crate) struct RebuildJob {
    /// Source name the value is read from.
    pub from: String,
    /// Destination name the value lands on.
    pub landing: String,
    /// Drop the landing name first because the write appends.
    pub replace: bool,
}

/// The shape of a value once the server has named its type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    String,
    Hash,
    List,
    Set,
    ZSet,
    Stream,
}

/// One key whose type has been read and whose value is still to cross.
#[derive(Debug, Clone, Copy)]
struct Pending {
    job: usize,
    /// Remaining life in milliseconds; `0` means no expiry to write.
    ttl: i64,
}

/// One successful write whose length the destination should confirm.
#[derive(Debug, Clone, Copy)]
struct Check {
    job: usize,
    kind: Kind,
    count: u64,
}

/// The cursor-and-counts state of one `HSCAN`/`SSCAN` key.
struct ScanState {
    job: usize,
    cursor: u64,
    bytes: u64,
    count: u64,
    failed: Option<String>,
    done: bool,
}

impl ScanState {
    fn new(job: usize) -> Self {
        Self {
            job,
            cursor: 0,
            bytes: 0,
            count: 0,
            failed: None,
            done: false,
        }
    }
}

/// The offset-and-counts state of one `LRANGE`/`ZRANGE` key.
struct RangeState {
    job: usize,
    offset: i64,
    bytes: u64,
    count: u64,
    failed: Option<String>,
    done: bool,
}

impl RangeState {
    fn new(job: usize) -> Self {
        Self {
            job,
            offset: 0,
            bytes: 0,
            count: 0,
            failed: None,
            done: false,
        }
    }
}

/// The range-window state of one stream key.
struct StreamState {
    job: usize,
    start: Vec<u8>,
    boundary: Option<Vec<u8>>,
    bytes: u64,
    count: u64,
    failed: Option<String>,
    done: bool,
}

impl StreamState {
    fn new(job: usize) -> Self {
        Self {
            job,
            start: b"-".to_vec(),
            boundary: None,
            bytes: 0,
            count: 0,
            failed: None,
            done: false,
        }
    }
}

impl RedisSession {
    /// Read one key here and write it there under `landing`, element by element.
    ///
    /// `replace` drops the landing name first: a rebuild appends (`RPUSH`,
    /// `SADD`, `HSET`), so a leftover value of the same name would be merged
    /// with rather than replaced by the copy.
    pub async fn rebuild_into(
        &mut self,
        target: &mut RedisSession,
        key: &str,
        landing: &str,
        replace: bool,
        keep_ttl: bool,
        verify: bool,
    ) -> Result<u64, CopyFailure> {
        let jobs = [RebuildJob {
            from: key.to_string(),
            landing: landing.to_string(),
            replace,
        }];
        let mut outcomes = self
            .rebuild_slice(target, &jobs, keep_ttl, verify)
            .await
            .map_err(CopyFailure::Link)?;
        match outcomes.pop() {
            Some(Ok(bytes)) => Ok(bytes),
            Some(Err(reason)) => Err(CopyFailure::Key(reason)),
            None => Err(CopyFailure::Key("the key could not be rebuilt".to_string())),
        }
    }

    /// Rebuild a batch of keys, each result in job order.
    ///
    /// `TYPE` and `PTTL` for the whole batch share one round trip on the
    /// source; each type's pages are read into one pipeline and written into
    /// another, so a batch of two hundred keys costs a handful of round trips
    /// rather than a handful per key. A refusal is reported against the key
    /// that earned it instead of ending the batch; only a broken link stops
    /// the call.
    pub(crate) async fn rebuild_slice(
        &mut self,
        target: &mut RedisSession,
        jobs: &[RebuildJob],
        keep_ttl: bool,
        verify: bool,
    ) -> Result<Vec<Result<u64, String>>, CoreError> {
        let mut results: Vec<Option<Result<u64, String>>> = vec![None; jobs.len()];
        if jobs.is_empty() {
            return Ok(Vec::new());
        }

        let mut meta = redis::pipe();
        meta.ignore_errors();
        for job in jobs {
            meta.cmd("TYPE").arg(&job.from);
            if keep_ttl {
                meta.cmd("PTTL").arg(&job.from);
            }
        }
        let replies: Vec<Value> = meta.query_async(&mut self.connection).await?;
        let stride = if keep_ttl { 2 } else { 1 };

        let mut strings: Vec<Pending> = Vec::new();
        let mut hashes: Vec<Pending> = Vec::new();
        let mut lists: Vec<Pending> = Vec::new();
        let mut sets: Vec<Pending> = Vec::new();
        let mut zsets: Vec<Pending> = Vec::new();
        let mut streams: Vec<Pending> = Vec::new();

        for (index, slot) in results.iter_mut().enumerate() {
            let Some(group) = replies.get(index * stride..index * stride + stride) else {
                *slot = Some(Err("the source did not answer for this key".to_string()));
                continue;
            };
            let raw = match &group[0] {
                Value::ServerError(error) => {
                    *slot = Some(Err(server_error_text(error)));
                    continue;
                }
                reply => value_to_text(reply),
            };
            let kind = match raw.as_str() {
                "string" => Kind::String,
                "hash" => Kind::Hash,
                "list" => Kind::List,
                "set" => Kind::Set,
                "zset" => Kind::ZSet,
                "stream" => Kind::Stream,
                "none" => {
                    *slot = Some(Err("the key expired before it was read".to_string()));
                    continue;
                }
                other => {
                    *slot = Some(Err(format!(
                        "a {other} value has no commands to rebuild it with"
                    )));
                    continue;
                }
            };
            let ttl = if keep_ttl {
                match &group[1] {
                    Value::ServerError(error) => {
                        *slot = Some(Err(server_error_text(error)));
                        continue;
                    }
                    reply => value_to_i64(reply).filter(|value| *value > 0).unwrap_or(0),
                }
            } else {
                0
            };
            let pending = Pending { job: index, ttl };
            match kind {
                Kind::String => strings.push(pending),
                Kind::Hash => hashes.push(pending),
                Kind::List => lists.push(pending),
                Kind::Set => sets.push(pending),
                Kind::ZSet => zsets.push(pending),
                Kind::Stream => streams.push(pending),
            }
        }

        // A rebuild appends for every type but a string, so `Replace` has to
        // drop the old value before the first page lands. Strings do not need
        // the round trip: `SET` replaces whatever held the name.
        let erase: Vec<usize> = hashes
            .iter()
            .chain(&lists)
            .chain(&sets)
            .chain(&zsets)
            .chain(&streams)
            .filter(|pending| jobs[pending.job].replace)
            .map(|pending| pending.job)
            .collect();
        if !erase.is_empty() {
            let mut pipe = redis::pipe();
            pipe.ignore_errors();
            for job in &erase {
                pipe.cmd("DEL").arg(&jobs[*job].landing);
            }
            let replies: Vec<Value> = pipe.query_async(&mut target.connection).await?;
            for (job, reply) in erase.iter().zip(replies) {
                if let Value::ServerError(error) = reply {
                    results[*job] = Some(Err(server_error_text(&error)));
                }
            }
            let alive = |pending: &Pending| results[pending.job].is_none();
            hashes.retain(alive);
            lists.retain(alive);
            sets.retain(alive);
            zsets.retain(alive);
            streams.retain(alive);
        }

        let mut checks: Vec<Check> = Vec::new();
        rebuild_strings(self, target, jobs, &strings, &mut results, &mut checks).await?;
        rebuild_hashes(self, target, jobs, &hashes, &mut results, &mut checks).await?;
        rebuild_lists(self, target, jobs, &lists, &mut results, &mut checks).await?;
        rebuild_sets(self, target, jobs, &sets, &mut results, &mut checks).await?;
        rebuild_zsets(self, target, jobs, &zsets, &mut results, &mut checks).await?;
        rebuild_streams(self, target, jobs, &streams, &mut results, &mut checks).await?;

        if verify && !checks.is_empty() {
            let mut pipe = redis::pipe();
            pipe.ignore_errors();
            for check in &checks {
                pipe.cmd(length_command(check.kind))
                    .arg(&jobs[check.job].landing);
            }
            let replies: Vec<Value> = pipe.query_async(&mut target.connection).await?;
            for (check, reply) in checks.iter().zip(replies) {
                let verdict = match reply {
                    Value::ServerError(error) => Err(server_error_text(&error)),
                    reply => match value_to_i64(&reply) {
                        Some(actual) if actual.max(0) as u64 == check.count => Ok(()),
                        Some(actual) => Err(format!(
                            "the destination holds {} where the source held {}",
                            actual.max(0),
                            check.count
                        )),
                        None => Err("the destination did not report a length".to_string()),
                    },
                };
                if let Err(reason) = verdict {
                    results[check.job] = Some(Err(reason));
                }
            }
        }

        // The expiry is applied after verification, as the one-key rebuild did:
        // a key whose check failed is not given a countdown it never earned.
        let expiries: Vec<(usize, i64)> = hashes
            .iter()
            .chain(&lists)
            .chain(&sets)
            .chain(&zsets)
            .chain(&streams)
            .filter(|pending| pending.ttl > 0 && matches!(results[pending.job], Some(Ok(_))))
            .map(|pending| (pending.job, pending.ttl))
            .collect();
        if !expiries.is_empty() {
            let mut pipe = redis::pipe();
            pipe.ignore_errors();
            for (job, ttl) in &expiries {
                pipe.cmd("PEXPIRE").arg(&jobs[*job].landing).arg(*ttl);
            }
            let replies: Vec<Value> = pipe.query_async(&mut target.connection).await?;
            for ((job, _), reply) in expiries.iter().zip(replies) {
                if let Value::ServerError(error) = reply {
                    results[*job] = Some(Err(server_error_text(&error)));
                }
            }
        }

        Ok(results
            .into_iter()
            .map(|entry| match entry {
                Some(result) => result,
                None => Err("the key was not rebuilt".to_string()),
            })
            .collect())
    }

    /// Write one already-decoded value at `landing`, element by element.
    ///
    /// This is the file's side of a rebuild: the elements came out of a dump
    /// written with encodings this server does not read, so they are written
    /// with the ordinary commands and the destination stores what it
    /// understood. `replace` drops the name first. Without it a name already
    /// taken is refused rather than merged into, since a rebuild appends.
    pub async fn write_bundle(
        &mut self,
        landing: &str,
        value: &ValueBundle,
        ttl_ms: i64,
        replace: bool,
    ) -> Result<u64, CopyFailure> {
        if replace {
            ask::<i64>(self, cmd("DEL").arg(landing)).await?;
        } else {
            let taken: i64 = ask(self, cmd("EXISTS").arg(landing)).await?;
            if taken > 0 {
                return Err(CopyFailure::Key(
                    "the destination already holds a key under this name".to_string(),
                ));
            }
        }

        match value {
            ValueBundle::String(payload) => {
                if payload.len() as u64 > MAX_REBUILD_STRING {
                    return Err(CopyFailure::Key(format!(
                        "the string is {} bytes; a rebuild carries at most {MAX_REBUILD_STRING}",
                        payload.len()
                    )));
                }
                ask::<()>(self, cmd("SET").arg(landing).arg(payload.as_slice())).await?;
            }
            ValueBundle::Hash(pairs) => {
                for chunk in pairs.chunks(REBUILD_CHUNK) {
                    let mut write = cmd("HSET");
                    write.arg(landing);
                    for (field, value) in chunk {
                        write.arg(field.as_slice()).arg(value.as_slice());
                    }
                    ask::<()>(self, &mut write).await?;
                }
            }
            ValueBundle::List(values) => {
                for chunk in values.chunks(REBUILD_CHUNK) {
                    let mut write = cmd("RPUSH");
                    write.arg(landing);
                    for value in chunk {
                        write.arg(value.as_slice());
                    }
                    ask::<()>(self, &mut write).await?;
                }
            }
            ValueBundle::Set(values) => {
                for chunk in values.chunks(REBUILD_CHUNK) {
                    let mut write = cmd("SADD");
                    write.arg(landing);
                    for value in chunk {
                        write.arg(value.as_slice());
                    }
                    ask::<()>(self, &mut write).await?;
                }
            }
            ValueBundle::ZSet(entries) => {
                for chunk in entries.chunks(REBUILD_CHUNK) {
                    let mut write = cmd("ZADD");
                    write.arg(landing);
                    for (member, score) in chunk {
                        // `ZADD` reads the score first, the member second.
                        write.arg(*score).arg(member.as_slice());
                    }
                    ask::<()>(self, &mut write).await?;
                }
            }
            ValueBundle::Stream { entries, .. } => {
                for (id, fields) in entries {
                    let mut write = cmd("XADD");
                    write.arg(landing).arg(id);
                    for (field, value) in fields {
                        write.arg(field.as_slice()).arg(value.as_slice());
                    }
                    ask::<()>(self, &mut write).await?;
                }
            }
            ValueBundle::Module => {
                return Err(CopyFailure::Key(
                    "a module value has no commands to rebuild it with".to_string(),
                ));
            }
        }

        if ttl_ms > 0 {
            ask::<i64>(self, cmd("PEXPIRE").arg(landing).arg(ttl_ms)).await?;
        }
        Ok(value.bytes())
    }
}

/// The command that reports how much a type holds, once it has been written.
fn length_command(kind: Kind) -> &'static str {
    match kind {
        Kind::String => "STRLEN",
        Kind::Hash => "HLEN",
        Kind::List => "LLEN",
        Kind::Set => "SCARD",
        Kind::ZSet => "ZCARD",
        Kind::Stream => "XLEN",
    }
}

/// Read every string in the batch with two round trips: lengths, then bodies.
async fn rebuild_strings(
    source: &mut RedisSession,
    target: &mut RedisSession,
    jobs: &[RebuildJob],
    pending: &[Pending],
    results: &mut [Option<Result<u64, String>>],
    checks: &mut Vec<Check>,
) -> Result<(), CoreError> {
    if pending.is_empty() {
        return Ok(());
    }
    let mut lengths = redis::pipe();
    lengths.ignore_errors();
    for item in pending {
        lengths.cmd("STRLEN").arg(&jobs[item.job].from);
    }
    let replies: Vec<Value> = lengths.query_async(&mut source.connection).await?;

    let mut sized: Vec<usize> = Vec::with_capacity(pending.len());
    for (index, item) in pending.iter().enumerate() {
        let verdict = match replies.get(index) {
            Some(Value::ServerError(error)) => Err(server_error_text(error)),
            Some(reply) => match value_to_i64(reply) {
                Some(len) if len > MAX_REBUILD_STRING as i64 => Err(format!(
                    "the string is {len} bytes; a rebuild carries at most {MAX_REBUILD_STRING}"
                )),
                Some(_) => Ok(()),
                None => Err("the source did not report a length".to_string()),
            },
            None => Err("the source did not answer for this key".to_string()),
        };
        match verdict {
            Ok(()) => sized.push(index),
            Err(reason) => results[item.job] = Some(Err(reason)),
        }
    }
    if sized.is_empty() {
        return Ok(());
    }

    let mut gets = redis::pipe();
    gets.ignore_errors();
    for &index in &sized {
        gets.cmd("GET").arg(&jobs[pending[index].job].from);
    }
    let replies: Vec<Value> = gets.query_async(&mut source.connection).await?;

    let mut sets = redis::pipe();
    sets.ignore_errors();
    let mut written: Vec<(usize, u64)> = Vec::new();
    for (slot, &index) in sized.iter().enumerate() {
        let item = pending[index];
        let payload = match replies.get(slot) {
            Some(Value::BulkString(bytes)) => Some(bytes.clone()),
            Some(Value::SimpleString(text)) => Some(text.as_bytes().to_vec()),
            Some(Value::Nil) | None => {
                results[item.job] = Some(Err("the key expired before it was read".to_string()));
                None
            }
            Some(Value::ServerError(error)) => {
                results[item.job] = Some(Err(server_error_text(error)));
                None
            }
            Some(_) => {
                results[item.job] = Some(Err(
                    "the source answered with something unreadable".to_string()
                ));
                None
            }
        };
        let Some(payload) = payload else {
            continue;
        };
        let len = payload.len() as u64;
        let mut command = cmd("SET");
        command.arg(&jobs[item.job].landing).arg(payload.as_slice());
        if item.ttl > 0 {
            command.arg("PX").arg(item.ttl);
        }
        sets.add_command(command);
        written.push((index, len));
    }
    if written.is_empty() {
        return Ok(());
    }
    let replies: Vec<Value> = sets.query_async(&mut target.connection).await?;
    for ((index, len), reply) in written.iter().zip(replies) {
        let job = pending[*index].job;
        if let Value::ServerError(error) = reply {
            results[job] = Some(Err(server_error_text(&error)));
        } else {
            results[job] = Some(Ok(*len));
            checks.push(Check {
                job,
                kind: Kind::String,
                count: *len,
            });
        }
    }
    Ok(())
}

/// Read hash pages with pipelined `HSCAN`, writing each page's `HSET` together.
async fn rebuild_hashes(
    source: &mut RedisSession,
    target: &mut RedisSession,
    jobs: &[RebuildJob],
    pending: &[Pending],
    results: &mut [Option<Result<u64, String>>],
    checks: &mut Vec<Check>,
) -> Result<(), CoreError> {
    if pending.is_empty() {
        return Ok(());
    }
    let mut states: Vec<ScanState> = pending
        .iter()
        .map(|item| ScanState::new(item.job))
        .collect();
    loop {
        let active: Vec<usize> = states
            .iter()
            .enumerate()
            .filter(|(_, state)| !state.done && state.failed.is_none())
            .map(|(index, _)| index)
            .collect();
        if active.is_empty() {
            break;
        }
        let mut reads = redis::pipe();
        reads.ignore_errors();
        for &index in &active {
            let state = &states[index];
            reads
                .cmd("HSCAN")
                .arg(&jobs[state.job].from)
                .arg(state.cursor)
                .arg("COUNT")
                .arg(REBUILD_CHUNK as u64);
        }
        let replies: Vec<Value> = reads.query_async(&mut source.connection).await?;

        let mut writes = redis::pipe();
        writes.ignore_errors();
        let mut owners: Vec<usize> = Vec::new();
        for (slot, &index) in active.iter().enumerate() {
            let state = &mut states[index];
            let Some(reply) = replies.get(slot) else {
                state.failed = Some("the source did not answer for this key".to_string());
                continue;
            };
            if let Value::ServerError(error) = reply {
                state.failed = Some(server_error_text(error));
                continue;
            }
            let Some((cursor, flat)) = scan_reply(reply) else {
                state.failed = Some("the source answered with something unreadable".to_string());
                continue;
            };
            state.cursor = cursor;
            state.done = cursor == 0;
            if flat.is_empty() {
                continue;
            }
            let mut write = cmd("HSET");
            write.arg(&jobs[state.job].landing);
            for pair in flat.chunks(2) {
                let [field, value] = pair else {
                    continue;
                };
                write.arg(field.as_slice()).arg(value.as_slice());
                state.bytes += (field.len() + value.len()) as u64;
                state.count += 1;
            }
            writes.add_command(write);
            owners.push(index);
        }
        if !owners.is_empty() {
            let replies: Vec<Value> = writes.query_async(&mut target.connection).await?;
            for (index, reply) in owners.iter().zip(replies) {
                if let Value::ServerError(error) = reply {
                    let state = &mut states[*index];
                    if state.failed.is_none() {
                        state.failed = Some(server_error_text(&error));
                    }
                }
            }
        }
    }
    for state in states {
        match state.failed {
            Some(reason) => results[state.job] = Some(Err(reason)),
            None => {
                results[state.job] = Some(Ok(state.bytes));
                checks.push(Check {
                    job: state.job,
                    kind: Kind::Hash,
                    count: state.count,
                });
            }
        }
    }
    Ok(())
}

/// Read set pages with pipelined `SSCAN`, writing each page's `SADD` together.
async fn rebuild_sets(
    source: &mut RedisSession,
    target: &mut RedisSession,
    jobs: &[RebuildJob],
    pending: &[Pending],
    results: &mut [Option<Result<u64, String>>],
    checks: &mut Vec<Check>,
) -> Result<(), CoreError> {
    if pending.is_empty() {
        return Ok(());
    }
    let mut states: Vec<ScanState> = pending
        .iter()
        .map(|item| ScanState::new(item.job))
        .collect();
    loop {
        let active: Vec<usize> = states
            .iter()
            .enumerate()
            .filter(|(_, state)| !state.done && state.failed.is_none())
            .map(|(index, _)| index)
            .collect();
        if active.is_empty() {
            break;
        }
        let mut reads = redis::pipe();
        reads.ignore_errors();
        for &index in &active {
            let state = &states[index];
            reads
                .cmd("SSCAN")
                .arg(&jobs[state.job].from)
                .arg(state.cursor)
                .arg("COUNT")
                .arg(REBUILD_CHUNK as u64);
        }
        let replies: Vec<Value> = reads.query_async(&mut source.connection).await?;

        let mut writes = redis::pipe();
        writes.ignore_errors();
        let mut owners: Vec<usize> = Vec::new();
        for (slot, &index) in active.iter().enumerate() {
            let state = &mut states[index];
            let Some(reply) = replies.get(slot) else {
                state.failed = Some("the source did not answer for this key".to_string());
                continue;
            };
            if let Value::ServerError(error) = reply {
                state.failed = Some(server_error_text(error));
                continue;
            }
            let Some((cursor, members)) = scan_reply(reply) else {
                state.failed = Some("the source answered with something unreadable".to_string());
                continue;
            };
            state.cursor = cursor;
            state.done = cursor == 0;
            if members.is_empty() {
                continue;
            }
            let mut write = cmd("SADD");
            write.arg(&jobs[state.job].landing);
            for member in &members {
                write.arg(member.as_slice());
                state.bytes += member.len() as u64;
                state.count += 1;
            }
            writes.add_command(write);
            owners.push(index);
        }
        if !owners.is_empty() {
            let replies: Vec<Value> = writes.query_async(&mut target.connection).await?;
            for (index, reply) in owners.iter().zip(replies) {
                if let Value::ServerError(error) = reply {
                    let state = &mut states[*index];
                    if state.failed.is_none() {
                        state.failed = Some(server_error_text(&error));
                    }
                }
            }
        }
    }
    for state in states {
        match state.failed {
            Some(reason) => results[state.job] = Some(Err(reason)),
            None => {
                results[state.job] = Some(Ok(state.bytes));
                checks.push(Check {
                    job: state.job,
                    kind: Kind::Set,
                    count: state.count,
                });
            }
        }
    }
    Ok(())
}

/// Read list pages with pipelined `LRANGE`, writing each page's `RPUSH` together.
async fn rebuild_lists(
    source: &mut RedisSession,
    target: &mut RedisSession,
    jobs: &[RebuildJob],
    pending: &[Pending],
    results: &mut [Option<Result<u64, String>>],
    checks: &mut Vec<Check>,
) -> Result<(), CoreError> {
    if pending.is_empty() {
        return Ok(());
    }
    let mut states: Vec<RangeState> = pending
        .iter()
        .map(|item| RangeState::new(item.job))
        .collect();
    loop {
        let active: Vec<usize> = states
            .iter()
            .enumerate()
            .filter(|(_, state)| !state.done && state.failed.is_none())
            .map(|(index, _)| index)
            .collect();
        if active.is_empty() {
            break;
        }
        let mut reads = redis::pipe();
        reads.ignore_errors();
        for &index in &active {
            let state = &states[index];
            let stop = state.offset + REBUILD_CHUNK as i64 - 1;
            reads
                .cmd("LRANGE")
                .arg(&jobs[state.job].from)
                .arg(state.offset)
                .arg(stop);
        }
        let replies: Vec<Value> = reads.query_async(&mut source.connection).await?;

        let mut writes = redis::pipe();
        writes.ignore_errors();
        let mut owners: Vec<usize> = Vec::new();
        for (slot, &index) in active.iter().enumerate() {
            let state = &mut states[index];
            let Some(reply) = replies.get(slot) else {
                state.failed = Some("the source did not answer for this key".to_string());
                continue;
            };
            if let Value::ServerError(error) = reply {
                state.failed = Some(server_error_text(error));
                continue;
            }
            let Some(items) = bulk_array(reply) else {
                state.failed = Some("the source answered with something unreadable".to_string());
                continue;
            };
            if items.is_empty() {
                state.done = true;
                continue;
            }
            let mut write = cmd("RPUSH");
            write.arg(&jobs[state.job].landing);
            for item in &items {
                write.arg(item.as_slice());
                state.bytes += item.len() as u64;
            }
            state.count += items.len() as u64;
            state.done = items.len() < REBUILD_CHUNK;
            state.offset += items.len() as i64;
            writes.add_command(write);
            owners.push(index);
        }
        if !owners.is_empty() {
            let replies: Vec<Value> = writes.query_async(&mut target.connection).await?;
            for (index, reply) in owners.iter().zip(replies) {
                if let Value::ServerError(error) = reply {
                    let state = &mut states[*index];
                    if state.failed.is_none() {
                        state.failed = Some(server_error_text(&error));
                    }
                }
            }
        }
    }
    for state in states {
        match state.failed {
            Some(reason) => results[state.job] = Some(Err(reason)),
            None => {
                results[state.job] = Some(Ok(state.bytes));
                checks.push(Check {
                    job: state.job,
                    kind: Kind::List,
                    count: state.count,
                });
            }
        }
    }
    Ok(())
}

/// Read sorted-set pages with pipelined `ZRANGE`, writing `ZADD` together.
async fn rebuild_zsets(
    source: &mut RedisSession,
    target: &mut RedisSession,
    jobs: &[RebuildJob],
    pending: &[Pending],
    results: &mut [Option<Result<u64, String>>],
    checks: &mut Vec<Check>,
) -> Result<(), CoreError> {
    if pending.is_empty() {
        return Ok(());
    }
    let mut states: Vec<RangeState> = pending
        .iter()
        .map(|item| RangeState::new(item.job))
        .collect();
    loop {
        let active: Vec<usize> = states
            .iter()
            .enumerate()
            .filter(|(_, state)| !state.done && state.failed.is_none())
            .map(|(index, _)| index)
            .collect();
        if active.is_empty() {
            break;
        }
        let mut reads = redis::pipe();
        reads.ignore_errors();
        for &index in &active {
            let state = &states[index];
            let stop = state.offset + REBUILD_CHUNK as i64 - 1;
            reads
                .cmd("ZRANGE")
                .arg(&jobs[state.job].from)
                .arg(state.offset)
                .arg(stop)
                .arg("WITHSCORES");
        }
        let replies: Vec<Value> = reads.query_async(&mut source.connection).await?;

        let mut writes = redis::pipe();
        writes.ignore_errors();
        let mut owners: Vec<usize> = Vec::new();
        for (slot, &index) in active.iter().enumerate() {
            let state = &mut states[index];
            let Some(reply) = replies.get(slot) else {
                state.failed = Some("the source did not answer for this key".to_string());
                continue;
            };
            if let Value::ServerError(error) = reply {
                state.failed = Some(server_error_text(error));
                continue;
            }
            let Some(flat) = bulk_array(reply) else {
                state.failed = Some("the source answered with something unreadable".to_string());
                continue;
            };
            if flat.is_empty() {
                state.done = true;
                continue;
            }
            let mut write = cmd("ZADD");
            write.arg(&jobs[state.job].landing);
            let mut entries = 0u64;
            for pair in flat.chunks(2) {
                let [member, score] = pair else {
                    continue;
                };
                // `ZADD` reads the score first, the member second.
                write.arg(score.as_slice()).arg(member.as_slice());
                state.bytes += (member.len() + score.len()) as u64;
                state.count += 1;
                entries += 1;
            }
            state.done = entries < REBUILD_CHUNK as u64;
            state.offset += entries as i64;
            writes.add_command(write);
            owners.push(index);
        }
        if !owners.is_empty() {
            let replies: Vec<Value> = writes.query_async(&mut target.connection).await?;
            for (index, reply) in owners.iter().zip(replies) {
                if let Value::ServerError(error) = reply {
                    let state = &mut states[*index];
                    if state.failed.is_none() {
                        state.failed = Some(server_error_text(&error));
                    }
                }
            }
        }
    }
    for state in states {
        match state.failed {
            Some(reason) => results[state.job] = Some(Err(reason)),
            None => {
                results[state.job] = Some(Ok(state.bytes));
                checks.push(Check {
                    job: state.job,
                    kind: Kind::ZSet,
                    count: state.count,
                });
            }
        }
    }
    Ok(())
}

/// Read stream pages with pipelined `XRANGE`, writing the `XADD`s together.
async fn rebuild_streams(
    source: &mut RedisSession,
    target: &mut RedisSession,
    jobs: &[RebuildJob],
    pending: &[Pending],
    results: &mut [Option<Result<u64, String>>],
    checks: &mut Vec<Check>,
) -> Result<(), CoreError> {
    if pending.is_empty() {
        return Ok(());
    }
    let mut states: Vec<StreamState> = pending
        .iter()
        .map(|item| StreamState::new(item.job))
        .collect();
    loop {
        let active: Vec<usize> = states
            .iter()
            .enumerate()
            .filter(|(_, state)| !state.done && state.failed.is_none())
            .map(|(index, _)| index)
            .collect();
        if active.is_empty() {
            break;
        }
        let mut reads = redis::pipe();
        reads.ignore_errors();
        for &index in &active {
            let state = &states[index];
            reads
                .cmd("XRANGE")
                .arg(&jobs[state.job].from)
                .arg(&state.start)
                .arg("+")
                .arg("COUNT")
                .arg(REBUILD_CHUNK as u64);
        }
        let replies: Vec<Value> = reads.query_async(&mut source.connection).await?;

        let mut writes = redis::pipe();
        writes.ignore_errors();
        let mut owners: Vec<usize> = Vec::new();
        for (slot, &index) in active.iter().enumerate() {
            let state = &mut states[index];
            let Some(reply) = replies.get(slot) else {
                state.failed = Some("the source did not answer for this key".to_string());
                continue;
            };
            if let Value::ServerError(error) = reply {
                state.failed = Some(server_error_text(error));
                continue;
            }
            let Value::Array(entries) = reply else {
                state.failed = Some("the source answered with something unreadable".to_string());
                continue;
            };
            let width = entries.len();
            if width == 0 {
                state.done = true;
                continue;
            }
            let mut last: Option<Vec<u8>> = None;
            for entry in entries {
                let Value::Array(parts) = entry else {
                    continue;
                };
                let [id, fields] = parts.as_slice() else {
                    continue;
                };
                let Some(id) = bulk(id) else {
                    continue;
                };
                let Value::Array(fields) = fields else {
                    continue;
                };
                if state.boundary.as_ref() == Some(&id) {
                    continue;
                }
                let mut write = cmd("XADD");
                write.arg(&jobs[state.job].landing).arg(&id);
                let mut written = id.len() as u64;
                for pair in fields.chunks(2) {
                    let [field, value] = pair else {
                        continue;
                    };
                    let (Some(field), Some(value)) = (bulk(field), bulk(value)) else {
                        continue;
                    };
                    write.arg(&field).arg(&value);
                    written += (field.len() + value.len()) as u64;
                }
                writes.add_command(write);
                owners.push(index);
                state.bytes += written;
                state.count += 1;
                last = Some(id);
            }
            // A page that added nothing new is the end of the stream, whether
            // it came back empty or only repeated the boundary.
            match last.filter(|_| width == REBUILD_CHUNK) {
                Some(boundary) => {
                    state.boundary = Some(boundary.clone());
                    state.start = boundary;
                }
                None => state.done = true,
            }
        }
        if !owners.is_empty() {
            let replies: Vec<Value> = writes.query_async(&mut target.connection).await?;
            for (index, reply) in owners.iter().zip(replies) {
                if let Value::ServerError(error) = reply {
                    let state = &mut states[*index];
                    if state.failed.is_none() {
                        state.failed = Some(server_error_text(&error));
                    }
                }
            }
        }
    }
    for state in states {
        match state.failed {
            Some(reason) => results[state.job] = Some(Err(reason)),
            None => {
                results[state.job] = Some(Ok(state.bytes));
                checks.push(Check {
                    job: state.job,
                    kind: Kind::Stream,
                    count: state.count,
                });
            }
        }
    }
    Ok(())
}

/// One `HSCAN`/`SSCAN` reply as its next cursor and flat elements.
fn scan_reply(value: &Value) -> Option<(u64, Vec<Vec<u8>>)> {
    let Value::Array(parts) = value else {
        return None;
    };
    let [cursor, items] = parts.as_slice() else {
        return None;
    };
    let cursor_text = bulk(cursor)?;
    let cursor = std::str::from_utf8(&cursor_text)
        .ok()?
        .parse::<u64>()
        .ok()?;
    let Value::Array(items) = items else {
        return None;
    };
    let flat = items.iter().map(bulk).collect::<Option<Vec<_>>>()?;
    Some((cursor, flat))
}

/// An array reply as raw bytes, when every element has a byte shape.
fn bulk_array(value: &Value) -> Option<Vec<Vec<u8>>> {
    let Value::Array(items) = value else {
        return None;
    };
    items.iter().map(bulk).collect()
}

/// One reply as raw bytes, whichever shape the server chose for it.
fn bulk(value: &Value) -> Option<Vec<u8>> {
    match value {
        Value::BulkString(bytes) => Some(bytes.clone()),
        Value::SimpleString(text) => Some(text.as_bytes().to_vec()),
        Value::Int(number) => Some(number.to_string().into_bytes()),
        _ => None,
    }
}

/// The sentence a server put behind a refusal, preferring its detail over the
/// bare error code.
fn server_error_text(error: &redis::ServerError) -> String {
    error
        .details()
        .map(str::to_string)
        .unwrap_or_else(|| error.to_string())
}

/// Ask one thing of one server, keeping the two kinds of refusal apart: a key
/// the server will not rebuild, and a link that is no longer there.
async fn ask<T: FromRedisValue>(
    session: &mut RedisSession,
    command: &mut Cmd,
) -> Result<T, CopyFailure> {
    command
        .query_async(&mut session.connection)
        .await
        .map_err(classify)
}

fn classify(error: redis::RedisError) -> CopyFailure {
    if error.is_io_error() || error.is_connection_dropped() {
        CopyFailure::Link(CoreError::from(error))
    } else {
        CopyFailure::Key(
            error
                .detail()
                .map(str::to_string)
                .unwrap_or_else(|| error.to_string()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bulk(bytes: &[u8]) -> Value {
        Value::BulkString(bytes.to_vec())
    }

    #[test]
    fn a_scan_reply_splits_its_cursor_from_its_flat_elements() {
        let reply = Value::Array(vec![
            bulk(b"17"),
            Value::Array(vec![bulk(b"field"), bulk(b"value")]),
        ]);
        let (cursor, flat) = scan_reply(&reply).expect("a scan reply parses");
        assert_eq!(cursor, 17);
        assert_eq!(flat, vec![b"field".to_vec(), b"value".to_vec()]);
    }

    #[test]
    fn a_scan_reply_of_the_wrong_shape_is_refused_rather_than_guessed_at() {
        assert!(scan_reply(&Value::Nil).is_none());
        assert!(scan_reply(&Value::Array(vec![bulk(b"0")])).is_none());
        assert!(
            scan_reply(&Value::Array(vec![
                bulk(b"not-a-cursor"),
                Value::Array(vec![]),
            ]))
            .is_none()
        );
        assert!(
            scan_reply(&Value::Array(vec![
                bulk(b"0"),
                Value::Array(vec![Value::Nil]),
            ]))
            .is_none()
        );
    }

    #[test]
    fn an_array_reply_keeps_its_elements_in_order() {
        let reply = Value::Array(vec![bulk(b"first"), bulk(b"second")]);
        assert_eq!(
            bulk_array(&reply),
            Some(vec![b"first".to_vec(), b"second".to_vec()])
        );
        assert_eq!(bulk_array(&Value::Array(vec![])), Some(Vec::new()));
        assert_eq!(bulk_array(&Value::Nil), None);
    }

    #[test]
    fn every_rebuilt_kind_names_the_command_that_counts_it() {
        assert_eq!(length_command(Kind::String), "STRLEN");
        assert_eq!(length_command(Kind::Hash), "HLEN");
        assert_eq!(length_command(Kind::List), "LLEN");
        assert_eq!(length_command(Kind::Set), "SCARD");
        assert_eq!(length_command(Kind::ZSet), "ZCARD");
        assert_eq!(length_command(Kind::Stream), "XLEN");
    }

    #[test]
    fn a_refusal_keeps_the_servers_own_sentence() {
        let reply = redis::parse_redis_value(b"-ERR the source refused the key\r\n")
            .expect("an error reply parses");
        let redis::Value::ServerError(error) = reply else {
            panic!("expected an error reply");
        };
        assert_eq!(server_error_text(&error), "the source refused the key");
    }
}
