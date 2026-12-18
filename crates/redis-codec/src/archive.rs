//! The three file shapes Redis Cat writes keys out to and reads them back from.
//!
//! A `DUMP` payload is opaque bytes, so an archive that stays byte-exact has to
//! carry those bytes through a text format: every shape here base64-encodes the
//! payload, which keeps the whole file valid UTF-8 — reviewable in an editor,
//! diffable, safe to commit — while `RESTORE` still receives the original bytes.
//! The writer is incremental so a background export can stream a chunk of keys at
//! a time instead of holding a whole database in memory, and the reader works out
//! which shape it was handed rather than being told.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::{Deserialize, Serialize};

use crate::CodecError;

/// Written into the first field of every JSON archive, and what the reader looks
/// for before it believes a `{…}` document is one of ours.
pub const FORMAT_TAG: &str = "rediscat.export/v1";

/// The columns a CSV archive is built from, in order.
const CSV_COLUMNS: [&str; 4] = ["key", "type", "ttlMs", "payload"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveFormat {
    Json,
    Ndjson,
    Csv,
}

impl ArchiveFormat {
    /// Format names the way the interface and the IPC layer spell them.
    pub fn from_wire(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().as_str() {
            "json" => Some(Self::Json),
            "ndjson" => Some(Self::Ndjson),
            "csv" => Some(Self::Csv),
            _ => None,
        }
    }

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Ndjson => "ndjson",
            Self::Csv => "csv",
        }
    }

    /// Suggested file suffix. NDJSON shares `.jsonl` with the rest of the world.
    pub fn extension(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Ndjson => "jsonl",
            Self::Csv => "csv",
        }
    }
}

/// One key as it left the server, ready to be written or just read back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyRecord {
    pub key: String,
    /// Type name as the server reported it, carried for the reader's benefit —
    /// `RESTORE` works the encoding out from the payload itself.
    pub key_type: String,
    /// Milliseconds left before expiry, `0` for a key that never expires.
    pub ttl_ms: i64,
    pub payload: Vec<u8>,
}

/// Where an archive came from. Only the JSON shape carries it; NDJSON and CSV are
/// line formats with no room for a header without charging every line for it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ArchiveMeta {
    /// RFC 3339 stamp of the moment the export was asked for.
    pub created_at: String,
    pub host: String,
    pub port: u16,
    pub db: u16,
}

/// What a file turned out to be.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedArchive {
    pub format: ArchiveFormat,
    pub meta: Option<ArchiveMeta>,
    pub records: Vec<KeyRecord>,
    /// Records the reader stepped over, in file order.
    pub skipped: Vec<SkippedRecord>,
}

/// One record a reader could not take, and where it sat.
///
/// A file is worth more than its worst line: a row something mangled is named
/// and stepped over, and the rows around it still import.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedRecord {
    /// 1-based line for a line shape, 1-based position inside an array for JSON.
    pub line: usize,
    pub reason: String,
}

/// The wire shape of one record as the writer lays it down: the same object in
/// the JSON array and in an NDJSON line, and the column order of a CSV row.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WireRecord<'a> {
    key: &'a str,
    #[serde(rename = "type")]
    key_type: &'a str,
    ttl_ms: i64,
    payload: &'a str,
}

/// The same record as the reader takes it: owned, so one mangled object in an
/// array can be dropped without abandoning the ones beside it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadRecord {
    #[serde(default)]
    key: String,
    #[serde(default, rename = "type")]
    key_type: String,
    #[serde(default)]
    ttl_ms: i64,
    #[serde(default)]
    payload: String,
}

/// A `{…}` envelope of this client's own, read whole.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    source: Option<ReadSource>,
    /// One value per record, turned into a record one at a time so a bad entry
    /// costs that entry and not the document.
    #[serde(default)]
    keys: Vec<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct ReadSource {
    #[serde(default)]
    host: String,
    #[serde(default)]
    port: u16,
    #[serde(default)]
    db: u16,
}

#[derive(Debug, Serialize, Deserialize)]
struct Source<'a> {
    #[serde(borrow)]
    host: &'a str,
    port: u16,
    db: u16,
}

impl<'a> WireRecord<'a> {
    fn borrowed(key: &'a str, key_type: &'a str, ttl_ms: i64, payload: &'a str) -> Self {
        Self {
            key,
            key_type,
            ttl_ms,
            payload,
        }
    }
}

impl ReadRecord {
    /// The record as the run takes it, or the sentence saying why this one was
    /// stepped over.
    fn into_record(self) -> Result<KeyRecord, String> {
        if self.key.is_empty() {
            return Err("the record carries no key name".to_string());
        }
        if self.payload.trim().is_empty() {
            return Err("the record carries no payload".to_string());
        }
        Ok(KeyRecord {
            key: self.key,
            key_type: self.key_type,
            ttl_ms: self.ttl_ms.max(0),
            payload: decode_payload(&self.payload)?,
        })
    }
}

fn encode_payload(payload: &[u8]) -> String {
    BASE64.encode(payload)
}

fn decode_payload(text: &str) -> Result<Vec<u8>, String> {
    BASE64
        .decode(text.trim())
        .map_err(|error| format!("bad payload: {error}"))
}

/// Streams an archive out, one record at a time.
///
/// The shape is `prologue`, then `append` per record, then `epilogue`; writing
/// those three pieces in order produces exactly what [`to_archive`] returns for
/// the same records.
#[derive(Debug, Clone)]
pub struct ArchiveWriter {
    format: ArchiveFormat,
    meta: ArchiveMeta,
    written: usize,
}

impl ArchiveWriter {
    pub fn new(format: ArchiveFormat, meta: ArchiveMeta) -> Self {
        Self {
            format,
            meta,
            written: 0,
        }
    }

    /// Text that opens the file, written once before any record.
    pub fn prologue(&self) -> Result<String, CodecError> {
        Ok(match self.format {
            ArchiveFormat::Json => {
                let mut out = String::from("{\n");
                out.push_str(&format!("  \"format\": {},\n", render(&FORMAT_TAG)?));
                if !self.meta.created_at.is_empty() {
                    out.push_str(&format!(
                        "  \"createdAt\": {},\n",
                        render(&self.meta.created_at.as_str())?
                    ));
                }
                if !self.meta.host.is_empty() {
                    let source = Source {
                        host: &self.meta.host,
                        port: self.meta.port,
                        db: self.meta.db,
                    };
                    out.push_str(&format!("  \"source\": {},\n", render(&source)?));
                }
                out.push_str("  \"keys\": [\n");
                out
            }
            ArchiveFormat::Ndjson => String::new(),
            ArchiveFormat::Csv => format!("{}\n", CSV_COLUMNS.join(",")),
        })
    }

    /// One record, carrying whatever separator this shape needs before it.
    pub fn append(&mut self, record: &KeyRecord) -> Result<String, CodecError> {
        let first = self.written == 0;
        self.written += 1;
        let payload = encode_payload(&record.payload);
        let wire = WireRecord::borrowed(&record.key, &record.key_type, record.ttl_ms, &payload);
        Ok(match self.format {
            ArchiveFormat::Json => {
                let comma = if first { "" } else { "," };
                format!("{comma}\n  {}\n", render(&wire)?)
            }
            ArchiveFormat::Ndjson => format!("{}\n", render(&wire)?),
            ArchiveFormat::Csv => format!(
                "{}\n",
                [
                    record.key.as_str(),
                    record.key_type.as_str(),
                    &record.ttl_ms.to_string(),
                    &payload,
                ]
                .iter()
                .map(|field| quoted(field))
                .collect::<Vec<_>>()
                .join(","),
            ),
        })
    }

    /// Text that closes the file, written once after the last record.
    pub fn epilogue(&self) -> String {
        match self.format {
            // The last record ends with a newline, so the bracket starts its own.
            ArchiveFormat::Json => "  ]\n}\n".to_string(),
            ArchiveFormat::Ndjson | ArchiveFormat::Csv => String::new(),
        }
    }

    /// How many records have been handed over.
    pub fn written(&self) -> usize {
        self.written
    }
}

/// A whole archive in memory. A small selection can use this; a background export
/// streams through [`ArchiveWriter`] instead.
pub fn to_archive(
    format: ArchiveFormat,
    meta: ArchiveMeta,
    records: &[KeyRecord],
) -> Result<String, CodecError> {
    let mut writer = ArchiveWriter::new(format, meta);
    let mut output = writer.prologue()?;
    for record in records {
        output.push_str(&writer.append(record)?);
    }
    output.push_str(&writer.epilogue());
    Ok(output)
}

/// Read a file back, working out which of the three shapes it is.
///
/// Anything Redis Cat wrote comes back byte for byte. A JSON document that is not
/// one of our envelopes, a CSV row with the wrong number of columns, a payload
/// that is not base64 — each is refused with a message naming what was found, so
/// a person holding a file from another tool learns that rather than a count.
pub fn parse_archive(text: &str) -> Result<ParsedArchive, CodecError> {
    let body = text.strip_prefix('\u{feff}').unwrap_or(text);
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err(CodecError::InvalidArchive("the file is empty".into()));
    }

    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Some(parsed) = json_document(trimmed)? {
            return Ok(parsed);
        }
        if looks_like_ndjson(trimmed) {
            return parse_ndjson(body);
        }
        return Err(not_an_archive());
    }
    // A comma claims the file as CSV — the only shape left — and then the column
    // check says exactly what an importable file looks like rather than shrugging.
    if body.contains(',') {
        return parse_csv(body);
    }
    Err(not_an_archive())
}

/// A `{…}` envelope or a bare array of records — `None` when neither is ours.
fn json_document(trimmed: &str) -> Result<Option<ParsedArchive>, CodecError> {
    if trimmed.starts_with('[') {
        let items: Vec<serde_json::Value> = render_read(trimmed)?;
        let mut skipped = Vec::new();
        let records = read_records(items, &mut skipped);
        return Ok(Some(ParsedArchive {
            format: ArchiveFormat::Json,
            meta: None,
            records,
            skipped,
        }));
    }
    #[derive(Deserialize)]
    struct Sniff<'a> {
        #[serde(borrow, default, rename = "format")]
        format: Option<&'a str>,
    }
    // One NDJSON line and one JSON document both begin with `{`; a document that
    // does not parse whole is simply not an envelope, and the line reader takes
    // it from there.
    let Ok(sniff) = render_read::<Sniff>(trimmed) else {
        return Ok(None);
    };
    if sniff.format != Some(FORMAT_TAG) {
        return Ok(None);
    }
    let envelope: Envelope = render_read(trimmed)?;
    let meta = match envelope.source {
        Some(source) => Some(ArchiveMeta {
            created_at: envelope.created_at.clone(),
            host: source.host,
            port: source.port,
            db: source.db,
        }),
        None if !envelope.created_at.is_empty() => Some(ArchiveMeta {
            created_at: envelope.created_at.clone(),
            ..Default::default()
        }),
        None => None,
    };
    let mut skipped = Vec::new();
    let records = read_records(envelope.keys, &mut skipped);
    Ok(Some(ParsedArchive {
        format: ArchiveFormat::Json,
        meta,
        records,
        skipped,
    }))
}

/// Array entries as records: a value that is not one, or one whose payload no
/// base64 spells, is named and stepped over rather than failing the document.
fn read_records(items: Vec<serde_json::Value>, skipped: &mut Vec<SkippedRecord>) -> Vec<KeyRecord> {
    let mut records = Vec::with_capacity(items.len());
    for (index, item) in items.into_iter().enumerate() {
        let line = index + 1;
        match serde_json::from_value::<ReadRecord>(item) {
            Ok(record) => match record.into_record() {
                Ok(record) => records.push(record),
                Err(reason) => skipped.push(SkippedRecord { line, reason }),
            },
            Err(error) => skipped.push(SkippedRecord {
                line,
                reason: error.to_string(),
            }),
        }
    }
    records
}

/// The sentence a file gets when nothing in it could be read — naming the first
/// thing that was wrong, so the fix is obvious rather than a count.
fn nothing_readable(skipped: &[SkippedRecord]) -> CodecError {
    match skipped.first() {
        Some(first) => CodecError::InvalidArchive(format!(
            "no record could be read: line {}: {}",
            first.line, first.reason
        )),
        None => CodecError::InvalidArchive("no record in the file".into()),
    }
}

fn not_an_archive() -> CodecError {
    CodecError::InvalidArchive("the file is not a Redis Cat key archive".into())
}

fn looks_like_ndjson(body: &str) -> bool {
    body.lines().any(|line| {
        let line = line.trim();
        line.starts_with('{') && line.contains("\"key\"") && line.contains("\"payload\"")
    })
}

fn parse_ndjson(body: &str) -> Result<ParsedArchive, CodecError> {
    let mut records = Vec::new();
    let mut skipped = Vec::new();
    for (number, line) in body.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let position = number + 1;
        match serde_json::from_str::<ReadRecord>(line) {
            Ok(item) => match item.into_record() {
                Ok(record) => records.push(record),
                Err(reason) => skipped.push(SkippedRecord {
                    line: position,
                    reason,
                }),
            },
            Err(error) => skipped.push(SkippedRecord {
                line: position,
                reason: error.to_string(),
            }),
        }
    }
    if records.is_empty() {
        return Err(nothing_readable(&skipped));
    }
    Ok(ParsedArchive {
        format: ArchiveFormat::Ndjson,
        meta: None,
        records,
        skipped,
    })
}

fn columns_match(names: &[String]) -> bool {
    names.len() == CSV_COLUMNS.len()
        && names
            .iter()
            .map(|name| name.trim().trim_matches('"'))
            .zip(CSV_COLUMNS)
            .all(|(found, wanted)| found.eq_ignore_ascii_case(wanted))
}

fn quoted(field: &str) -> String {
    if field.contains([',', '"', '\n', '\r']) {
        return format!("\"{}\"", field.replace('"', "\"\""));
    }
    field.to_string()
}

fn parse_csv(body: &str) -> Result<ParsedArchive, CodecError> {
    let mut rows = csv_rows(body).into_iter();
    let Some(header) = rows.next() else {
        return Err(CodecError::InvalidArchive("the file is empty".into()));
    };
    if !columns_match(&header) {
        return Err(CodecError::InvalidArchive(format!(
            "expected the columns {}",
            CSV_COLUMNS.join(",")
        )));
    }

    let mut records = Vec::new();
    let mut skipped = Vec::new();
    for (number, row) in rows.enumerate() {
        let line = number + 2;
        if row.iter().all(|field| field.is_empty()) {
            continue;
        }
        match csv_record(&row) {
            Ok(record) => records.push(record),
            Err(reason) => skipped.push(SkippedRecord { line, reason }),
        }
    }
    if records.is_empty() {
        return Err(nothing_readable(&skipped));
    }
    Ok(ParsedArchive {
        format: ArchiveFormat::Csv,
        meta: None,
        records,
        skipped,
    })
}

/// One CSV row as a record, or the sentence saying why the row is stepped over.
fn csv_record(row: &[String]) -> Result<KeyRecord, String> {
    if row.len() != CSV_COLUMNS.len() {
        return Err(format!(
            "{} fields, expected {}",
            row.len(),
            CSV_COLUMNS.len()
        ));
    }
    if row[0].is_empty() {
        return Err("the row carries no key name".to_string());
    }
    if row[3].trim().is_empty() {
        return Err("the row carries no payload".to_string());
    }
    let ttl_ms = row[2]
        .trim()
        .parse::<i64>()
        .map_err(|_| "the ttl is not a number".to_string())?;
    Ok(KeyRecord {
        key: row[0].clone(),
        key_type: row[1].clone(),
        ttl_ms: ttl_ms.max(0),
        payload: decode_payload(&row[3])?,
    })
}

/// Rows of a CSV document: quoted fields, `""` for a literal quote, and a newline
/// inside quotes that belongs to the value rather than ending the row. A file is
/// read whole anyway, so the rows are handed over at once.
fn csv_rows(body: &str) -> Vec<Vec<String>> {
    let characters: Vec<char> = body.chars().collect();
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut cursor = 0usize;
    while cursor < characters.len() {
        let character = characters[cursor];
        if quoted {
            if character == '"' {
                if characters.get(cursor + 1) == Some(&'"') {
                    field.push('"');
                    cursor += 1;
                } else {
                    quoted = false;
                }
            } else {
                field.push(character);
            }
            cursor += 1;
            continue;
        }
        match character {
            '"' if field.is_empty() => quoted = true,
            ',' => row.push(std::mem::take(&mut field)),
            '\r' => {
                if characters.get(cursor + 1) == Some(&'\n') {
                    cursor += 1;
                }
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            '\n' => {
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            other => field.push(other),
        }
        cursor += 1;
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows
}

fn render<T: Serialize>(value: &T) -> Result<String, CodecError> {
    serde_json::to_string(value).map_err(|error| CodecError::InvalidArchive(error.to_string()))
}

fn render_read<'a, T: Deserialize<'a>>(text: &'a str) -> Result<T, CodecError> {
    serde_json::from_str(text).map_err(|error| {
        CodecError::InvalidArchive(format!("the file is not readable as JSON: {error}"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(key: &str, payload: &[u8], ttl_ms: i64) -> KeyRecord {
        KeyRecord {
            key: key.to_string(),
            key_type: "string".to_string(),
            ttl_ms,
            payload: payload.to_vec(),
        }
    }

    fn meta() -> ArchiveMeta {
        ArchiveMeta {
            created_at: "2026-10-27T08:00:00Z".to_string(),
            host: "127.0.0.1".to_string(),
            port: 6379,
            db: 7,
        }
    }

    fn assert_round_trips(format: ArchiveFormat, records: &[KeyRecord]) {
        let text = to_archive(format, meta(), records).expect("archive written");
        let parsed = parse_archive(&text).expect("archive read back");
        assert_eq!(parsed.format, format);
        assert_eq!(parsed.records.len(), records.len());
        for (read, written) in parsed.records.iter().zip(records) {
            assert_eq!(read.key, written.key);
            assert_eq!(read.key_type, written.key_type);
            assert_eq!(read.ttl_ms, written.ttl_ms.max(0));
            assert_eq!(read.payload, written.payload);
        }
    }

    #[test]
    fn a_json_archive_keeps_its_envelope_and_comes_back_whole() {
        // Bytes no text format could hold: NUL, a value outside UTF-8, an opcode.
        let records = [
            record("user:1", &[0x00, 0x01, 0xb1, 0xff], 60_000),
            record("user:2", b"plain", 0),
        ];
        let text = to_archive(ArchiveFormat::Json, meta(), &records).expect("written");
        assert!(text.starts_with("{\n  \"format\": \"rediscat.export/v1\",\n"));
        assert!(text.contains("  \"createdAt\": \"2026-10-27T08:00:00Z\","));
        assert!(text.contains("  \"source\": {\"host\":\"127.0.0.1\",\"port\":6379,\"db\":7},"));
        assert!(text.contains("  {\"key\":\"user:1\",\"type\":\"string\",\"ttlMs\":60000,"));
        assert!(text.ends_with("}\n"));
        assert_round_trips(ArchiveFormat::Json, &records);

        let parsed = parse_archive(&text).expect("read back");
        let meta = parsed.meta.expect("provenance kept");
        assert_eq!(meta.host, "127.0.0.1");
        assert_eq!(meta.port, 6379);
        assert_eq!(meta.db, 7);
    }

    #[test]
    fn ndjson_writes_one_object_per_line() {
        let records = [record("a", b"1", 0), record("b", b"2", 1_000)];
        let text = to_archive(ArchiveFormat::Ndjson, meta(), &records).expect("written");
        assert_eq!(text.lines().count(), 2);
        assert!(text.starts_with("{\"key\":\"a\""));
        assert!(!text.contains(FORMAT_TAG));
        assert_round_trips(ArchiveFormat::Ndjson, &records);
    }

    #[test]
    fn csv_quotes_only_what_would_otherwise_change_shape() {
        let awkward = record("report,2026 \"Q4\"\nsecond", b"bytes", 5);
        let text = to_archive(ArchiveFormat::Csv, meta(), std::slice::from_ref(&awkward))
            .expect("written");
        assert!(text.starts_with("key,type,ttlMs,payload\n"));
        assert!(text.contains("\"report,2026 \"\"Q4\"\"\nsecond\",string,5,"));
        assert_eq!(text.matches('\n').count(), 3);
        assert_round_trips(ArchiveFormat::Csv, &[awkward]);
    }

    #[test]
    fn csv_survives_a_windows_line_break_and_a_byte_order_mark() {
        let records = [record("user:1", b"hello", 0)];
        let text = to_archive(ArchiveFormat::Csv, meta(), &records).expect("written");
        let dos = text.replace('\n', "\r\n");
        let parsed = parse_archive(&format!("\u{feff}{dos}")).expect("read back");
        assert_eq!(parsed.records[0].key, "user:1");
        assert_eq!(parsed.records[0].payload, b"hello");
    }

    #[test]
    fn a_streamed_file_is_the_same_file_as_a_whole_write() {
        let records = [
            record("first", b"a", 0),
            record("second", b"b", 10),
            record("third", b"c", 20),
        ];
        let whole = to_archive(ArchiveFormat::Json, meta(), &records).expect("written");
        let mut writer = ArchiveWriter::new(ArchiveFormat::Json, meta());
        let mut streamed = writer.prologue().expect("prologue");
        for record in &records {
            streamed.push_str(&writer.append(record).expect("record"));
        }
        streamed.push_str(&writer.epilogue());
        assert_eq!(streamed, whole);
        assert_eq!(writer.written(), 3);
        assert_eq!(
            parse_archive(&streamed).expect("read back").records.len(),
            3
        );
    }

    #[test]
    fn an_empty_archive_still_reads_as_a_file_of_its_shape() {
        let empty: [KeyRecord; 0] = [];
        let json = to_archive(ArchiveFormat::Json, meta(), &empty).expect("written");
        assert_eq!(parse_archive(&json).expect("envelope").records.len(), 0);

        for format in [ArchiveFormat::Ndjson, ArchiveFormat::Csv] {
            let text = to_archive(format, meta(), &empty).expect("written");
            // A header with nothing under it is not a file worth importing.
            assert!(
                matches!(parse_archive(&text), Err(CodecError::InvalidArchive(_))),
                "{format:?} should be refused",
            );
        }
    }

    #[test]
    fn another_tools_json_is_refused_by_name() {
        let foreign = r#"{"bucket": "keys", "items": []}"#;
        let error = parse_archive(foreign).expect_err("refused");
        assert!(matches!(error, CodecError::InvalidArchive(_)));
        assert!(error.to_string().contains("not a Redis Cat key archive"));
    }

    #[test]
    fn a_csv_without_our_columns_is_refused() {
        let error = parse_archive("name,value\nuser:1,cmVkdXMK").expect_err("refused");
        assert!(
            error
                .to_string()
                .contains("expected the columns key,type,ttlMs,payload")
        );
    }

    #[test]
    fn a_payload_that_is_not_base64_is_stepped_over() {
        let body = concat!(
            r#"{"key":"good","type":"string","ttlMs":0,"payload":"AA=="}"#,
            "\n",
            r#"{"key":"bad","type":"string","ttlMs":0,"payload":"not base64!"}"#,
        );
        let parsed = parse_archive(body).expect("the good line still reads");
        assert_eq!(parsed.records.len(), 1);
        assert_eq!(parsed.records[0].key, "good");
        assert_eq!(parsed.skipped.len(), 1);
        assert_eq!(parsed.skipped[0].line, 2);
        assert!(parsed.skipped[0].reason.contains("bad payload"));
    }

    #[test]
    fn a_short_csv_row_is_stepped_over_and_the_rest_still_reads() {
        let parsed = parse_archive(
            "key,type,ttlMs,payload\nuser:1,string,0,AA==\nuser:9,string,0\nuser:2,string,0,AA==\n",
        )
        .expect("the rows around the short one read");
        assert_eq!(parsed.records.len(), 2);
        assert_eq!(parsed.records[0].key, "user:1");
        assert_eq!(parsed.records[1].key, "user:2");
        assert_eq!(parsed.skipped.len(), 1);
        assert_eq!(parsed.skipped[0].line, 3);
        assert!(parsed.skipped[0].reason.contains("3 fields, expected 4"));
    }

    #[test]
    fn a_csv_row_without_a_ttl_is_skipped_not_fatal() {
        let parsed =
            parse_archive("key,type,ttlMs,payload\nuser:1,string,,AA==\nuser:2,string,0,AA==\n")
                .expect("the row after the bad ttl reads");
        assert_eq!(parsed.records.len(), 1);
        assert_eq!(parsed.records[0].key, "user:2");
        assert_eq!(parsed.skipped.len(), 1);
        assert_eq!(parsed.skipped[0].line, 2);
        assert!(parsed.skipped[0].reason.contains("ttl"));
    }

    #[test]
    fn a_bad_record_inside_a_json_array_costs_only_that_record() {
        let parsed = parse_archive(
            r#"[{"key":"a","type":"string","ttlMs":0,"payload":"AA=="},{"key":"","type":"string","payload":"AA=="},{"key":"c","type":"string","ttlMs":0,"payload":"AA=="}]"#,
        )
        .expect("the array reads");
        assert_eq!(parsed.records.len(), 2);
        assert_eq!(parsed.records[0].key, "a");
        assert_eq!(parsed.records[1].key, "c");
        assert_eq!(parsed.skipped.len(), 1);
        assert_eq!(parsed.skipped[0].line, 2);
        assert!(parsed.skipped[0].reason.contains("no key name"));
    }

    #[test]
    fn a_file_of_nothing_but_bad_lines_names_the_first_one() {
        let error =
            parse_archive("key,type,ttlMs,payload\nuser:1,string,0\n").expect_err("refused");
        assert!(
            error
                .to_string()
                .contains("no record could be read: line 2")
        );
        assert!(error.to_string().contains("3 fields, expected 4"));
    }

    #[test]
    fn blank_lines_and_an_absent_ttl_are_tolerated() {
        let parsed = parse_archive("{\"key\":\"a\",\"type\":\"hash\",\"payload\":\"AA==\"}\n\n")
            .expect("ndjson");
        assert_eq!(parsed.format, ArchiveFormat::Ndjson);
        assert_eq!(parsed.records[0].ttl_ms, 0);
        assert_eq!(parsed.records[0].key_type, "hash");
    }

    #[test]
    fn a_bare_array_of_records_is_read_as_json() {
        let parsed = parse_archive(
            "[{\"key\":\"a\",\"type\":\"string\",\"ttlMs\":-1,\"payload\":\"AA==\"}]",
        )
        .expect("array");
        assert_eq!(parsed.format, ArchiveFormat::Json);
        assert!(parsed.meta.is_none());
        // A negative ttl means "never expires" to the server, and RESTORE reads 0.
        assert_eq!(parsed.records[0].ttl_ms, 0);
    }

    #[test]
    fn format_names_are_stable_across_the_ipc_boundary() {
        assert_eq!(
            ArchiveFormat::from_wire("NDJSON").map(ArchiveFormat::as_wire),
            Some("ndjson"),
        );
        assert_eq!(ArchiveFormat::from_wire("yaml"), None);
        assert_eq!(ArchiveFormat::Json.extension(), "json");
        assert_eq!(ArchiveFormat::Ndjson.extension(), "jsonl");
        assert_eq!(ArchiveFormat::Csv.extension(), "csv");
    }
}
