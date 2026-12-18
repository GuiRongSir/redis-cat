//! Typed value reads for the key inspector. Every command is windowed:
//! strings are capped, index/collection types use ranges, sets and hashes
//! are materialised and sorted so their windows are page-jumpable.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use rediscat_sdk::{
    GeoRow, HashEntry, KeyMeta, KeyType, StreamEntry, StringEncoding, ValueEnvelope, ValueFilter,
    ValueFilterScope, ValueMatchMode, ValuePage, ValueScoreFilter, ValueScoreRangeKind,
    ValueStreamFilter, ValueStreamRangeKind, ZSetEntry,
};

use crate::{CoreError, RedisSession};

/// Items per window for hash/set/list/zset reads.
const PAGE: u64 = 200;
/// Cap for string payloads crossing IPC; larger values stream by range.
const MAX_STRING_BYTES: u64 = 256 * 1024;

impl RedisSession {
    /// Read one window of a key's value plus its metadata.
    ///
    /// `offset` drives the `LRANGE`/`ZRANGE`/`Set`/`Hash` windows and the
    /// string byte window. `cursor` is retained for IPC compatibility but is
    /// no longer consumed (hashes now page by offset like sets).
    /// An active `filter` is applied to the whole value before the window is
    /// cut; metadata keeps the Redis length while page totals and
    /// `ValueEnvelope::matched` count the filtered rows.
    pub async fn read_value(
        &mut self,
        key: &str,
        _cursor: u64,
        offset: i64,
        filter: Option<&ValueFilter>,
    ) -> Result<ValueEnvelope, CoreError> {
        let active_filter = filter.filter(|candidate| filter_is_active(candidate));
        let mut matched: Option<u64> = None;
        let raw_type = self.type_of(key).await?;
        let mut key_type = KeyType::from_redis_type(&raw_type);
        let ttl_ms = self.pttl(key).await?;
        let encoding = self.object_encoding(key).await?;
        let memory_bytes = self.memory_usage(key).await?;

        if key_type == KeyType::None {
            return Ok(envelope(
                key,
                KeyType::None,
                meta(key, KeyType::None, ttl_ms, memory_bytes, encoding, None),
                ValuePage::Empty,
                false,
                None,
                matched,
            ));
        }

        let (page, length, truncated, total_bytes) = match key_type {
            KeyType::String => {
                let total = self.strlen(key).await?;
                let start = offset.max(0) as u64;
                let bytes = self.string_window(key, start).await?;
                // `TYPE` answers `string` for HyperLogLogs and bitmaps as well, so
                // the head of the value is the only thing that can name them. This
                // only runs on the first window: a later window starts mid-value,
                // where `HYLL` is gone and any eight zero bits look like a bitmap.
                // The list and the tree stay on `TYPE` on purpose — sniffing there
                // would cost one read per string key on every scan.
                if start == 0 {
                    if is_hll(&bytes) {
                        key_type = KeyType::Hll;
                        let count = self.pfcount(key).await?;
                        return Ok(envelope(
                            key,
                            key_type,
                            meta(key, key_type, ttl_ms, memory_bytes, encoding, None),
                            ValuePage::Hll { count },
                            false,
                            None,
                            matched,
                        ));
                    }
                    if looks_like_bitmap(&bytes) {
                        key_type = KeyType::Bitmap;
                        return Ok(envelope(
                            key,
                            key_type,
                            meta(key, key_type, ttl_ms, memory_bytes, encoding, Some(total)),
                            ValuePage::Bitmap {
                                data_b64: BASE64.encode(&bytes),
                                total_bytes: total,
                            },
                            total > bytes.len() as u64,
                            Some(total),
                            matched,
                        ));
                    }
                }
                let (data, encoding) = match String::from_utf8(bytes.clone()) {
                    Ok(text) => (text, StringEncoding::Utf8),
                    Err(_) => (encode_hex(&bytes), StringEncoding::Hex),
                };
                // Advance by raw bytes read, so streaming stays byte-exact even
                // when a window renders as hex.
                let next_offset = start.saturating_add(bytes.len() as u64);
                let more = next_offset < total;
                (
                    ValuePage::String {
                        data,
                        encoding,
                        offset: start,
                        next_offset,
                        total_bytes: total,
                        data_b64: BASE64.encode(&bytes),
                    },
                    Some(total),
                    more,
                    Some(total),
                )
            }
            KeyType::Hash => {
                let raw_total = self.cmd_len("HLEN", key).await?;
                let stop = offset.saturating_add(PAGE as i64) - 1;
                let (page_total, items, more) = match active_filter {
                    Some(filter) => {
                        let all = self.hash_all(key).await?;
                        let filtered = filter_hash_items(all, filter);
                        let total = filtered.len() as u64;
                        let window = window_slice(&filtered, offset);
                        let more = more_after_window(offset, window.len(), total);
                        matched = Some(total);
                        (total, window, more)
                    }
                    None => {
                        let items = self.hash_window(key, offset, stop).await?;
                        let more = (offset + items.len() as i64) < raw_total as i64;
                        (raw_total, items, more)
                    }
                };
                (
                    ValuePage::Hash {
                        start: offset,
                        end: stop,
                        total: page_total,
                        items,
                    },
                    Some(raw_total),
                    more,
                    None,
                )
            }
            KeyType::List => {
                let raw_total = self.cmd_len("LLEN", key).await?;
                let stop = offset.saturating_add(PAGE as i64) - 1;
                let (page_total, items, items_b64, more) = match active_filter {
                    Some(filter) => {
                        let all = self.raw_values("LRANGE", key, 0, -1).await?;
                        let filtered = filter_list_values(all, filter);
                        let total = filtered.len() as u64;
                        let window = window_slice(&filtered, offset);
                        let (items, items_b64) = values_and_b64(&window);
                        let more = more_after_window(offset, window.len(), total);
                        matched = Some(total);
                        (total, items, items_b64, more)
                    }
                    None => {
                        let (items, items_b64) =
                            self.range_values("LRANGE", key, offset, stop).await?;
                        let more = (offset + items.len() as i64) < raw_total as i64;
                        (raw_total, items, items_b64, more)
                    }
                };
                (
                    ValuePage::List {
                        start: offset,
                        end: stop,
                        total: page_total,
                        items,
                        items_b64,
                    },
                    Some(raw_total),
                    more,
                    None,
                )
            }
            KeyType::Set => {
                let raw_total = self.cmd_len("SCARD", key).await?;
                let stop = offset.saturating_add(PAGE as i64) - 1;
                let (page_total, items, items_b64, more) = match active_filter {
                    Some(filter) => {
                        let all = self.set_all(key).await?;
                        let filtered = filter_set_values(all, filter);
                        let total = filtered.len() as u64;
                        let window = window_slice(&filtered, offset);
                        let (items, items_b64) = values_and_b64(&window);
                        let more = more_after_window(offset, window.len(), total);
                        matched = Some(total);
                        (total, items, items_b64, more)
                    }
                    None => {
                        let (items, items_b64) = self.set_window(key, offset, stop).await?;
                        let more = (offset + items.len() as i64) < raw_total as i64;
                        (raw_total, items, items_b64, more)
                    }
                };
                (
                    ValuePage::Set {
                        start: offset,
                        end: stop,
                        total: page_total,
                        items,
                        items_b64,
                    },
                    Some(raw_total),
                    more,
                    None,
                )
            }
            KeyType::ZSet => {
                let raw_total = self.cmd_len("ZCARD", key).await?;
                let stop = offset.saturating_add(PAGE as i64) - 1;
                let (page_total, items, more) = match active_filter {
                    Some(filter) => {
                        let all = self.zset_all(key).await?;
                        let filtered = filter_zset_items(all, filter);
                        let total = filtered.len() as u64;
                        let window = window_slice(&filtered, offset);
                        let more = more_after_window(offset, window.len(), total);
                        matched = Some(total);
                        (total, window, more)
                    }
                    None => {
                        let items = self.zrange_window(key, offset, stop).await?;
                        let more = (offset + items.len() as i64) < raw_total as i64;
                        (raw_total, items, more)
                    }
                };
                (
                    ValuePage::ZSet {
                        start: offset,
                        end: stop,
                        total: page_total,
                        items,
                    },
                    Some(raw_total),
                    more,
                    None,
                )
            }
            KeyType::Stream => {
                let raw_total = self.cmd_len("XLEN", key).await?;
                let (entries, next_id, more) = match active_filter {
                    Some(filter) => {
                        let all = self.stream_all(key).await?;
                        let filtered = filter_stream_entries(all, filter);
                        let total = filtered.len() as u64;
                        let window = window_slice(&filtered, offset);
                        let next_id = window
                            .last()
                            .map(|entry| entry.id.clone())
                            .unwrap_or_default();
                        let more = more_after_window(offset, window.len(), total);
                        matched = Some(total);
                        (window, next_id, more)
                    }
                    None => {
                        let start = offset.max(0) as u64;
                        let (entries, next_id) = self.stream_window(key, start).await?;
                        let more = start.saturating_add(entries.len() as u64) < raw_total;
                        (entries, next_id, more)
                    }
                };
                (
                    ValuePage::Stream { entries, next_id },
                    Some(raw_total),
                    more,
                    None,
                )
            }
            KeyType::Json => {
                // One document, read whole: `JSON.GET` has no byte window, so
                // the cap is applied to the reply instead of to the command.
                // The legacy root path is asked for on purpose; a JSONPath `$`
                // reply would be wrapped in a one-element array.
                let raw = self.json_document(key).await?;
                let total = raw.len() as u64;
                let truncated = total > MAX_STRING_BYTES;
                let data = if truncated {
                    raw[..MAX_STRING_BYTES as usize].to_string()
                } else {
                    raw
                };
                (
                    ValuePage::Json {
                        raw: data,
                        path: "$".into(),
                    },
                    Some(total),
                    truncated,
                    Some(total),
                )
            }
            // Bitmap, HLL and other module types: metadata only until M3.
            _ => (ValuePage::Empty, None, false, None),
        };

        Ok(envelope(
            key,
            key_type,
            meta(key, key_type, ttl_ms, memory_bytes, encoding, length),
            page,
            truncated,
            total_bytes,
            matched,
        ))
    }

    async fn type_of(&mut self, key: &str) -> Result<String, CoreError> {
        Ok(redis::cmd("TYPE")
            .arg(key)
            .query_async(&mut self.connection)
            .await?)
    }

    async fn pttl(&mut self, key: &str) -> Result<i64, CoreError> {
        Ok(redis::cmd("PTTL")
            .arg(key)
            .query_async(&mut self.connection)
            .await?)
    }

    /// A HyperLogLog stores an estimate of its members, never the members
    /// themselves; PFCOUNT is the only command that turns its payload back into
    /// a number a human can read.
    async fn pfcount(&mut self, key: &str) -> Result<u64, CoreError> {
        Ok(redis::cmd("PFCOUNT")
            .arg(key)
            .query_async(&mut self.connection)
            .await?)
    }

    async fn object_encoding(&mut self, key: &str) -> Result<Option<String>, CoreError> {
        let encoding = redis::cmd("OBJECT")
            .arg("ENCODING")
            .arg(key)
            .query_async::<String>(&mut self.connection)
            .await
            .ok();
        Ok(encoding)
    }

    async fn memory_usage(&mut self, key: &str) -> Result<Option<u64>, CoreError> {
        let bytes = redis::cmd("MEMORY")
            .arg("USAGE")
            .arg(key)
            .query_async::<Option<i64>>(&mut self.connection)
            .await?;
        Ok(bytes.filter(|value| *value >= 0).map(|value| value as u64))
    }

    async fn strlen(&mut self, key: &str) -> Result<u64, CoreError> {
        Ok(redis::cmd("STRLEN")
            .arg(key)
            .query_async(&mut self.connection)
            .await?)
    }

    /// Read one `MAX_STRING_BYTES` window starting at a byte offset. Small
    /// values (offset 0, total under the cap) come back in a single `GET`.
    async fn string_window(&mut self, key: &str, start: u64) -> Result<Vec<u8>, CoreError> {
        let stop = start.saturating_add(MAX_STRING_BYTES) as i64 - 1;
        let bytes = redis::cmd("GETRANGE")
            .arg(key)
            .arg(start as i64)
            .arg(stop)
            .query_async(&mut self.connection)
            .await?;
        Ok(bytes)
    }

    async fn cmd_len(&mut self, command: &str, key: &str) -> Result<u64, CoreError> {
        Ok(redis::cmd(command)
            .arg(key)
            .query_async(&mut self.connection)
            .await?)
    }

    /// `JSON.GET key $`, which answers `None` when the key holds no document.
    async fn json_document(&mut self, key: &str) -> Result<String, CoreError> {
        let raw: Option<String> = redis::cmd("JSON.GET")
            .arg(key)
            .arg("$")
            .query_async(&mut self.connection)
            .await?;
        Ok(raw.unwrap_or_default())
    }

    /// Hashes are unordered on the wire, so materialise every field/value pair
    /// via `HGETALL` and sort by field name. That yields stable, offset-
    /// addressable windows like sets, at the cost of one full read per page.
    async fn hash_all(&mut self, key: &str) -> Result<Vec<HashEntry>, CoreError> {
        // HGETALL replies are flat: [field, value, field, value, ...]. Read them
        // as bytes so a binary value keeps its raw form in `value_b64`, even when
        // the decoded `value` text falls back to hex.
        let flat: Vec<Vec<u8>> = redis::cmd("HGETALL")
            .arg(key)
            .query_async(&mut self.connection)
            .await?;
        let mut items: Vec<HashEntry> = flat
            .chunks(2)
            .filter(|pair| pair.len() == 2)
            .map(|pair| HashEntry {
                field: to_text(&pair[0]),
                value: to_text(&pair[1]),
                value_b64: Some(BASE64.encode(&pair[1])),
            })
            .collect();
        items.sort_by(|a, b| a.field.cmp(&b.field));
        Ok(items)
    }

    async fn hash_window(
        &mut self,
        key: &str,
        start: i64,
        stop: i64,
    ) -> Result<Vec<HashEntry>, CoreError> {
        let items = self.hash_all(key).await?;
        let lo = positive_index(start);
        if lo >= items.len() {
            return Ok(Vec::new());
        }
        let hi = positive_index(stop).min(items.len() - 1);
        Ok(items[lo..=hi].to_vec())
    }

    /// Sets are unordered and `SSCAN` cannot offset, so materialise every member
    /// and sort lexicographically for stable, page-jumpable windows. Members are
    /// read as bytes so the decoder pipeline still sees the raw payload behind a
    /// hex-encoded `items` text.
    async fn set_all(&mut self, key: &str) -> Result<Vec<Vec<u8>>, CoreError> {
        let mut all: Vec<Vec<u8>> = redis::cmd("SMEMBERS")
            .arg(key)
            .query_async(&mut self.connection)
            .await?;
        all.sort();
        Ok(all)
    }

    async fn set_window(
        &mut self,
        key: &str,
        start: i64,
        stop: i64,
    ) -> Result<(Vec<String>, Vec<String>), CoreError> {
        let all = self.set_all(key).await?;
        let lo = positive_index(start);
        if lo >= all.len() {
            return Ok((Vec::new(), Vec::new()));
        }
        let hi = positive_index(stop).min(all.len() - 1);
        let window = &all[lo..=hi];
        Ok(values_and_b64(window))
    }

    async fn raw_values(
        &mut self,
        command: &str,
        key: &str,
        start: i64,
        stop: i64,
    ) -> Result<Vec<Vec<u8>>, CoreError> {
        Ok(redis::cmd(command)
            .arg(key)
            .arg(start)
            .arg(stop)
            .query_async(&mut self.connection)
            .await?)
    }

    async fn range_values(
        &mut self,
        command: &str,
        key: &str,
        start: i64,
        stop: i64,
    ) -> Result<(Vec<String>, Vec<String>), CoreError> {
        let raw = self.raw_values(command, key, start, stop).await?;
        Ok(values_and_b64(&raw))
    }

    async fn zset_all(&mut self, key: &str) -> Result<Vec<ZSetEntry>, CoreError> {
        // WITHSCORES replies are flat: [member, score, member, score, ...]. The
        // member is a value and gets the raw-bytes treatment; the score is
        // always numeric text and is never decoded.
        let flat: Vec<Vec<u8>> = redis::cmd("ZRANGE")
            .arg(key)
            .arg(0)
            .arg(-1)
            .arg("WITHSCORES")
            .query_async(&mut self.connection)
            .await?;
        Ok(zset_entries(flat))
    }

    async fn zrange_window(
        &mut self,
        key: &str,
        start: i64,
        stop: i64,
    ) -> Result<Vec<ZSetEntry>, CoreError> {
        let flat: Vec<Vec<u8>> = redis::cmd("ZRANGE")
            .arg(key)
            .arg(start)
            .arg(stop)
            .arg("WITHSCORES")
            .query_async(&mut self.connection)
            .await?;
        Ok(zset_entries(flat))
    }

    /// Positions for the given members plus, when the caller names a reference
    /// member, the distance from it to each one (`GEODIST`).
    ///
    /// The positions come back in one `GEOPOS key m1 m2 …` command: asking per
    /// member would wrap every answer in another array and cost a round trip
    /// each. Distances still need one `GEODIST` per member, because the command
    /// only measures a pair, so they are pipelined.
    ///
    /// A member the index does not hold answers nil and gets a row with no
    /// coordinates, which the grid renders as a dash rather than a guess.
    pub async fn geo_rows(
        &mut self,
        key: &str,
        members: &[String],
        reference: Option<&str>,
    ) -> Result<Vec<GeoRow>, CoreError> {
        if members.is_empty() {
            return Ok(Vec::new());
        }
        let points: Vec<Option<Vec<f64>>> = redis::cmd("GEOPOS")
            .arg(key)
            .arg(members)
            .query_async(&mut self.connection)
            .await?;

        let distances: Vec<Option<f64>> = match reference {
            Some(from) => {
                let mut pipes = redis::pipe();
                for member in members {
                    pipes.cmd("GEODIST").arg(key).arg(from).arg(member);
                }
                // `GEODIST` replies with the number as a bulk string, or nil.
                let raw: Vec<Option<String>> = pipes.query_async(&mut self.connection).await?;
                raw.into_iter()
                    .map(|text| text.and_then(|value| value.parse().ok()))
                    .collect()
            }
            None => vec![None; members.len()],
        };

        Ok(members
            .iter()
            .zip(points)
            .zip(distances)
            .map(|((member, point), distance_m)| GeoRow {
                member: member.clone(),
                longitude: point.as_ref().and_then(|pair| pair.first().copied()),
                latitude: point.as_ref().and_then(|pair| pair.get(1).copied()),
                distance_m,
            })
            .collect())
    }

    /// All stream entries, oldest first. Used when a filter has to see the
    /// whole key before the window is cut.
    async fn stream_all(&mut self, key: &str) -> Result<Vec<StreamEntry>, CoreError> {
        let raw: Vec<(Vec<u8>, Vec<Vec<u8>>)> = redis::cmd("XRANGE")
            .arg(key)
            .arg("-")
            .arg("+")
            .query_async(&mut self.connection)
            .await?;
        Ok(stream_entries(raw))
    }

    async fn stream_window(
        &mut self,
        key: &str,
        start: u64,
    ) -> Result<(Vec<StreamEntry>, String), CoreError> {
        // XRANGE replies are [[id, [field, value, ...]], ...]. Field values are
        // payloads and read as bytes so they keep a raw form for the decoders.
        // A stream has no row numbers, so paging asks for everything up to the
        // wanted window and drops what came before it.
        let take = start.saturating_add(PAGE).min(i64::MAX as u64);
        let raw: Vec<(Vec<u8>, Vec<Vec<u8>>)> = redis::cmd("XRANGE")
            .arg(key)
            .arg("-")
            .arg("+")
            .arg("COUNT")
            .arg(take)
            .query_async(&mut self.connection)
            .await?;
        let entries: Vec<StreamEntry> = stream_entries(raw)
            .into_iter()
            .skip(usize::try_from(start).unwrap_or(usize::MAX))
            .collect();
        let next_id = entries
            .last()
            .map(|entry| entry.id.clone())
            .unwrap_or_default();
        Ok((entries, next_id))
    }
}

/// Clamp a page boundary to a non-negative `usize`, as the existing windows do.
fn positive_index(value: i64) -> usize {
    usize::try_from(value.max(0)).unwrap_or(usize::MAX)
}

fn more_after_window(offset: i64, window_len: usize, total: u64) -> bool {
    let start = u64::try_from(positive_index(offset)).unwrap_or(u64::MAX);
    start.saturating_add(window_len as u64) < total
}

fn window_slice<T: Clone>(items: &[T], offset: i64) -> Vec<T> {
    let start = positive_index(offset);
    if start >= items.len() {
        return Vec::new();
    }
    let end = start.saturating_add(PAGE as usize - 1).min(items.len() - 1);
    items[start..=end].to_vec()
}

fn values_and_b64(values: &[Vec<u8>]) -> (Vec<String>, Vec<String>) {
    (
        values.iter().map(|value| to_text(value)).collect(),
        values.iter().map(|value| BASE64.encode(value)).collect(),
    )
}

fn zset_entries(flat: Vec<Vec<u8>>) -> Vec<ZSetEntry> {
    flat.chunks(2)
        .filter(|pair| pair.len() == 2)
        .map(|pair| ZSetEntry {
            member: to_text(&pair[0]),
            score: String::from_utf8_lossy(&pair[1]).parse().unwrap_or(0.0),
            member_b64: Some(BASE64.encode(&pair[0])),
        })
        .collect()
}

fn stream_entries(raw: Vec<(Vec<u8>, Vec<Vec<u8>>)>) -> Vec<StreamEntry> {
    raw.into_iter()
        .map(|(id, flat)| StreamEntry {
            id: to_text(&id),
            fields: flat
                .chunks(2)
                .filter(|pair| pair.len() == 2)
                .map(|pair| HashEntry {
                    field: to_text(&pair[0]),
                    value: to_text(&pair[1]),
                    value_b64: Some(BASE64.encode(&pair[1])),
                })
                .collect(),
        })
        .collect()
}

/// A filter with only default conditions leaves the window untouched.
fn filter_is_active(filter: &ValueFilter) -> bool {
    !filter.text.is_empty()
        || filter.index_from.is_some_and(|value| value != 0)
        || filter.index_to.is_some_and(|value| value != -1)
        || filter.score.kind != ValueScoreRangeKind::All
        || filter.stream.kind != ValueStreamRangeKind::All
}

fn filter_hash_items(mut items: Vec<HashEntry>, filter: &ValueFilter) -> Vec<HashEntry> {
    if filter.text.is_empty() {
        return items;
    }
    items.retain(|entry| match filter.scope {
        ValueFilterScope::Field => text_matches(&entry.field, filter),
        ValueFilterScope::Value => text_matches(&entry.value, filter),
        ValueFilterScope::Any => {
            text_matches(&entry.field, filter) || text_matches(&entry.value, filter)
        }
    });
    items
}

/// List positions are filtered before the text, so a negative index addresses
/// the original Redis list rather than the filtered rows.
fn filter_list_values(values: Vec<Vec<u8>>, filter: &ValueFilter) -> Vec<Vec<u8>> {
    let length = values.len();
    values
        .into_iter()
        .enumerate()
        .filter(|(position, value)| {
            index_in_range(*position, length, filter) && text_matches(&to_text(value), filter)
        })
        .map(|(_, value)| value)
        .collect()
}

fn filter_set_values(values: Vec<Vec<u8>>, filter: &ValueFilter) -> Vec<Vec<u8>> {
    values
        .into_iter()
        .filter(|value| text_matches(&to_text(value), filter))
        .collect()
}

fn filter_zset_items(mut items: Vec<ZSetEntry>, filter: &ValueFilter) -> Vec<ZSetEntry> {
    items.retain(|entry| {
        text_matches(&entry.member, filter) && score_in_range(entry.score, &filter.score)
    });
    items
}

fn filter_stream_entries(entries: Vec<StreamEntry>, filter: &ValueFilter) -> Vec<StreamEntry> {
    let bounds = match filter.stream.kind {
        ValueStreamRangeKind::Id => {
            let from = stream_id_bound(filter.stream.from_id.as_deref());
            let to = stream_id_bound(filter.stream.to_id.as_deref());
            if matches!(from, StreamBound::Invalid) || matches!(to, StreamBound::Invalid) {
                return Vec::new();
            }
            (from, to)
        }
        _ => (StreamBound::Missing, StreamBound::Missing),
    };
    entries
        .into_iter()
        .filter(|entry| {
            stream_text_matches(entry, filter)
                && stream_range_matches(&entry.id, &filter.stream, bounds)
        })
        .collect()
}

fn stream_text_matches(entry: &StreamEntry, filter: &ValueFilter) -> bool {
    if filter.text.is_empty() {
        return true;
    }
    entry.fields.iter().any(|field| match filter.scope {
        ValueFilterScope::Field => text_matches(&field.field, filter),
        ValueFilterScope::Value => text_matches(&field.value, filter),
        ValueFilterScope::Any => {
            text_matches(&field.field, filter) || text_matches(&field.value, filter)
        }
    })
}

fn index_in_range(position: usize, length: usize, filter: &ValueFilter) -> bool {
    let from = filter.index_from.and_then(|value| {
        if value == 0 {
            None
        } else {
            normalized_redis_index(value, length)
        }
    });
    let to = filter.index_to.and_then(|value| {
        if value == -1 {
            None
        } else {
            normalized_redis_index(value, length)
        }
    });
    match (from, to) {
        (Some(from), Some(to)) => from <= position && position <= to,
        (Some(from), None) => from <= position,
        (None, Some(to)) => position <= to,
        (None, None) => true,
    }
}

/// Redis list indexes count from the tail when negative, and clamp at both ends.
fn normalized_redis_index(index: i64, length: usize) -> Option<usize> {
    if length == 0 {
        return None;
    }
    let length = i64::try_from(length).unwrap_or(i64::MAX);
    let normalized = if index < 0 {
        length.saturating_add(index)
    } else {
        index
    };
    usize::try_from(normalized.clamp(0, length - 1)).ok()
}

fn text_matches(haystack: &str, filter: &ValueFilter) -> bool {
    if filter.text.is_empty() {
        return true;
    }
    match filter.mode {
        ValueMatchMode::Contains => haystack.contains(&filter.text),
        ValueMatchMode::Equals => haystack == filter.text.as_str(),
        ValueMatchMode::StartsWith => haystack.starts_with(&filter.text),
        ValueMatchMode::EndsWith => haystack.ends_with(&filter.text),
        ValueMatchMode::Glob => glob_matches(&filter.text, haystack),
    }
}

fn score_in_range(score: f64, filter: &ValueScoreFilter) -> bool {
    match filter.kind {
        ValueScoreRangeKind::All => true,
        ValueScoreRangeKind::Between => {
            filter.from.is_none_or(|from| score >= from) && filter.to.is_none_or(|to| score <= to)
        }
        ValueScoreRangeKind::GreaterThan => filter.from.is_none_or(|from| score > from),
        ValueScoreRangeKind::LessThan => filter.to.is_none_or(|to| score < to),
    }
}

type StreamId = (u64, u64);

fn parse_stream_id(id: &str) -> Option<StreamId> {
    let (ms, sequence) = id.split_once('-')?;
    Some((ms.parse().ok()?, sequence.parse().ok()?))
}

#[derive(Debug, Clone, Copy)]
enum StreamBound {
    Missing,
    Valid(StreamId),
    Invalid,
}

fn stream_id_bound(raw: Option<&str>) -> StreamBound {
    match raw {
        None => StreamBound::Missing,
        Some(id) => parse_stream_id(id).map_or(StreamBound::Invalid, StreamBound::Valid),
    }
}

fn stream_range_matches(
    id: &str,
    filter: &ValueStreamFilter,
    bounds: (StreamBound, StreamBound),
) -> bool {
    match filter.kind {
        ValueStreamRangeKind::All => true,
        ValueStreamRangeKind::Time => {
            let Some((ms, _)) = parse_stream_id(id) else {
                return false;
            };
            let ms = i128::from(ms);
            filter.from_time.is_none_or(|from| ms >= i128::from(from))
                && filter.to_time.is_none_or(|to| ms <= i128::from(to))
        }
        ValueStreamRangeKind::Id => {
            let Some(current) = parse_stream_id(id) else {
                return false;
            };
            let lower = match bounds.0 {
                StreamBound::Missing => true,
                StreamBound::Valid(from) => current >= from,
                StreamBound::Invalid => false,
            };
            let upper = match bounds.1 {
                StreamBound::Missing => true,
                StreamBound::Valid(to) => current <= to,
                StreamBound::Invalid => false,
            };
            lower && upper
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct ClassChar {
    value: char,
    escaped: bool,
}

#[derive(Debug, Clone)]
enum GlobToken {
    Star,
    Any,
    Literal(char),
    Class {
        negated: bool,
        chars: Vec<char>,
        ranges: Vec<(char, char)>,
    },
}

/// Parse a Redis-style glob into tokens. An unmatched `[` stays a literal, and
/// a trailing `\` escapes nothing.
fn parse_glob(pattern: &str) -> Vec<GlobToken> {
    let pattern: Vec<char> = pattern.chars().collect();
    let mut tokens = Vec::new();
    let mut cursor = 0;
    while cursor < pattern.len() {
        match pattern[cursor] {
            '*' => {
                tokens.push(GlobToken::Star);
                cursor += 1;
            }
            '?' => {
                tokens.push(GlobToken::Any);
                cursor += 1;
            }
            '\\' => {
                if cursor + 1 < pattern.len() {
                    tokens.push(GlobToken::Literal(pattern[cursor + 1]));
                    cursor += 2;
                } else {
                    tokens.push(GlobToken::Literal('\\'));
                    cursor += 1;
                }
            }
            '[' => {
                let mut body_start = cursor + 1;
                let mut negated = false;
                if body_start < pattern.len()
                    && (pattern[body_start] == '^' || pattern[body_start] == '!')
                {
                    negated = true;
                    body_start += 1;
                }
                let mut body = Vec::new();
                if body_start < pattern.len() && pattern[body_start] == ']' {
                    body.push(ClassChar {
                        value: ']',
                        escaped: false,
                    });
                    body_start += 1;
                }
                let mut scan = body_start;
                let mut closed = false;
                while scan < pattern.len() {
                    if pattern[scan] == ']' {
                        closed = true;
                        scan += 1;
                        break;
                    }
                    if pattern[scan] == '\\' && scan + 1 < pattern.len() {
                        body.push(ClassChar {
                            value: pattern[scan + 1],
                            escaped: true,
                        });
                        scan += 2;
                    } else {
                        body.push(ClassChar {
                            value: pattern[scan],
                            escaped: false,
                        });
                        scan += 1;
                    }
                }
                if !closed {
                    tokens.push(GlobToken::Literal('['));
                    cursor += 1;
                    continue;
                }
                let (chars, ranges) = class_spec(body);
                tokens.push(GlobToken::Class {
                    negated,
                    chars,
                    ranges,
                });
                cursor = scan;
            }
            literal => {
                tokens.push(GlobToken::Literal(literal));
                cursor += 1;
            }
        }
    }
    tokens
}

fn class_spec(items: Vec<ClassChar>) -> (Vec<char>, Vec<(char, char)>) {
    let mut chars = Vec::new();
    let mut ranges = Vec::new();
    let mut cursor = 0;
    while cursor < items.len() {
        if cursor + 2 < items.len()
            && !items[cursor].escaped
            && items[cursor + 1].value == '-'
            && !items[cursor + 1].escaped
            && !items[cursor + 2].escaped
        {
            ranges.push((items[cursor].value, items[cursor + 2].value));
            cursor += 3;
        } else {
            chars.push(items[cursor].value);
            cursor += 1;
        }
    }
    (chars, ranges)
}

/// Backtracking whole-string glob match, memoised so a run of `*` stays cheap.
fn glob_matches(pattern: &str, text: &str) -> bool {
    let tokens = parse_glob(pattern);
    let text: Vec<char> = text.chars().collect();
    let mut memo = vec![vec![None; text.len() + 1]; tokens.len() + 1];
    glob_from(&tokens, &text, 0, 0, &mut memo)
}

fn glob_from(
    tokens: &[GlobToken],
    text: &[char],
    text_index: usize,
    token_index: usize,
    memo: &mut [Vec<Option<bool>>],
) -> bool {
    if let Some(result) = memo[token_index][text_index] {
        return result;
    }
    let result = if token_index == tokens.len() {
        text_index == text.len()
    } else {
        match &tokens[token_index] {
            GlobToken::Star => {
                glob_from(tokens, text, text_index, token_index + 1, memo)
                    || (text_index < text.len()
                        && glob_from(tokens, text, text_index + 1, token_index, memo))
            }
            GlobToken::Any => {
                text_index < text.len()
                    && glob_from(tokens, text, text_index + 1, token_index + 1, memo)
            }
            GlobToken::Literal(literal) => {
                text_index < text.len()
                    && text[text_index] == *literal
                    && glob_from(tokens, text, text_index + 1, token_index + 1, memo)
            }
            GlobToken::Class {
                negated,
                chars,
                ranges,
            } => {
                let hit = text_index < text.len() && {
                    let current = text[text_index];
                    let inside = chars.contains(&current)
                        || ranges
                            .iter()
                            .any(|(low, high)| *low <= current && current <= *high);
                    inside != *negated
                };
                hit && glob_from(tokens, text, text_index + 1, token_index + 1, memo)
            }
        }
    };
    memo[token_index][text_index] = Some(result);
    result
}

fn meta(
    key: &str,
    key_type: KeyType,
    ttl_ms: i64,
    memory_bytes: Option<u64>,
    encoding: Option<String>,
    length: Option<u64>,
) -> KeyMeta {
    KeyMeta {
        key: key.to_string(),
        key_type,
        ttl_ms,
        memory_bytes,
        encoding,
        length,
    }
}

fn envelope(
    key: &str,
    key_type: KeyType,
    meta: KeyMeta,
    page: ValuePage,
    truncated: bool,
    total_bytes: Option<u64>,
    matched: Option<u64>,
) -> ValueEnvelope {
    ValueEnvelope {
        key: key.to_string(),
        key_type,
        meta,
        page,
        truncated,
        total_bytes,
        matched,
    }
}

/// Show a byte payload as readable text: valid UTF-8 passes through, anything
/// else falls back to hex. The raw bytes stay available alongside it in the
/// `*_b64` fields, so a decoder can still recover a binary payload the text
/// could not render.
fn to_text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap_or_else(|_| encode_hex(bytes))
}

fn encode_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

/// A HyperLogLog is a string whose payload opens with the magic bytes `HYLL`
/// followed by an encoding byte — `0` for dense, `1` for sparse. PFCOUNT is the
/// only way to turn one back into a count, so the payload alone is unreadable
/// to a human. The encoding byte is checked too, otherwise an ordinary word
/// that happens to start with those four letters would match.
fn is_hll(bytes: &[u8]) -> bool {
    bytes.len() >= 5 && bytes.starts_with(b"HYLL") && bytes[4] <= 1
}

/// A bitmap is a string of packed bits, so every byte is `0x00` or `0x01`.
///
/// This is a heuristic, and it is the only one Redis allows: `TYPE` says
/// `string` for bitmaps, and a one-byte `\x01` is as valid a bitmap as a
/// megabyte of them. The cost is that a short payload which happens to be
/// nothing but zero and one bytes — a control byte, a length prefix — reads as
/// a bitmap. The inspector offers the grid either way, so the mistake shows a
/// table of bits rather than hiding data.
fn looks_like_bitmap(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.iter().all(|byte| *byte <= 1)
}

#[cfg(test)]
mod tests {
    use super::{
        encode_hex, filter_hash_items, filter_list_values, filter_stream_entries,
        filter_zset_items, glob_matches, index_in_range, is_hll, looks_like_bitmap, score_in_range,
        stream_range_matches, text_matches,
    };
    use rediscat_sdk::{
        HashEntry, StreamEntry, ValueFilter, ValueFilterScope, ValueMatchMode, ValueScoreFilter,
        ValueScoreRangeKind, ValueStreamFilter, ValueStreamRangeKind, ZSetEntry,
    };

    #[test]
    fn hex_encodes_lower_case() {
        assert_eq!(encode_hex(&[0x00, 0xff, 0x1a]), "00ff1a");
    }

    #[test]
    fn hll_is_told_apart_by_its_magic_bytes() {
        assert!(is_hll(b"HYLL\x00\x00\x00\x00"));
        assert!(is_hll(b"HYLL\x01"));
        // A plain word that merely starts with H is not a HyperLogLog.
        assert!(!is_hll(b"HYLLO"));
        assert!(!is_hll(b"hello"));
        // The magic on its own is not a header: the encoding byte is missing.
        assert!(!is_hll(b"HYLL"));
        assert!(!is_hll(b""));
    }

    #[test]
    fn bitmap_is_any_non_empty_string_of_bits() {
        assert!(looks_like_bitmap(&[1]));
        assert!(looks_like_bitmap(&[0, 0, 1, 0]));
        assert!(!looks_like_bitmap(&[0, 2, 0]));
        assert!(!looks_like_bitmap(b"0"));
        assert!(!looks_like_bitmap(b"toms"));
        // Empty is an empty string, not an empty bitmap.
        assert!(!looks_like_bitmap(&[]));
    }

    #[test]
    fn bitmap_never_swallows_a_hyperloglog() {
        // HYLL carries ASCII, so the two sniffers cannot both fire on one value.
        assert!(!looks_like_bitmap(b"HYLL\x00\x00"));
    }

    fn text_filter(mode: ValueMatchMode, text: &str) -> ValueFilter {
        ValueFilter {
            text: text.to_string(),
            mode,
            ..ValueFilter::default()
        }
    }

    fn bytes(items: &[&str]) -> Vec<Vec<u8>> {
        items.iter().map(|item| item.as_bytes().to_vec()).collect()
    }

    fn texts(values: &[Vec<u8>]) -> Vec<String> {
        values
            .iter()
            .map(|value| String::from_utf8_lossy(value).into_owned())
            .collect()
    }

    fn stream_entry(id: &str, field: &str, value: &str) -> StreamEntry {
        StreamEntry {
            id: id.to_string(),
            fields: vec![HashEntry {
                field: field.to_string(),
                value: value.to_string(),
                value_b64: None,
            }],
        }
    }

    fn entry_ids(entries: &[StreamEntry]) -> Vec<String> {
        entries.iter().map(|entry| entry.id.clone()).collect()
    }

    #[test]
    fn glob_supports_wildcards_classes_negation_and_escapes() {
        assert!(glob_matches("user*", "user:42"));
        assert!(!glob_matches("user*", "other:user"));
        assert!(glob_matches("u?er", "user"));
        assert!(!glob_matches("u?er", "uxxer"));
        assert!(glob_matches("v[abc]", "vb"));
        assert!(!glob_matches("v[abc]", "vd"));
        assert!(glob_matches("v[a-c]", "vb"));
        assert!(!glob_matches("v[a-c]", "vd"));
        assert!(glob_matches("v[^ab]", "vc"));
        assert!(!glob_matches("v[^ab]", "va"));
        assert!(glob_matches("v[!ab]", "vc"));
        // A backslash makes the next character literal, inside or outside [].
        assert!(glob_matches("user\\*", "user*"));
        assert!(!glob_matches("user\\*", "userX"));
        assert!(glob_matches("a[\\*]b", "a*b"));
        assert!(glob_matches("a\\]b", "a]b"));
    }

    #[test]
    fn exact_text_modes_are_case_sensitive() {
        let equals = text_filter(ValueMatchMode::Equals, "User");
        assert!(text_matches("User", &equals));
        assert!(!text_matches("user", &equals));

        let starts = text_filter(ValueMatchMode::StartsWith, "Hello");
        assert!(text_matches("Hello world", &starts));
        assert!(!text_matches("hello world", &starts));

        let ends = text_filter(ValueMatchMode::EndsWith, "World");
        assert!(text_matches("hello World", &ends));
        assert!(!text_matches("hello world", &ends));
    }

    #[test]
    fn list_indexes_clamp_negatives_and_reject_reversed_ranges() {
        let all = bytes(&["zero", "one", "two", "three", "four"]);
        let from_tail = ValueFilter {
            index_from: Some(-2),
            ..ValueFilter::default()
        };
        assert_eq!(
            texts(&filter_list_values(all.clone(), &from_tail)),
            ["three", "four"]
        );

        let clamped = ValueFilter {
            index_from: Some(-100),
            index_to: Some(100),
            ..ValueFilter::default()
        };
        assert_eq!(filter_list_values(all.clone(), &clamped).len(), 5);

        let reversed = ValueFilter {
            index_from: Some(3),
            index_to: Some(-3),
            ..ValueFilter::default()
        };
        assert!(!index_in_range(3, 5, &reversed));
        assert!(filter_list_values(all, &reversed).is_empty());

        // The index window is applied before the text match.
        let after_index = ValueFilter {
            text: "hit".to_string(),
            index_from: Some(1),
            ..ValueFilter::default()
        };
        assert_eq!(
            texts(&filter_list_values(
                bytes(&["hit", "miss", "hit"]),
                &after_index
            )),
            ["hit"]
        );
    }

    #[test]
    fn zset_score_bounds_are_closed_or_open_by_kind() {
        let items = vec![
            ZSetEntry {
                member: "a".into(),
                score: 1.0,
                member_b64: None,
            },
            ZSetEntry {
                member: "b".into(),
                score: 2.0,
                member_b64: None,
            },
            ZSetEntry {
                member: "c".into(),
                score: 3.0,
                member_b64: None,
            },
        ];
        let between = ValueScoreFilter {
            kind: ValueScoreRangeKind::Between,
            from: Some(1.0),
            to: Some(3.0),
        };
        assert_eq!(
            filter_zset_items(
                items.clone(),
                &ValueFilter {
                    score: between,
                    ..ValueFilter::default()
                }
            )
            .len(),
            3
        );

        let greater = ValueScoreFilter {
            kind: ValueScoreRangeKind::GreaterThan,
            from: Some(1.0),
            to: None,
        };
        assert_eq!(
            filter_zset_items(
                items.clone(),
                &ValueFilter {
                    score: greater,
                    ..ValueFilter::default()
                }
            )
            .len(),
            2
        );
        assert!(!score_in_range(
            1.0,
            &ValueScoreFilter {
                kind: ValueScoreRangeKind::GreaterThan,
                from: Some(1.0),
                to: None,
            }
        ));

        let less = ValueScoreFilter {
            kind: ValueScoreRangeKind::LessThan,
            from: None,
            to: Some(3.0),
        };
        assert_eq!(
            filter_zset_items(
                items,
                &ValueFilter {
                    score: less,
                    ..ValueFilter::default()
                }
            )
            .len(),
            2
        );
    }

    #[test]
    fn stream_ranges_compare_milliseconds_and_full_ids() {
        let entries = vec![
            stream_entry("9-999", "f", "old"),
            stream_entry("10-1", "f", "alpha"),
            stream_entry("10-2", "f", "beta"),
            stream_entry("10-10", "f", "ten"),
            stream_entry("11-1", "f", "next"),
        ];
        let time = ValueStreamFilter {
            kind: ValueStreamRangeKind::Time,
            from_time: Some(10),
            to_time: Some(10),
            ..ValueStreamFilter::default()
        };
        assert_eq!(
            entry_ids(&filter_stream_entries(
                entries.clone(),
                &ValueFilter {
                    stream: time,
                    ..ValueFilter::default()
                }
            )),
            ["10-1", "10-2", "10-10"]
        );

        // Sequence numbers compare numerically, so 10-10 sorts after 10-2.
        let id_range = ValueStreamFilter {
            kind: ValueStreamRangeKind::Id,
            from_id: Some("10-2".into()),
            to_id: Some("10-10".into()),
            ..ValueStreamFilter::default()
        };
        assert_eq!(
            entry_ids(&filter_stream_entries(
                entries.clone(),
                &ValueFilter {
                    stream: id_range,
                    ..ValueFilter::default()
                }
            )),
            ["10-2", "10-10"]
        );

        let invalid = ValueStreamFilter {
            kind: ValueStreamRangeKind::Id,
            from_id: Some("not-an-id".into()),
            ..ValueStreamFilter::default()
        };
        assert!(
            filter_stream_entries(
                entries.clone(),
                &ValueFilter {
                    stream: invalid,
                    ..ValueFilter::default()
                }
            )
            .is_empty()
        );

        let malformed_entry = stream_range_matches(
            "bad",
            &ValueStreamFilter {
                kind: ValueStreamRangeKind::Time,
                ..ValueStreamFilter::default()
            },
            (super::StreamBound::Missing, super::StreamBound::Missing),
        );
        assert!(!malformed_entry);
    }

    #[test]
    fn hash_and_stream_text_scopes_pick_the_named_side() {
        let hash = vec![
            HashEntry {
                field: "name".into(),
                value: "Ada".into(),
                value_b64: None,
            },
            HashEntry {
                field: "agent".into(),
                value: "Boba".into(),
                value_b64: None,
            },
        ];
        let field_only = ValueFilter {
            text: "name".into(),
            scope: ValueFilterScope::Field,
            ..ValueFilter::default()
        };
        assert_eq!(filter_hash_items(hash.clone(), &field_only).len(), 1);
        let value_only = ValueFilter {
            text: "name".into(),
            scope: ValueFilterScope::Value,
            ..ValueFilter::default()
        };
        assert!(filter_hash_items(hash, &value_only).is_empty());

        let entries = vec![stream_entry("1-1", "name", "Ada")];
        let field_only = ValueFilter {
            text: "name".into(),
            scope: ValueFilterScope::Field,
            ..ValueFilter::default()
        };
        assert_eq!(filter_stream_entries(entries.clone(), &field_only).len(), 1);
        let value_only = ValueFilter {
            text: "Ada".into(),
            scope: ValueFilterScope::Value,
            ..ValueFilter::default()
        };
        assert_eq!(filter_stream_entries(entries, &value_only).len(), 1);
    }
}
