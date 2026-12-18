//! Turning a dump's key list into a file another tool can read.
//!
//! The three formats carry the same row — database, name, type, encoding,
//! serialized size, element count and expiry — because a spreadsheet, a log
//! pipeline and a one-shot import should not disagree about the dump.

use std::io::{self, Write};

use rediscat_sdk::RdbKey;
use serde::Serialize;

/// What the panel can ask an export to be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportFormat {
    /// One array of row objects.
    Json,
    /// One row object per line, for pipelines that read as they stream.
    Ndjson,
    /// A header row and one row per key.
    Csv,
}

impl ExportFormat {
    pub fn from_name(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() {
            "json" => Some(Self::Json),
            "ndjson" | "jsonl" => Some(Self::Ndjson),
            "csv" => Some(Self::Csv),
            _ => None,
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Ndjson => "ndjson",
            Self::Csv => "csv",
        }
    }
}

/// The row every format writes. It deliberately leaves out the byte offset:
/// that is how this reader finds the value again, not something about the key.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row<'a> {
    db: u32,
    key: &'a str,
    #[serde(rename = "type")]
    key_type: &'a str,
    encoding: &'a str,
    bytes: u64,
    elements: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    expire_at_ms: Option<i64>,
}

impl<'a> Row<'a> {
    fn of(key: &'a RdbKey) -> Self {
        Self {
            db: key.db,
            key: &key.key,
            key_type: key.key_type.as_str(),
            encoding: &key.encoding,
            bytes: key.bytes,
            elements: key.elements,
            expire_at_ms: key.expire_at_ms,
        }
    }
}

const CSV_HEADER: &str = "db,key,type,encoding,bytes,elements,expireAtMs";

/// Writes rows as they arrive, so an export never holds the whole dump again.
pub(crate) struct Rows<W: Write> {
    writer: W,
    format: ExportFormat,
    first: bool,
    written: u64,
}

impl<W: Write> Rows<W> {
    pub(crate) fn new(mut writer: W, format: ExportFormat) -> io::Result<Self> {
        match format {
            ExportFormat::Json => writer.write_all(b"[")?,
            ExportFormat::Csv => {
                writer.write_all(CSV_HEADER.as_bytes())?;
                writer.write_all(b"\n")?;
            }
            ExportFormat::Ndjson => {}
        }
        Ok(Self {
            writer,
            format,
            first: true,
            written: 0,
        })
    }

    pub(crate) fn push(&mut self, key: &RdbKey) -> io::Result<()> {
        match self.format {
            ExportFormat::Json => {
                if !self.first {
                    self.writer.write_all(b",")?;
                }
                let body = serde_json::to_string(&Row::of(key))
                    .map_err(|error| io::Error::other(error.to_string()))?;
                self.writer.write_all(body.as_bytes())?;
            }
            ExportFormat::Ndjson => {
                let body = serde_json::to_string(&Row::of(key))
                    .map_err(|error| io::Error::other(error.to_string()))?;
                self.writer.write_all(body.as_bytes())?;
                self.writer.write_all(b"\n")?;
            }
            ExportFormat::Csv => {
                let line = format!(
                    "{},{},{},{},{},{},{}",
                    key.db,
                    cell(&key.key),
                    key.key_type.as_str(),
                    cell(&key.encoding),
                    key.bytes,
                    key.elements,
                    key.expire_at_ms
                        .map(|at| at.to_string())
                        .unwrap_or_default(),
                );
                self.writer.write_all(line.as_bytes())?;
                self.writer.write_all(b"\n")?;
            }
        }
        self.first = false;
        self.written += 1;
        Ok(())
    }

    /// Close the document and hand back how many rows went into it.
    pub(crate) fn finish(mut self) -> io::Result<u64> {
        if self.format == ExportFormat::Json {
            self.writer.write_all(b"]\n")?;
        }
        self.writer.flush()?;
        Ok(self.written)
    }
}

/// A CSV cell: quoted only when it has to be, so plain key names stay plain.
fn cell(text: &str) -> String {
    if !text.contains([',', '"', '\n', '\r']) {
        return text.to_string();
    }
    format!("\"{}\"", text.replace('"', "\"\""))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(name: &str) -> RdbKey {
        RdbKey {
            db: 2,
            key: name.to_string(),
            key_lossy: false,
            key_type: rediscat_sdk::KeyType::String,
            encoding: "string".to_string(),
            bytes: 12,
            elements: 7,
            expire_at_ms: None,
            offset: 30,
        }
    }

    #[test]
    fn json_keeps_its_commas_between_rows() {
        let mut buffer = Vec::new();
        let mut rows = Rows::new(&mut buffer, ExportFormat::Json).unwrap();
        rows.push(&key("a")).unwrap();
        rows.push(&key("b")).unwrap();
        assert_eq!(rows.finish().unwrap(), 2);
        let text = String::from_utf8(buffer).unwrap();
        assert!(text.starts_with("[{\"db\":2,\"key\":\"a\""));
        assert!(text.contains("},{\"db\":2,\"key\":\"b\""));
        assert!(text.ends_with("}]\n"));
    }

    #[test]
    fn ndjson_writes_one_object_per_line() {
        let mut buffer = Vec::new();
        let mut rows = Rows::new(&mut buffer, ExportFormat::Ndjson).unwrap();
        rows.push(&key("a")).unwrap();
        rows.push(&key("b")).unwrap();
        rows.finish().unwrap();
        let text = String::from_utf8(buffer).unwrap();
        assert_eq!(text.lines().count(), 2);
    }

    #[test]
    fn csv_quotes_only_what_needs_quoting() {
        assert_eq!(cell("plain:key"), "plain:key");
        assert_eq!(cell("a,b"), "\"a,b\"");
        assert_eq!(cell("say \"hi\""), "\"say \"\"hi\"\"\"");
    }

    #[test]
    fn the_three_names_map_to_the_three_formats() {
        assert_eq!(ExportFormat::from_name("JSON"), Some(ExportFormat::Json));
        assert_eq!(
            ExportFormat::from_name("ndjson"),
            Some(ExportFormat::Ndjson)
        );
        assert_eq!(ExportFormat::from_name("csv"), Some(ExportFormat::Csv));
        assert_eq!(ExportFormat::from_name("xlsx"), None);
    }
}
