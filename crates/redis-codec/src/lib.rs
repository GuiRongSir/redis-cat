//! Binary-safe formatting helpers used by value editors and import/export.

pub mod archive;
pub mod decode;
pub mod key_export;
pub use archive::{
    ArchiveFormat, ArchiveMeta, ArchiveWriter, FORMAT_TAG, KeyRecord, ParsedArchive, SkippedRecord,
    parse_archive, to_archive,
};
pub use decode::{DecoderId, decode, encode, run_program};
pub use key_export::{
    KeyExportFormat, KeyExportWriter, ParsedImport, command_key, parse_import, sets_expiry,
};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CodecError {
    #[error("invalid hex input: {0}")]
    InvalidHex(String),
    #[error("invalid base64 input: {0}")]
    InvalidBase64(String),
    #[error("invalid key archive: {0}")]
    InvalidArchive(String),
    #[error("decode failed: {0}")]
    DecodeFailed(String),
    #[error("encode failed: {0}")]
    EncodeFailed(String),
    #[error("unsupported operation: {0}")]
    Unsupported(String),
    #[error("external program failed: {0}")]
    ExternalDecoder(String),
    #[error("io error: {0}")]
    Io(String),
}

impl From<std::io::Error> for CodecError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum DisplayFormat {
    #[default]
    Utf8,
    Hex,
    Base64,
}

impl DisplayFormat {
    pub fn from_wire(value: &str) -> Self {
        match value.to_ascii_lowercase().as_str() {
            "hex" => Self::Hex,
            "base64" => Self::Base64,
            _ => Self::Utf8,
        }
    }

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Utf8 => "utf8",
            Self::Hex => "hex",
            Self::Base64 => "base64",
        }
    }
}

pub fn to_hex(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(output, "{byte:02x}");
    }
    output
}

pub fn from_hex(input: &str) -> Result<Vec<u8>, CodecError> {
    let mut normalized = input.trim();
    if let Some(stripped) = normalized.strip_prefix("0x") {
        normalized = stripped;
    }
    let digits: Vec<char> = normalized
        .chars()
        .filter(|character| !character.is_whitespace() && *character != ':' && *character != '-')
        .collect();
    if !digits.len().is_multiple_of(2) {
        return Err(CodecError::InvalidHex(
            "hex input must contain an even number of digits".into(),
        ));
    }

    let mut bytes = Vec::with_capacity(digits.len() / 2);
    for pair in digits.chunks(2) {
        let value = format!("{}{}", pair[0], pair[1]);
        let byte = u8::from_str_radix(&value, 16)
            .map_err(|_| CodecError::InvalidHex(format!("bad byte: {value}")))?;
        bytes.push(byte);
    }
    Ok(bytes)
}

pub fn to_base64(bytes: &[u8]) -> String {
    BASE64.encode(bytes)
}

pub fn from_base64(input: &str) -> Result<Vec<u8>, CodecError> {
    BASE64
        .decode(input.trim())
        .map_err(|error| CodecError::InvalidBase64(error.to_string()))
}

pub fn decode_display(bytes: &[u8], format: DisplayFormat) -> String {
    match format {
        DisplayFormat::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
        DisplayFormat::Hex => to_hex(bytes),
        DisplayFormat::Base64 => to_base64(bytes),
    }
}

pub fn is_probably_utf8(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes).is_ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Compression {
    Gzip,
    Zstd,
    Lz4,
    Snappy,
}

/// Detect common compression containers without decompressing the payload.
pub fn detect_compression(bytes: &[u8]) -> Option<Compression> {
    if bytes.starts_with(&[0x1f, 0x8b]) {
        return Some(Compression::Gzip);
    }
    if bytes.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
        return Some(Compression::Zstd);
    }
    if bytes.starts_with(&[0x04, 0x22, 0x4d, 0x18]) {
        return Some(Compression::Lz4);
    }
    if bytes.starts_with(&[0xff, 0x06, 0x00, 0x00, b's', b'N', b'a', b'P', b'p', b'Y']) {
        return Some(Compression::Snappy);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trips_and_ignores_separators() {
        let bytes = [0x00, 0x0f, 0xde, 0xad];
        let encoded = to_hex(&bytes);
        assert_eq!(encoded, "000fdead");
        assert_eq!(from_hex("00 0f:de-ad").unwrap(), bytes);
        assert_eq!(from_hex("0x000fdead").unwrap(), bytes);
    }

    #[test]
    fn odd_hex_is_rejected() {
        assert!(matches!(from_hex("abc"), Err(CodecError::InvalidHex(_))));
    }

    #[test]
    fn base64_round_trips() {
        let bytes = b"redis \x00 client";
        let encoded = to_base64(bytes);
        assert_eq!(from_base64(&encoded).unwrap(), bytes);
    }

    #[test]
    fn display_formats_are_stable() {
        assert_eq!(decode_display(b"hello", DisplayFormat::Utf8), "hello");
        assert_eq!(decode_display(b"hi", DisplayFormat::Hex), "6869");
        assert_eq!(decode_display(b"hi", DisplayFormat::Base64), "aGk=");
    }

    #[test]
    fn compression_magic_is_detected() {
        assert_eq!(
            detect_compression(&[0x1f, 0x8b, 0x08]),
            Some(Compression::Gzip)
        );
        assert_eq!(
            detect_compression(&[0x28, 0xb5, 0x2f, 0xfd]),
            Some(Compression::Zstd)
        );
        assert_eq!(detect_compression(b"plain"), None);
    }
}
