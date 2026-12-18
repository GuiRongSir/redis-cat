//! Built-in value decoders: raw bytes in, readable bytes out.
//!
//! Every Redis value is a byte string, and applications pack those bytes with a
//! serializer or a compressor before they land in the key. A decoder undoes one
//! such step so the viewer can show the payload a human wrote, not the bytes
//! Redis stored. The pipeline is `raw bytes → decoder → text → viewer`, and this
//! module owns only the middle step: it turns bytes into bytes, leaving the
//! frontend viewer to format the resulting text.
//!
//! `None` passes bytes through untouched, which is what the frontend uses when
//! the user picks no decoder, so no IPC round trip is wasted.

use std::io::{ErrorKind, Read, Write};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use flate2::read::{DeflateDecoder, GzDecoder};
use flate2::write::{DeflateEncoder, GzEncoder};
use serde_json::Value;

use crate::{CodecError, from_base64, to_base64};

/// A built-in byte→bytes decoder the viewer can offer for any value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecoderId {
    None,
    Base64,
    Gzip,
    Deflate,
    Zstd,
    Lz4,
    Brotli,
    Msgpack,
    Pickle,
}

impl DecoderId {
    /// Stable wire ids, the same strings the frontend and the command carry.
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Base64 => "base64",
            Self::Gzip => "gzip",
            Self::Deflate => "deflate",
            Self::Zstd => "zstd",
            Self::Lz4 => "lz4",
            Self::Brotli => "brotli",
            Self::Msgpack => "msgpack",
            Self::Pickle => "pickle",
        }
    }

    pub fn from_wire(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().as_str() {
            "none" => Some(Self::None),
            "base64" => Some(Self::Base64),
            "gzip" => Some(Self::Gzip),
            "deflate" => Some(Self::Deflate),
            "zstd" => Some(Self::Zstd),
            "lz4" => Some(Self::Lz4),
            "brotli" => Some(Self::Brotli),
            "msgpack" => Some(Self::Msgpack),
            "pickle" => Some(Self::Pickle),
            _ => None,
        }
    }
}

/// Decode `bytes` with the given built-in decoder, returning readable bytes.
///
/// Msgpack and Pickle are serialisers, not transports, so their decode output is
/// the value re-serialised as pretty JSON — a text form the viewer understands —
/// rather than the raw struct bytes.
pub fn decode(decoder: DecoderId, bytes: &[u8]) -> Result<Vec<u8>, CodecError> {
    match decoder {
        DecoderId::None => Ok(bytes.to_vec()),
        DecoderId::Base64 => decode_base64(bytes),
        DecoderId::Gzip => {
            let mut out = Vec::new();
            GzDecoder::new(bytes)
                .read_to_end(&mut out)
                .map_err(|error| CodecError::DecodeFailed(format!("gzip: {error}")))?;
            Ok(out)
        }
        DecoderId::Deflate => {
            let mut out = Vec::new();
            DeflateDecoder::new(bytes)
                .read_to_end(&mut out)
                .map_err(|error| CodecError::DecodeFailed(format!("deflate: {error}")))?;
            Ok(out)
        }
        DecoderId::Zstd => {
            let mut decoder = ruzstd::decoding::StreamingDecoder::new(bytes)
                .map_err(|error| CodecError::DecodeFailed(format!("zstd: {error}")))?;
            let mut out = Vec::new();
            decoder
                .read_to_end(&mut out)
                .map_err(|error| CodecError::DecodeFailed(format!("zstd: {error}")))?;
            Ok(out)
        }
        DecoderId::Lz4 => {
            let mut out = Vec::new();
            lz4_flex::frame::FrameDecoder::new(bytes)
                .read_to_end(&mut out)
                .map_err(|error| CodecError::DecodeFailed(format!("lz4: {error}")))?;
            Ok(out)
        }
        DecoderId::Brotli => {
            let mut out = Vec::new();
            brotli::Decompressor::new(bytes, 4096)
                .read_to_end(&mut out)
                .map_err(|error| CodecError::DecodeFailed(format!("brotli: {error}")))?;
            Ok(out)
        }
        DecoderId::Msgpack => rmp_serde::from_slice::<Value>(bytes)
            .map(|value| serde_json::to_vec_pretty(&value).unwrap_or_default())
            .map_err(|error| CodecError::DecodeFailed(format!("msgpack: {error}"))),
        DecoderId::Pickle => {
            serde_pickle::from_slice::<Value>(bytes, serde_pickle::DeOptions::new())
                .map(|value| serde_json::to_vec_pretty(&value).unwrap_or_default())
                .map_err(|error| CodecError::DecodeFailed(format!("pickle: {error}")))
        }
    }
}

/// Re-encode readable bytes back to the stored form. Only the lossless
/// byte→byte containers round-trip; Msgpack and Pickle decode into JSON for
/// display and have no text→struct encoder here, so they report `Unsupported`.
pub fn encode(decoder: DecoderId, bytes: &[u8]) -> Result<Vec<u8>, CodecError> {
    match decoder {
        DecoderId::None => Ok(bytes.to_vec()),
        DecoderId::Base64 => Ok(to_base64(bytes).into_bytes()),
        DecoderId::Gzip => {
            let mut enc = GzEncoder::new(Vec::new(), flate2::Compression::default());
            enc.write_all(bytes)?;
            enc.finish()
                .map_err(|error| CodecError::EncodeFailed(format!("gzip: {error}")))
        }
        DecoderId::Deflate => {
            let mut enc = DeflateEncoder::new(Vec::new(), flate2::Compression::default());
            enc.write_all(bytes)?;
            enc.finish()
                .map_err(|error| CodecError::EncodeFailed(format!("deflate: {error}")))
        }
        DecoderId::Zstd => Ok(ruzstd::encoding::compress_to_vec(
            bytes,
            ruzstd::encoding::CompressionLevel::Fastest,
        )),
        DecoderId::Lz4 => {
            let mut enc = lz4_flex::frame::FrameEncoder::new(Vec::new());
            enc.write_all(bytes)?;
            enc.finish()
                .map_err(|error| CodecError::EncodeFailed(format!("lz4: {error}")))
        }
        DecoderId::Brotli => {
            let mut out = Vec::new();
            brotli::CompressorReader::new(bytes, 4096, 4, 22)
                .read_to_end(&mut out)
                .map_err(|error| CodecError::EncodeFailed(format!("brotli: {error}")))?;
            Ok(out)
        }
        DecoderId::Msgpack | DecoderId::Pickle => Err(CodecError::Unsupported(
            "serialised format cannot be re-encoded from text".into(),
        )),
    }
}

fn decode_base64(bytes: &[u8]) -> Result<Vec<u8>, CodecError> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| CodecError::DecodeFailed("base64 input is not valid UTF-8".into()))?;
    from_base64(text)
}

/// Runs a user-defined decoder as an external program: base64 the payload,
/// substitute it for every `{VALUE}` in `args`, feed the base64 on stdin too,
/// then base64-decode the program's stdout. A reply beginning with `[RDM-ERROR]`
/// is the failure signal the custom-decoder protocol defines; everything after
/// it is the message shown to the user.
pub fn run_program(program: &str, args: &[String], input: &[u8]) -> Result<Vec<u8>, CodecError> {
    let payload = BASE64.encode(input);
    let substituted: Vec<String> = args
        .iter()
        .map(|arg| arg.replace("{VALUE}", &payload))
        .collect();

    let output = std::process::Command::new(program)
        .args(&substituted)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .map_err(|error| CodecError::ExternalDecoder(spawn_hint(program, &error)))?;
    // Write the payload to stdin and drop the handle so the child sees EOF, then
    // collect stdout. Programs that read the value from `{VALUE}` ignore stdin.
    let child = wait_with_stdin(output, payload.into_bytes())
        .map_err(|error| CodecError::ExternalDecoder(format!("{program}: {error}")))?;
    let status = child
        .wait_with_output()
        .map_err(|error| CodecError::ExternalDecoder(format!("{program}: {error}")))?;
    let stdout = String::from_utf8_lossy(&status.stdout).trim().to_string();

    if stdout.is_empty() && !status.status.success() {
        let code = status
            .status
            .code()
            .map(|code| code.to_string())
            .unwrap_or_else(|| "signal".into());
        return Err(CodecError::ExternalDecoder(format!(
            "{program} exited with status {code}"
        )));
    }
    if let Some(message) = stdout.strip_prefix("[RDM-ERROR]") {
        return Err(CodecError::ExternalDecoder(if message.trim().is_empty() {
            format!("{program} reported a decode error")
        } else {
            format!("{program}: {}", message.trim())
        }));
    }
    from_base64(&stdout)
}

/// Turns a failed spawn into guidance the user can act on. The common mistake
/// is putting a script (`…/decode.php`) in the program field instead of its
/// interpreter: the OS then refuses to exec a non-binary, which surfaces as
/// NotFound or PermissionDenied. Both mean "point the program at php/python3/sh
/// and move the script into the arguments", so we say exactly that.
fn spawn_hint(program: &str, error: &std::io::Error) -> String {
    let guidance = "enter the interpreter (e.g. php / python3 / sh) as the program and put the script path in the arguments";
    match error.kind() {
        ErrorKind::NotFound => format!("'{program}' was not found; {guidance} ({error})"),
        ErrorKind::PermissionDenied => {
            format!("'{program}' cannot be executed directly; {guidance} ({error})")
        }
        _ => format!("cannot start {program}: {error}"),
    }
}

/// Feeds `input` to the child's stdin without deadlocking on a large payload:
/// the caller has already spawned with piped stdin, so we take it, write in a
/// helper thread and rejoin. Returns the child for the caller to collect.
fn wait_with_stdin(
    mut child: std::process::Child,
    input: Vec<u8>,
) -> Result<std::process::Child, String> {
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "child has no stdin handle".to_string())?;
    let handle = std::thread::spawn(move || {
        let mut stdin = stdin;
        // A failed write means the child closed the pipe early; ignore it and
        // let the exit status surface the real problem.
        let _ = stdin.write_all(&input);
        let _ = stdin.flush();
    });
    handle
        .join()
        .map_err(|_| "stdin writer panicked".to_string())?;
    Ok(child)
}

#[cfg(test)]
mod tests {
    use super::{DecoderId, decode, encode, run_program};

    const SAMPLE: &[u8] = b"redis value that compresses a little: abababababababab";

    fn round_trip(decoder: DecoderId) {
        let packed = encode(decoder, SAMPLE).expect("encode");
        let back = decode(decoder, &packed).expect("decode");
        assert_eq!(back, SAMPLE, "{} round trip", decoder.as_wire());
    }

    #[test]
    fn none_passes_bytes_through() {
        assert_eq!(decode(DecoderId::None, SAMPLE).unwrap(), SAMPLE);
        assert_eq!(encode(DecoderId::None, SAMPLE).unwrap(), SAMPLE);
    }

    #[test]
    fn byte_level_containers_round_trip() {
        for decoder in [
            DecoderId::Base64,
            DecoderId::Gzip,
            DecoderId::Deflate,
            DecoderId::Zstd,
            DecoderId::Lz4,
            DecoderId::Brotli,
        ] {
            round_trip(decoder);
        }
    }

    #[test]
    fn wire_ids_round_trip() {
        for decoder in [
            DecoderId::None,
            DecoderId::Base64,
            DecoderId::Gzip,
            DecoderId::Deflate,
            DecoderId::Zstd,
            DecoderId::Lz4,
            DecoderId::Brotli,
            DecoderId::Msgpack,
            DecoderId::Pickle,
        ] {
            assert_eq!(DecoderId::from_wire(decoder.as_wire()), Some(decoder));
        }
        assert_eq!(DecoderId::from_wire("snappy"), None);
    }

    #[test]
    fn msgpack_decodes_to_json_text() {
        let value = serde_json::json!({ "name": "rediscat", "count": 3, "tags": ["a", "b"] });
        let packed = rmp_serde::to_vec(&value).expect("msgpack encode");
        let text = decode(DecoderId::Msgpack, &packed).expect("msgpack decode");
        let back: serde_json::Value = serde_json::from_slice(&text).expect("json parse");
        assert_eq!(back, value);
    }

    #[test]
    fn pickle_decodes_to_json_text() {
        let value = serde_json::json!({ "key": "value", "n": 7 });
        let packed =
            serde_pickle::to_vec(&value, serde_pickle::SerOptions::new()).expect("pickle encode");
        let text = decode(DecoderId::Pickle, &packed).expect("pickle decode");
        let back: serde_json::Value = serde_json::from_slice(&text).expect("json parse");
        assert_eq!(back, value);
    }

    #[test]
    fn garbage_is_not_gzip() {
        // A decoder fed the wrong format reports an error instead of panicking.
        assert!(decode(DecoderId::Gzip, b"plain text, definitely not gzip").is_err());
    }

    #[test]
    fn serialised_formats_refuse_to_encode() {
        assert!(encode(DecoderId::Msgpack, b"{}").is_err());
        assert!(encode(DecoderId::Pickle, b"{}").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn external_program_round_trips_through_base64() {
        // `echo <b64>` stands in for a decoder: it prints the base64 payload it
        // is handed at `{VALUE}`, which the runner decodes back to the original.
        let out = run_program("/bin/echo", &["{VALUE}".into()], SAMPLE).expect("run");
        assert_eq!(out, SAMPLE);
    }

    #[cfg(unix)]
    #[test]
    fn external_program_reports_rdm_error() {
        let message = "[RDM-ERROR] this decoder always fails";
        let error = run_program("/bin/echo", &[message.into()], SAMPLE)
            .expect_err("[RDM-ERROR] must surface as an error");
        assert!(
            error.to_string().contains("always fails"),
            "error should carry the program message, got {error}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn missing_external_program_is_reported() {
        let error = run_program("/definitely/not/a/real/program", &[], SAMPLE)
            .expect_err("spawn must fail");
        assert!(
            error.to_string().contains("was not found"),
            "a missing program should tell the user to use an interpreter, got {error}"
        );
    }
}
