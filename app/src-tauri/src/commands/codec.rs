//! Value decoder pipeline: turn a key's raw bytes into readable text.
//!
//! The frontend drives this with one decoder per call and a batch of base64
//! payloads (a page of list items, a hash's values, a single string window).
//! Results come back positionally, one per input, so a payload that refuses to
//! decode — not actually gzip, malformed base64, an external program that fails —
//! errors on its own instead of sinking the whole page.
//!
//! A `decoder` id is either a built-in name (`none`, `gzip`, …) resolved straight
//! in `redis-codec`, or the id of a user-defined decoder, which is looked up in
//! SQLite and run as an external program through the base64/`{VALUE}` protocol.

use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use redis_codec::DecoderId;
use rediscat_sdk::{CodecDecodeItem, CodecDecodeResponse, ErrorCode, IpcError};
use tauri::State;

use super::connection::{run_blocking, storage_error};
use crate::state::AppState;
use crate::storage::sqlite::{CustomDecoder, ProfileStore};

/// How to turn one payload's bytes back into text: a built-in algorithm, or an
/// external program resolved from the decoder registry.
enum Plan {
    Builtin(DecoderId),
    External { path: String, args: Vec<String> },
}

#[tauri::command]
pub async fn codec_decode_many(
    state: State<'_, AppState>,
    decoder: String,
    items_b64: Vec<String>,
) -> Result<CodecDecodeResponse, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    // Built-in decode is cheap, but a custom decoder spawns a process, so the
    // whole batch runs off the async runtime to keep the UI thread free.
    run_blocking(move || {
        let plan = resolve_decoder(&profiles, &decoder)?;
        let results = items_b64
            .into_iter()
            .map(|item| decode_one(&plan, &item))
            .collect();
        Ok(CodecDecodeResponse { results })
    })
    .await
}

fn resolve_decoder(profiles: &ProfileStore, id: &str) -> Result<Plan, IpcError> {
    if let Some(builtin) = DecoderId::from_wire(id) {
        return Ok(Plan::Builtin(builtin));
    }
    let custom = custom_decoder(profiles, id)?;
    Ok(Plan::External {
        path: custom.decode_path,
        args: custom.decode_args,
    })
}

/// The program that packs edited text back into the decoder's own form. It is
/// the same registry entry read the other way round, so a custom decoder that
/// only decodes has no encoder and says so here.
fn resolve_encoder(profiles: &ProfileStore, id: &str) -> Result<Plan, IpcError> {
    if let Some(builtin) = DecoderId::from_wire(id) {
        return Ok(Plan::Builtin(builtin));
    }
    let custom = custom_decoder(profiles, id)?;
    if custom.encode_path.trim().is_empty() {
        return Err(IpcError::new(
            ErrorCode::Unsupported,
            format!(
                "decoder '{}' has no encode program, so its text cannot be written back",
                custom.name
            ),
        ));
    }
    Ok(Plan::External {
        path: custom.encode_path,
        args: custom.encode_args,
    })
}

fn custom_decoder(profiles: &ProfileStore, id: &str) -> Result<CustomDecoder, IpcError> {
    profiles
        .get_decoder(id)
        .map_err(storage_error)?
        .ok_or_else(|| {
            IpcError::new(
                ErrorCode::Unsupported,
                format!("unknown decoder '{id}'; add custom decoders in settings"),
            )
        })
}

/// Pack edited text back into the bytes the decoder would have produced.
///
/// The panel edits the readable form, so saving needs the inverse of `decode`:
/// the text is encoded and the caller writes the returned base64 through
/// `ValueWriteOp::SetBinary`. Serialisers (msgpack, pickle) have no inverse and
/// answer with an unsupported error.
#[tauri::command]
pub async fn codec_encode(
    state: State<'_, AppState>,
    decoder: String,
    text: String,
) -> Result<String, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || {
        let plan = resolve_encoder(&profiles, &decoder)?;
        let encoded = match &plan {
            Plan::Builtin(id) => redis_codec::encode(*id, text.as_bytes()),
            Plan::External { path, args } => redis_codec::run_program(path, args, text.as_bytes()),
        };
        match encoded {
            Ok(bytes) => Ok(BASE64.encode(&bytes)),
            Err(error) => Err(IpcError::new(
                ErrorCode::Unsupported,
                format!("encode: {error}"),
            )),
        }
    })
    .await
}

fn decode_one(plan: &Plan, item_b64: &str) -> CodecDecodeItem {
    let raw = match BASE64.decode(item_b64.trim()) {
        Ok(raw) => raw,
        Err(error) => return CodecDecodeItem::failed(format!("invalid base64: {error}")),
    };
    let decoded = match plan {
        Plan::Builtin(id) => redis_codec::decode(*id, &raw),
        Plan::External { path, args } => redis_codec::run_program(path, args, &raw),
    };
    match decoded {
        Ok(bytes) => CodecDecodeItem::decoded(BASE64.encode(&bytes)),
        Err(error) => CodecDecodeItem::failed(format!("decode: {error}")),
    }
}
