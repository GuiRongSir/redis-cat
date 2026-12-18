//! Binary-safe key export formats.
//!
//! The archive shapes in [`crate::archive`] carry a `DUMP` payload as base64 so
//! the whole file stays text. The three formats here answer a different need:
//! `dump` writes a `RESTORE` command whose bulk string is the payload itself,
//! `resp` writes the ordinary write commands in Redis' wire protocol, and
//! `command` writes the same commands as shell-ready lines. All three are
//! streams: one key turns into a handful of bytes the caller can append.
//!
//! [`parse_import`] reads all six shapes back. A dump comes back as the records
//! its `RESTORE` commands carry; a command stream comes back as the commands it
//! is, to be replayed — the file already names its keys and its expiries, so it
//! is read rather than reinterpreted.

use std::collections::HashSet;

use rediscat_sdk::ValueBundle;

use crate::CodecError;
use crate::archive::{ArchiveFormat, ArchiveMeta, ArchiveWriter, KeyRecord, SkippedRecord};

/// Elements written in one `HSET` / `RPUSH` / `SADD` / `ZADD` command. A whole
/// collection still lands in one file; this only bounds one command's size.
const COMMAND_CHUNK: usize = 200;

/// Every shape the key export UI can write. The first three are the client's
/// own archives; the last three are commands another Redis can replay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyExportFormat {
    Json,
    Ndjson,
    Csv,
    Dump,
    Resp,
    Command,
}

impl KeyExportFormat {
    /// Format names the way the interface and the IPC layer spell them.
    pub fn from_wire(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().as_str() {
            "json" => Some(Self::Json),
            "ndjson" => Some(Self::Ndjson),
            "csv" => Some(Self::Csv),
            "dump" => Some(Self::Dump),
            "resp" => Some(Self::Resp),
            "command" => Some(Self::Command),
            _ => None,
        }
    }

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Ndjson => "ndjson",
            Self::Csv => "csv",
            Self::Dump => "dump",
            Self::Resp => "resp",
            Self::Command => "command",
        }
    }

    /// Suggested file suffix. A dump is a RESP stream with binary bulk strings,
    /// so it keeps both names in the suffix rather than pretending to be text.
    pub fn extension(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Ndjson => "jsonl",
            Self::Csv => "csv",
            Self::Dump => "dump.resp",
            Self::Resp => "resp",
            Self::Command => "redis",
        }
    }

    fn archive(self) -> Option<ArchiveFormat> {
        match self {
            Self::Json => Some(ArchiveFormat::Json),
            Self::Ndjson => Some(ArchiveFormat::Ndjson),
            Self::Csv => Some(ArchiveFormat::Csv),
            Self::Dump | Self::Resp | Self::Command => None,
        }
    }
}

impl From<ArchiveFormat> for KeyExportFormat {
    fn from(format: ArchiveFormat) -> Self {
        match format {
            ArchiveFormat::Json => Self::Json,
            ArchiveFormat::Ndjson => Self::Ndjson,
            ArchiveFormat::Csv => Self::Csv,
        }
    }
}

/// What an import read out of a file.
///
/// The record shapes carry a `DUMP` payload each and go back through `RESTORE`;
/// the command shapes carry commands and are replayed. Which one a file is
/// decides what an import can offer: a command stream sets its own keys and its
/// own expiries, so there is nothing for a dialog to choose about them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedImport {
    pub format: KeyExportFormat,
    /// Provenance, from the one shape that carries it.
    pub meta: Option<ArchiveMeta>,
    /// Records to `RESTORE`, in file order.
    pub records: Vec<KeyRecord>,
    /// Commands to replay, in file order, argument by argument as bytes.
    pub commands: Vec<Vec<Vec<u8>>>,
    /// Records the reader stepped over: a line its shape could not carry, and
    /// why. The rest of the file imports without waiting for it to be fixed.
    pub skipped: Vec<SkippedRecord>,
}

impl ParsedImport {
    /// How many keys the file names: one per record, or one per distinct key a
    /// command stream mentions.
    pub fn keys(&self) -> u64 {
        if self.commands.is_empty() {
            return self.records.len() as u64;
        }
        let mut seen = HashSet::new();
        for command in &self.commands {
            if let Some(key) = command_key(command) {
                seen.insert(key);
            }
        }
        seen.len() as u64
    }
}

/// Streams one export shape out, one key at a time.
///
/// Prologue, `append` per key and epilogue produce the whole file. The byte
/// slices matter here: a dump's `RESTORE` payload is opaque and must not pass
/// through a UTF-8 `String`.
#[derive(Debug, Clone)]
pub struct KeyExportWriter {
    format: KeyExportFormat,
    archive: Option<ArchiveWriter>,
    written: usize,
}

impl KeyExportWriter {
    pub fn new(format: KeyExportFormat, meta: ArchiveMeta) -> Self {
        let archive = format
            .archive()
            .map(|shape| ArchiveWriter::new(shape, meta));
        Self {
            format,
            archive,
            written: 0,
        }
    }

    /// Text that opens the file, empty for the command formats.
    pub fn prologue(&self) -> Result<Vec<u8>, CodecError> {
        match &self.archive {
            Some(writer) => Ok(writer.prologue()?.into_bytes()),
            None => Ok(Vec::new()),
        }
    }

    /// One key's bytes. An empty slice means this shape cannot express the
    /// value — a module has no commands — and the caller should name it as left
    /// out rather than writing a blank line.
    pub fn append(
        &mut self,
        record: &KeyRecord,
        bundle: Option<&ValueBundle>,
    ) -> Result<Vec<u8>, CodecError> {
        self.written += 1;
        if let Some(writer) = &mut self.archive {
            return Ok(writer.append(record)?.into_bytes());
        }
        match self.format {
            KeyExportFormat::Dump => Ok(restore_command(record)),
            KeyExportFormat::Resp => Ok(bundle.map_or_else(Vec::new, |value| {
                resp_commands(&commands_for(record, value))
            })),
            KeyExportFormat::Command => Ok(bundle.map_or_else(Vec::new, |value| {
                command_lines(&commands_for(record, value))
            })),
            KeyExportFormat::Json | KeyExportFormat::Ndjson | KeyExportFormat::Csv => {
                Err(unsupported("an archive shape without a writer"))
            }
        }
    }

    /// Text that closes the file, empty for the command formats.
    pub fn epilogue(&self) -> Vec<u8> {
        match &self.archive {
            Some(writer) => writer.epilogue().into_bytes(),
            None => Vec::new(),
        }
    }

    /// How many keys have been handed over.
    pub fn written(&self) -> usize {
        self.written
    }
}

fn unsupported(what: &str) -> CodecError {
    CodecError::Unsupported(format!("cannot export {what}"))
}

/// `RESTORE key ttl payload REPLACE`, with the payload carried as raw bytes.
fn restore_command(record: &KeyRecord) -> Vec<u8> {
    resp_array(&[
        b"RESTORE".to_vec(),
        record.key.as_bytes().to_vec(),
        record.ttl_ms.max(0).to_string().into_bytes(),
        record.payload.clone(),
        b"REPLACE".to_vec(),
    ])
}

/// Every write command for one value, as argument lists ready for either
/// serializer. A collection is cleared first: these commands append, and a
/// name already present would otherwise gain the exported elements instead of
/// being replaced by them. A string's `SET` already overwrites.
fn commands_for(record: &KeyRecord, bundle: &ValueBundle) -> Vec<Vec<Vec<u8>>> {
    let name = record.key.as_bytes().to_vec();
    let mut commands = Vec::new();
    match bundle {
        ValueBundle::String(bytes) => {
            commands.push(vec![b"SET".to_vec(), name.clone(), bytes.clone()]);
        }
        ValueBundle::Hash(pairs) => {
            commands.push(remove(&name));
            for chunk in pairs.chunks(COMMAND_CHUNK) {
                let mut args = vec![b"HSET".to_vec(), name.clone()];
                for (field, value) in chunk {
                    args.push(field.clone());
                    args.push(value.clone());
                }
                commands.push(args);
            }
        }
        ValueBundle::List(values) => {
            commands.push(remove(&name));
            for chunk in values.chunks(COMMAND_CHUNK) {
                let mut args = vec![b"RPUSH".to_vec(), name.clone()];
                args.extend(chunk.iter().cloned());
                commands.push(args);
            }
        }
        ValueBundle::Set(values) => {
            commands.push(remove(&name));
            for chunk in values.chunks(COMMAND_CHUNK) {
                let mut args = vec![b"SADD".to_vec(), name.clone()];
                args.extend(chunk.iter().cloned());
                commands.push(args);
            }
        }
        ValueBundle::ZSet(entries) => {
            commands.push(remove(&name));
            for chunk in entries.chunks(COMMAND_CHUNK) {
                let mut args = vec![b"ZADD".to_vec(), name.clone()];
                for (member, score) in chunk {
                    // `ZADD` reads the score first, the member second.
                    args.push(score.to_string().into_bytes());
                    args.push(member.clone());
                }
                commands.push(args);
            }
        }
        ValueBundle::Stream { entries, .. } => {
            commands.push(remove(&name));
            for (id, fields) in entries {
                let mut args = vec![b"XADD".to_vec(), name.clone(), id.as_bytes().to_vec()];
                for (field, value) in fields {
                    args.push(field.clone());
                    args.push(value.clone());
                }
                commands.push(args);
            }
        }
        ValueBundle::Module => return Vec::new(),
    }
    if record.ttl_ms > 0 {
        commands.push(vec![
            b"PEXPIRE".to_vec(),
            name,
            record.ttl_ms.to_string().into_bytes(),
        ]);
    }
    commands
}

fn remove(name: &[u8]) -> Vec<Vec<u8>> {
    vec![b"DEL".to_vec(), name.to_vec()]
}

/// RESP2 array of bulk strings. The length prefixes count bytes, not glyphs,
/// which is what lets a payload hold arbitrary bytes.
fn resp_array(args: &[Vec<u8>]) -> Vec<u8> {
    let mut out = format!("*{}\r\n", args.len()).into_bytes();
    for arg in args {
        out.extend_from_slice(format!("${}\r\n", arg.len()).as_bytes());
        out.extend_from_slice(arg);
        out.extend_from_slice(b"\r\n");
    }
    out
}

fn resp_commands(commands: &[Vec<Vec<u8>>]) -> Vec<u8> {
    let mut out = Vec::new();
    for command in commands {
        out.extend_from_slice(&resp_array(command));
    }
    out
}

fn command_lines(commands: &[Vec<Vec<u8>>]) -> Vec<u8> {
    let mut out = Vec::new();
    for command in commands {
        for (index, arg) in command.iter().enumerate() {
            if index > 0 {
                out.push(b' ');
            }
            // The verb is one of our own ASCII constants; only its operands
            // need quoting, which keeps the line reading like a shell command.
            if index == 0 {
                out.extend_from_slice(arg);
                continue;
            }
            out.extend_from_slice(&quoted_arg(arg));
        }
        out.push(b'\n');
    }
    out
}

/// One operand, quoted and escaped.
///
/// A value that is valid UTF-8 keeps its glyphs — a Chinese string stays
/// readable — while one that is not is escaped byte by byte. Either way the
/// file as a whole is UTF-8, so it opens in any editor, and every byte still
/// comes back through [`split_command`].
fn quoted_arg(arg: &[u8]) -> Vec<u8> {
    let binary = std::str::from_utf8(arg).is_err();
    let mut out = vec![b'"'];
    for &byte in arg {
        match byte {
            b'"' | b'\\' | b'$' | b'`' => {
                out.push(b'\\');
                out.push(byte);
            }
            b'\n' => out.extend_from_slice(b"\\n"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\t' => out.extend_from_slice(b"\\t"),
            byte if byte < 0x20 || byte == 0x7f || (binary && byte >= 0x80) => {
                out.extend_from_slice(format!("\\x{byte:02x}").as_bytes());
            }
            byte => out.push(byte),
        }
    }
    out.push(b'"');
    out
}

/// Read an import file, working out which of the six shapes it is.
///
/// Shape beats text: a dump is a RESP stream whose payloads are binary bytes, so
/// the protocol is tried before the file is ever asked to be UTF-8, and a
/// command stream is read as bytes too. A document that opens like JSON stays
/// with the archive reader, which is the one that knows how to name what a
/// foreign file turned out to be.
pub fn parse_import(bytes: &[u8]) -> Result<ParsedImport, CodecError> {
    let body = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let start = body
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .ok_or_else(|| CodecError::InvalidArchive("the file is empty".into()))?;
    let head = &body[start..];
    if head.first() == Some(&b'*') {
        return resp_import(head);
    }
    // A command file is text we wrote, but the values in it need not be text:
    // a binary value written by an older export is bytes on the line. Only the
    // archive shapes are documents and so insist on UTF-8.
    let document = head.first() == Some(&b'{') || head.first() == Some(&b'[');
    if !document && opens_like_a_command(head) {
        return text_import(head);
    }
    let text = std::str::from_utf8(head).map_err(|_| {
        CodecError::InvalidArchive("the file is neither a key archive nor a RESP stream".into())
    })?;
    archive_import(text)
}

fn archive_import(text: &str) -> Result<ParsedImport, CodecError> {
    let parsed = crate::archive::parse_archive(text)?;
    Ok(ParsedImport {
        format: parsed.format.into(),
        meta: parsed.meta,
        records: parsed.records,
        commands: Vec::new(),
        skipped: parsed.skipped,
    })
}

fn resp_import(bytes: &[u8]) -> Result<ParsedImport, CodecError> {
    let commands = read_resp_commands(bytes)?;
    if commands.is_empty() {
        return Err(no_command());
    }
    let restores = commands
        .iter()
        .filter(|command| is_verb(command, b"RESTORE"))
        .count();
    if restores == commands.len() {
        // A `RESTORE` the file itself mangled is one record missing, not a
        // reason to hand the whole file back unread.
        let mut records = Vec::new();
        let mut skipped = Vec::new();
        for (number, command) in commands.iter().enumerate() {
            match dump_record(command) {
                Ok(record) => records.push(record),
                Err(error) => skipped.push(SkippedRecord {
                    line: number + 1,
                    reason: error.to_string(),
                }),
            }
        }
        if records.is_empty() {
            return Err(nothing_readable(&skipped).unwrap_or_else(no_command));
        }
        return Ok(ParsedImport {
            format: KeyExportFormat::Dump,
            meta: None,
            records,
            commands: Vec::new(),
            skipped,
        });
    }
    if restores > 0 {
        return Err(CodecError::InvalidArchive(
            "the file mixes RESTORE with commands an import replays".into(),
        ));
    }
    check_commands(&commands)?;
    Ok(ParsedImport {
        format: KeyExportFormat::Resp,
        meta: None,
        records: Vec::new(),
        commands,
        skipped: Vec::new(),
    })
}

fn text_import(bytes: &[u8]) -> Result<ParsedImport, CodecError> {
    let (commands, skipped) = command_lines_in(bytes);
    if commands.is_empty() {
        return Err(nothing_readable(&skipped).unwrap_or_else(no_command));
    }
    check_commands(&commands)?;
    Ok(ParsedImport {
        format: KeyExportFormat::Command,
        meta: None,
        records: Vec::new(),
        commands,
        skipped,
    })
}

/// The sentence a file gets when nothing in it could be read — naming the first
/// line that was wrong, so the fix is obvious rather than a count.
fn nothing_readable(skipped: &[SkippedRecord]) -> Option<CodecError> {
    skipped.first().map(|first| {
        CodecError::InvalidArchive(format!(
            "no record could be read: line {}: {}",
            first.line, first.reason
        ))
    })
}

fn no_command() -> CodecError {
    CodecError::InvalidArchive("no command in the file".into())
}

/// The key a replayed command names: every verb an import replays takes it
/// second. Lossy only for reporting — the command itself keeps its own bytes.
pub fn command_key(command: &[Vec<u8>]) -> Option<String> {
    command
        .get(1)
        .map(|key| String::from_utf8_lossy(key).into_owned())
}

/// Whether a command only sets an expiry, and so does not by itself put a key
/// in the database.
pub fn sets_expiry(command: &[Vec<u8>]) -> bool {
    is_verb(command, b"PEXPIRE") || is_verb(command, b"EXPIRE")
}

fn is_verb(command: &[Vec<u8>], name: &[u8]) -> bool {
    command
        .first()
        .is_some_and(|verb| verb.eq_ignore_ascii_case(name))
}

/// Refuse any command an import would not replay. A file carrying one is turned
/// away whole rather than half-executed: a `FLUSHALL` in the middle of an export
/// is not a line to skip over.
fn check_commands(commands: &[Vec<Vec<u8>>]) -> Result<(), CodecError> {
    for (number, command) in commands.iter().enumerate() {
        let position = number + 1;
        let Some(verb) = command.first() else {
            return Err(CodecError::InvalidArchive(format!(
                "command {position} is empty"
            )));
        };
        let name = String::from_utf8_lossy(verb).into_owned();
        let Some(least) = replayable_verb(verb) else {
            return Err(CodecError::InvalidArchive(format!(
                "the file holds a command an import does not replay: {name} (command {position})"
            )));
        };
        if command.len() < least {
            return Err(CodecError::InvalidArchive(format!(
                "command {position} ({name}) is missing its arguments"
            )));
        }
        if command[1].is_empty() {
            return Err(CodecError::InvalidArchive(format!(
                "command {position} ({name}) names no key"
            )));
        }
    }
    Ok(())
}

/// The verbs an import replays, and the least arguments each needs. Only writes
/// are listed: anything else — a `FLUSHALL`, a `CONFIG SET` — is not something a
/// key archive gets to ask of a server.
fn replayable_verb(verb: &[u8]) -> Option<usize> {
    let name = std::str::from_utf8(verb).ok()?.to_ascii_uppercase();
    match name.as_str() {
        "SET" => Some(3),
        "DEL" => Some(2),
        "HSET" => Some(4),
        "RPUSH" => Some(3),
        "SADD" => Some(3),
        "ZADD" => Some(4),
        "XADD" => Some(5),
        "EXPIRE" | "PEXPIRE" => Some(3),
        _ => None,
    }
}

/// Whether the first line opens like a command: a verb-shaped word at its head.
/// Only a hint for which reader to use — the verb itself is checked, and named,
/// once the whole file is read.
fn opens_like_a_command(bytes: &[u8]) -> bool {
    let Some(line) = bytes
        .split(|byte| *byte == b'\n')
        .map(|line| line.trim_ascii())
        .find(|line| !line.is_empty() && line.first() != Some(&b'#'))
    else {
        return false;
    };
    let verb = line
        .split(|byte| *byte == b' ' || *byte == b'\t')
        .next()
        .unwrap_or_default();
    (2..=16).contains(&verb.len()) && verb.iter().all(u8::is_ascii_alphabetic)
}

/// Command lines back as argument lists: the inverse of [`command_lines`].
/// Blank lines, comments and a byte-order mark are tolerated. A line that
/// cannot be split — an opening quote never closed — is stepped over and named
/// rather than ending the read.
///
/// The file is read as bytes: a value that is not text is still a value, and a
/// line naming a key with non-ASCII bytes is one an import can replay.
fn command_lines_in(bytes: &[u8]) -> (Vec<Vec<Vec<u8>>>, Vec<SkippedRecord>) {
    let mut commands = Vec::new();
    let mut skipped = Vec::new();
    for (number, line) in bytes.split(|byte| *byte == b'\n').enumerate() {
        let line = line.trim_ascii();
        if line.is_empty() || line.first() == Some(&b'#') {
            continue;
        }
        match split_command(line) {
            Ok(command) if command.is_empty() => {}
            Ok(command) => commands.push(command),
            Err(reason) => skipped.push(SkippedRecord {
                line: number + 1,
                reason,
            }),
        }
    }
    (commands, skipped)
}

/// One line as its arguments. A quoted operand takes spaces and the escapes
/// [`command_lines`] writes (`\"`, `\\`, `\$`, ``\` ``, `\n`, `\r`, `\t`,
/// `\xHH`); an unquoted one runs to the next space.
fn split_command(line: &[u8]) -> Result<Vec<Vec<u8>>, String> {
    let mut args: Vec<Vec<u8>> = Vec::new();
    let mut cursor = 0usize;
    while cursor < line.len() {
        if line[cursor] == b' ' || line[cursor] == b'\t' {
            cursor += 1;
            continue;
        }
        let mut arg = Vec::new();
        if line[cursor] == b'"' {
            cursor += 1;
            loop {
                let Some(&byte) = line.get(cursor) else {
                    return Err("an opening quote is never closed".into());
                };
                match byte {
                    b'"' => {
                        cursor += 1;
                        break;
                    }
                    b'\\' => {
                        let Some(&escaped) = line.get(cursor + 1) else {
                            return Err("a backslash ends the line".into());
                        };
                        cursor += 1;
                        match escaped {
                            b'n' => arg.push(b'\n'),
                            b'r' => arg.push(b'\r'),
                            b't' => arg.push(b'\t'),
                            b'x' => {
                                let pair = line
                                    .get(cursor + 1..cursor + 3)
                                    .ok_or_else(|| "a hex escape stops short".to_string())?;
                                let value = hex_byte(pair).ok_or_else(|| {
                                    format!("bad hex escape \\x{}", String::from_utf8_lossy(pair))
                                })?;
                                arg.push(value);
                                cursor += 2;
                            }
                            // Any other escape stands for the glyph it guards.
                            other => arg.push(other),
                        }
                        cursor += 1;
                    }
                    other => {
                        arg.push(other);
                        cursor += 1;
                    }
                }
            }
        } else {
            while cursor < line.len() && line[cursor] != b' ' && line[cursor] != b'\t' {
                arg.push(line[cursor]);
                cursor += 1;
            }
        }
        args.push(arg);
    }
    Ok(args)
}

/// The two hex digits of a `\xHH` escape, as the byte they spell.
fn hex_byte(pair: &[u8]) -> Option<u8> {
    let high = hex_digit(*pair.first()?)?;
    let low = hex_digit(*pair.get(1)?)?;
    Some(high << 4 | low)
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Commands out of a RESP2 stream of arrays of bulk strings — exactly what this
/// module writes. A file that stops being one is refused at the byte it stopped
/// at, rather than read as whatever came next.
fn read_resp_commands(bytes: &[u8]) -> Result<Vec<Vec<Vec<u8>>>, CodecError> {
    let mut cursor = 0usize;
    let mut commands = Vec::new();
    loop {
        while bytes.get(cursor).is_some_and(u8::is_ascii_whitespace) {
            cursor += 1;
        }
        if cursor >= bytes.len() {
            break;
        }
        if bytes[cursor] != b'*' {
            return Err(stray(cursor));
        }
        cursor += 1;
        let count = resp_count(bytes, &mut cursor)?;
        // Every argument takes at least four bytes of framing, so a count
        // larger than what is left is a lie worth refusing before allocating.
        if count == 0 || count > (bytes.len() - cursor) / 4 {
            return Err(stray(cursor));
        }
        let mut command = Vec::with_capacity(count.min(64));
        for _ in 0..count {
            if bytes.get(cursor) != Some(&b'$') {
                return Err(stray(cursor));
            }
            cursor += 1;
            let length = resp_count(bytes, &mut cursor)?;
            let Some(end) = cursor.checked_add(length) else {
                return Err(stray(cursor));
            };
            let Some(tail) = end.checked_add(2).and_then(|stop| bytes.get(end..stop)) else {
                return Err(stray(cursor));
            };
            if tail != b"\r\n" {
                return Err(stray(cursor));
            }
            command.push(bytes[cursor..end].to_vec());
            cursor = end + 2;
        }
        commands.push(command);
    }
    Ok(commands)
}

/// A decimal number ending in CRLF: the count of an array, or the length of a
/// bulk string.
fn resp_count(bytes: &[u8], cursor: &mut usize) -> Result<usize, CodecError> {
    let start = *cursor;
    while bytes.get(*cursor).is_some_and(u8::is_ascii_digit) {
        *cursor += 1;
    }
    let rest = bytes.get(*cursor..*cursor + 2);
    if *cursor == start || rest != Some(b"\r\n".as_slice()) {
        return Err(stray(start));
    }
    let digits = std::str::from_utf8(&bytes[start..*cursor]).unwrap_or_default();
    *cursor += 2;
    digits.parse().map_err(|_| stray(start))
}

fn stray(offset: usize) -> CodecError {
    CodecError::InvalidArchive(format!(
        "the file stops being a RESP stream at byte {offset}"
    ))
}

/// A `RESTORE` command read as the record it restores. The payload is opaque,
/// so the type is left unnamed — `RESTORE` works it out from the payload.
fn dump_record(command: &[Vec<u8>]) -> Result<KeyRecord, CodecError> {
    if command.len() < 4 {
        return Err(CodecError::InvalidArchive(
            "a RESTORE command carries no payload".into(),
        ));
    }
    let key = std::str::from_utf8(&command[1]).map_err(|_| {
        CodecError::InvalidArchive("a RESTORE command names a key that is not text".into())
    })?;
    if key.is_empty() {
        return Err(CodecError::InvalidArchive(
            "a RESTORE command names no key".into(),
        ));
    }
    let ttl_ms = std::str::from_utf8(&command[2])
        .ok()
        .and_then(|raw| raw.trim().parse::<i64>().ok())
        .ok_or_else(|| CodecError::InvalidArchive(format!("RESTORE {key} carries no ttl")))?;
    // An absolute expiry is a moment on the clock, not the life left in a key;
    // replaying it as one would keep the key for as long as since the epoch.
    if command[4..]
        .iter()
        .any(|flag| flag.eq_ignore_ascii_case(b"ABSTTL"))
    {
        return Err(CodecError::InvalidArchive(format!(
            "RESTORE {key} is stamped with an absolute expiry, which an import does not carry"
        )));
    }
    Ok(KeyRecord {
        key: key.to_string(),
        key_type: String::new(),
        ttl_ms: ttl_ms.max(0),
        payload: command[3].clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(payload: &[u8]) -> KeyRecord {
        KeyRecord {
            key: "demo:777".into(),
            key_type: "string".into(),
            ttl_ms: 0,
            payload: payload.to_vec(),
        }
    }

    #[test]
    fn wire_names_and_extensions_are_stable() {
        assert_eq!(
            KeyExportFormat::from_wire("DUMP"),
            Some(KeyExportFormat::Dump)
        );
        assert_eq!(
            KeyExportFormat::from_wire("resp"),
            Some(KeyExportFormat::Resp)
        );
        assert_eq!(
            KeyExportFormat::from_wire("command"),
            Some(KeyExportFormat::Command)
        );
        assert_eq!(KeyExportFormat::from_wire("other"), None);
        assert_eq!(KeyExportFormat::Dump.extension(), "dump.resp");
        assert_eq!(KeyExportFormat::Resp.extension(), "resp");
        assert_eq!(KeyExportFormat::Command.extension(), "redis");
        assert_eq!(KeyExportFormat::Resp.as_wire(), "resp");
    }

    #[test]
    fn dump_writes_a_restore_command_with_the_raw_payload() {
        let bytes = restore_command(&record(&[0, 1, 2]));
        let mut expected = b"*5\r\n$7\r\nRESTORE\r\n$8\r\ndemo:777\r\n$1\r\n0\r\n$3\r\n".to_vec();
        expected.extend_from_slice(&[0, 1, 2]);
        expected.extend_from_slice(b"\r\n$7\r\nREPLACE\r\n");
        assert_eq!(bytes, expected);
    }

    #[test]
    fn resp_writes_a_set_command() {
        let bytes = resp_commands(&commands_for(
            &record(&[]),
            &ValueBundle::String(b"hello".to_vec()),
        ));
        assert_eq!(
            bytes,
            b"*3\r\n$3\r\nSET\r\n$8\r\ndemo:777\r\n$5\r\nhello\r\n"
        );
    }

    #[test]
    fn command_writes_shell_ready_lines() {
        let bytes = command_lines(&commands_for(
            &record(&[]),
            &ValueBundle::String(b"a \"b\" $c".to_vec()),
        ));
        assert_eq!(bytes, b"SET \"demo:777\" \"a \\\"b\\\" \\$c\"\n");
    }

    #[test]
    fn a_collection_is_cleared_and_keeps_its_ttl() {
        let mut item = record(&[]);
        item.ttl_ms = 1_500;
        let bytes = command_lines(&commands_for(
            &item,
            &ValueBundle::List(vec![b"one".to_vec(), b"two".to_vec()]),
        ));
        assert_eq!(
            bytes,
            b"DEL \"demo:777\"\nRPUSH \"demo:777\" \"one\" \"two\"\nPEXPIRE \"demo:777\" \"1500\"\n"
        );
    }

    /// One key through a writer, exactly as an export would leave it.
    fn written(format: KeyExportFormat, item: &KeyRecord, bundle: &ValueBundle) -> Vec<u8> {
        let mut writer = KeyExportWriter::new(format, ArchiveMeta::default());
        let mut bytes = writer.prologue().expect("prologue");
        bytes.extend(writer.append(item, Some(bundle)).expect("record"));
        bytes.extend(writer.epilogue());
        bytes
    }

    #[test]
    fn a_dump_file_reads_back_as_the_records_it_restores() {
        let mut item = record(&[0x00, 0xb1, 0xff]);
        item.ttl_ms = 1_500;
        let bytes = written(
            KeyExportFormat::Dump,
            &item,
            &ValueBundle::String(b"ignored".to_vec()),
        );
        let parsed = parse_import(&bytes).expect("dump read back");
        assert_eq!(parsed.format, KeyExportFormat::Dump);
        assert_eq!(parsed.records.len(), 1);
        assert_eq!(parsed.records[0].key, "demo:777");
        assert_eq!(parsed.records[0].payload, vec![0x00, 0xb1, 0xff]);
        assert_eq!(parsed.records[0].ttl_ms, 1_500);
        assert_eq!(parsed.keys(), 1);
    }

    #[test]
    fn a_resp_file_reads_back_as_the_commands_it_carries() {
        let bundle = ValueBundle::String(b"hello".to_vec());
        let bytes = written(KeyExportFormat::Resp, &record(&[]), &bundle);
        let parsed = parse_import(&bytes).expect("resp read back");
        assert_eq!(parsed.format, KeyExportFormat::Resp);
        assert_eq!(parsed.records, Vec::new());
        assert_eq!(
            parsed.commands,
            vec![vec![
                b"SET".to_vec(),
                b"demo:777".to_vec(),
                b"hello".to_vec(),
            ]]
        );
    }

    #[test]
    fn command_lines_come_back_argument_for_argument() {
        // Every escape the writer uses, plus a comma: the value must not be read
        // back as a CSV row, and a quoted newline must stay in the operand.
        let value = b"say \"hi\" \\ $c `d`\n\ttab,comma\x01".to_vec();
        let bundle = ValueBundle::String(value.clone());
        let expected = commands_for(&record(&[]), &bundle);
        let bytes = written(KeyExportFormat::Command, &record(&[]), &bundle);
        let parsed = parse_import(&bytes).expect("command read back");
        assert_eq!(parsed.format, KeyExportFormat::Command);
        assert_eq!(parsed.commands, expected);
        assert_eq!(parsed.keys(), 1);
    }

    #[test]
    fn a_binary_value_is_escaped_so_the_file_stays_text() {
        // A value that is not UTF-8: written raw it would make the whole file
        // unreadable as text, which is what stopped such a file from importing.
        // Every byte outside ASCII is escaped instead.
        let bundle = ValueBundle::String(vec![0xff, 0x80, 0x00, b'A', 0xe4]);
        let expected = commands_for(&record(&[]), &bundle);
        let bytes = written(KeyExportFormat::Command, &record(&[]), &bundle);
        assert!(std::str::from_utf8(&bytes).is_ok(), "the file is text");
        let parsed = parse_import(&bytes).expect("command read back");
        assert_eq!(parsed.format, KeyExportFormat::Command);
        assert_eq!(parsed.commands, expected);
    }

    #[test]
    fn a_command_file_that_was_not_written_as_utf8_still_reads() {
        // An older export wrote bytes as they were, and another client may hand
        // over a file in a local encoding. The reader takes either, byte for
        // byte, rather than turning the file away.
        let parsed = parse_import(b"SET \"a\" \"\xd6\xd0\xce\xc4\"\n").expect("read as bytes");
        assert_eq!(parsed.format, KeyExportFormat::Command);
        assert_eq!(
            parsed.commands,
            vec![vec![
                b"SET".to_vec(),
                b"a".to_vec(),
                vec![0xd6, 0xd0, 0xce, 0xc4],
            ]]
        );
    }

    #[test]
    fn a_text_value_keeps_its_glyphs() {
        let bundle = ValueBundle::String("中文值".as_bytes().to_vec());
        let bytes = written(KeyExportFormat::Command, &record(&[]), &bundle);
        assert_eq!(bytes, "SET \"demo:777\" \"中文值\"\n".as_bytes());
        let parsed = parse_import(&bytes).expect("command read back");
        assert_eq!(
            parsed.commands,
            vec![vec![
                b"SET".to_vec(),
                b"demo:777".to_vec(),
                "中文值".as_bytes().to_vec(),
            ]]
        );
    }

    #[test]
    fn a_stream_key_counts_once_however_many_commands_it_takes() {
        let text = "DEL \"a\"\nRPUSH \"a\" \"1\" \"2\"\nPEXPIRE \"a\" \"5\"\n\nSET \"b\" \"3\"\n";
        let parsed = parse_import(text.as_bytes()).expect("commands");
        assert_eq!(parsed.commands.len(), 4, "blank lines are not commands");
        assert_eq!(parsed.keys(), 2);
        assert!(sets_expiry(&parsed.commands[2]));
        assert!(!sets_expiry(&parsed.commands[1]));
        assert_eq!(command_key(&parsed.commands[1]).as_deref(), Some("a"));
    }

    #[test]
    fn a_command_an_import_does_not_replay_turns_the_file_away_whole() {
        let error = parse_import(b"FLUSHALL\n").expect_err("refused");
        assert!(error.to_string().contains("FLUSHALL"), "{error}");

        let error =
            parse_import(b"SET \"a\" \"1\"\nCONFIG SET maxmemory 0\n").expect_err("refused");
        assert!(error.to_string().contains("CONFIG"), "{error}");
    }

    #[test]
    fn a_dump_that_mixes_restore_with_writes_is_refused() {
        let mut bytes = written(
            KeyExportFormat::Dump,
            &record(&[]),
            &ValueBundle::String(b"x".to_vec()),
        );
        bytes.extend(restore_command(&record(&[])));
        // One frame of each kind: a file is a dump or a command stream, never
        // both, so this is turned away rather than half-replayed.
        bytes.extend(resp_array(&[b"SET".to_vec(), b"a".to_vec(), b"b".to_vec()]));
        let error = parse_import(&bytes).expect_err("refused");
        assert!(error.to_string().contains("mixes RESTORE"), "{error}");
    }

    #[test]
    fn a_restore_command_without_a_payload_is_refused() {
        let error =
            parse_import(b"*3\r\n$7\r\nRESTORE\r\n$1\r\na\r\n$1\r\n0\r\n").expect_err("refused");
        assert!(error.to_string().contains("carries no payload"), "{error}");
    }

    #[test]
    fn a_mangled_restore_is_stepped_over_and_the_others_read() {
        let mut bytes = resp_array(&[b"RESTORE".to_vec(), b"a".to_vec(), b"0".to_vec()]);
        bytes.extend(restore_command(&record(b"ok")));
        let parsed = parse_import(&bytes).expect("the sound record reads");
        assert_eq!(parsed.records.len(), 1);
        assert_eq!(parsed.records[0].key, "demo:777");
        assert_eq!(parsed.skipped.len(), 1);
        assert_eq!(parsed.skipped[0].line, 1);
        assert!(parsed.skipped[0].reason.contains("carries no payload"));
    }

    #[test]
    fn a_command_line_that_never_closes_its_quote_is_stepped_over() {
        let parsed =
            parse_import(b"SET \"a\" \"unclosed\nSET \"b\" \"2\"\n").expect("the sound line reads");
        assert_eq!(parsed.format, KeyExportFormat::Command);
        assert_eq!(
            parsed.commands,
            vec![vec![b"SET".to_vec(), b"b".to_vec(), b"2".to_vec()]]
        );
        assert_eq!(parsed.skipped.len(), 1);
        assert_eq!(parsed.skipped[0].line, 1);
    }

    #[test]
    fn an_absolute_expiry_is_not_read_as_a_life_left() {
        let command = [
            b"RESTORE".to_vec(),
            b"a".to_vec(),
            b"1700000000000".to_vec(),
            vec![0x00],
            b"ABSTTL".to_vec(),
        ];
        let error = dump_record(&command).expect_err("refused");
        assert!(error.to_string().contains("absolute expiry"), "{error}");
    }

    #[test]
    fn a_broken_resp_stream_names_the_byte_it_stopped_at() {
        let error = parse_import(b"*2\r\n$3\r\nSET\r\n$1\r\na").expect_err("refused");
        assert!(error.to_string().contains("RESP stream at byte"), "{error}");
    }
}
