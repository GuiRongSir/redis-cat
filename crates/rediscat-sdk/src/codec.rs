//! Wire contract for the value-decoder pipeline.
//!
//! Decoding turns a key's raw bytes into readable text (base64, gzip, msgpack,
//! …). This crate only carries the request/response DTOs; the algorithms live in
//! `redis-codec` so this crate stays free of the compression and serialization
//! dependencies and can be reused by the CLI and integration tests.

use serde::{Deserialize, Serialize};

/// Batched decode request: apply `decoder` to every base64 payload in `items_b64`.
///
/// `decoder` is either a built-in id (`none`, `base64`, `gzip`, `deflate`,
/// `zstd`, `lz4`, `brotli`, `msgpack`, `pickle`) or the id of a user-defined
/// decoder stored by the app. Results come back positionally in `results`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodecDecodeRequest {
    pub decoder: String,
    pub items_b64: Vec<String>,
}

/// One decoded payload. `ok` is true on success, when `decoded_b64` carries the
/// decoded bytes re-encoded as base64; on failure `error` names the reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodecDecodeItem {
    pub ok: bool,
    #[serde(default, rename = "decodedB64")]
    pub decoded_b64: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

impl CodecDecodeItem {
    pub fn decoded(decoded_b64: String) -> Self {
        Self {
            ok: true,
            decoded_b64: Some(decoded_b64),
            error: None,
        }
    }

    pub fn failed(error: String) -> Self {
        Self {
            ok: false,
            decoded_b64: None,
            error: Some(error),
        }
    }
}

/// Batched decode response, one item per request entry, in the same order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodecDecodeResponse {
    pub results: Vec<CodecDecodeItem>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_uses_camel_case_items() {
        let json = serde_json::to_string(&CodecDecodeRequest {
            decoder: "gzip".into(),
            items_b64: vec!["AAA".into()],
        })
        .expect("serialize");
        assert!(json.contains("\"itemsB64\""), "{json}");
    }

    #[test]
    fn item_decodes_legacy_shape_without_error_fields() {
        // The frontend may send back a stored item; a missing `error` must not
        // break deserialization.
        let item: CodecDecodeItem =
            serde_json::from_str(r#"{"ok":true,"decodedB64":"AAA"}"#).expect("decode");
        assert!(item.ok);
        assert_eq!(item.decoded_b64.as_deref(), Some("AAA"));
        assert_eq!(item.error, None);
    }
}
