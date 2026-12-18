//! Ed25519 verification of a license grant.
//!
//! The signature covers the canonical JSON of [`LicensePayload`] — its fields
//! in declaration order, no whitespace, UTF-8 bytes. The signing tool must use
//! the same encoding; the server API document pins this down for both sides.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use rediscat_sdk::{Edition, LicenseGrant, LicensePayload};
use ring::signature::{ED25519, UnparsedPublicKey};

use crate::error::LicenseError;

/// Raw Ed25519 public key, hex-free bytes so a wrong-length key fails to build
/// rather than failing at runtime. This is the public half only; the private
/// key lives in the offline signing tool and is never part of this crate.
const PUBLIC_KEY: &[u8; 32] = &[
    0xf7, 0x22, 0x10, 0x14, 0x7a, 0xf7, 0xb2, 0x2c, 0xc5, 0x2c, 0x5f, 0x55, 0xf5, 0x93, 0x84, 0x09,
    0x7b, 0xc3, 0xed, 0x22, 0x44, 0xc3, 0x3d, 0x8e, 0xcf, 0xc7, 0x71, 0x13, 0xf2, 0xa7, 0x3c, 0x01,
];

/// Base64 of the SPKI encoding of [`PUBLIC_KEY`], exposed for the signing tool
/// and the API document to cross-check against.
pub const PUBLIC_KEY_BASE64: &str = "MCowBQYDK2VwAyEA9yIQFHr3sizFLF9V9ZOECXvD7SJEwz2Oz8dxE/KnPAE=";

/// The exact bytes the signature is computed over.
fn canonical(payload: &LicensePayload) -> Result<Vec<u8>, LicenseError> {
    serde_json::to_vec(payload).map_err(|_| LicenseError::Malformed)
}

/// Verify a grant against the compiled-in public key, this device, and the
/// current time. `now` is supplied by the caller so tests are deterministic.
pub fn verify_grant_at(
    grant: &LicenseGrant,
    device_hash: &str,
    now: i64,
) -> Result<LicensePayload, LicenseError> {
    if !matches!(grant.payload.edition, Edition::Pro) {
        return Err(LicenseError::UnsupportedEdition);
    }
    let bytes = canonical(&grant.payload)?;
    let signature = BASE64
        .decode(grant.signature.as_bytes())
        .map_err(|_| LicenseError::BadSignature)?;
    let key = UnparsedPublicKey::new(&ED25519, PUBLIC_KEY);
    key.verify(&bytes, &signature)
        .map_err(|_| LicenseError::BadSignature)?;
    if grant.payload.device != device_hash {
        return Err(LicenseError::DeviceMismatch);
    }
    if grant.payload.expires_at > 0 && now >= grant.payload.expires_at {
        return Err(LicenseError::Expired);
    }
    Ok(grant.payload.clone())
}

/// Verify using the system clock.
pub fn verify_grant(
    grant: &LicenseGrant,
    device_hash: &str,
) -> Result<LicensePayload, LicenseError> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| LicenseError::Malformed)?
        .as_secs() as i64;
    verify_grant_at(grant, device_hash, now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rediscat_sdk::EditionCapabilities;

    fn payload() -> LicensePayload {
        LicensePayload {
            id: "code-1".into(),
            edition: Edition::Pro,
            capabilities: EditionCapabilities::full(),
            device: "device-a".into(),
            expires_at: 0,
            issued_at: 100,
            nonce: "n-1".into(),
        }
    }

    fn grant_with_signature(signature: &str) -> LicenseGrant {
        LicenseGrant {
            payload: payload(),
            signature: signature.into(),
        }
    }

    #[test]
    fn bad_base64_is_rejected() {
        assert_eq!(
            verify_grant_at(&grant_with_signature("not base64!"), "device-a", 101),
            Err(LicenseError::BadSignature)
        );
    }

    #[test]
    fn wrong_signature_is_rejected() {
        let bogus = BASE64.encode([0u8; 64]);
        assert_eq!(
            verify_grant_at(&grant_with_signature(&bogus), "device-a", 101),
            Err(LicenseError::BadSignature)
        );
    }

    #[test]
    fn device_mismatch_is_rejected_before_time() {
        let bogus = BASE64.encode([0u8; 64]);
        let mut grant = grant_with_signature(&bogus);
        grant.payload.device = "other".into();
        // Signature is checked first, so this still reports a bad signature.
        assert_eq!(
            verify_grant_at(&grant, "device-a", 101),
            Err(LicenseError::BadSignature)
        );
    }

    #[test]
    fn basic_edition_is_not_a_grant() {
        let mut grant = grant_with_signature("");
        grant.payload.edition = Edition::Basic;
        assert_eq!(
            verify_grant_at(&grant, "device-a", 101),
            Err(LicenseError::UnsupportedEdition)
        );
    }

    #[test]
    fn public_key_constant_has_the_expected_length() {
        assert_eq!(PUBLIC_KEY.len(), 32);
        assert!(!PUBLIC_KEY_BASE64.is_empty());
    }

    #[test]
    fn signature_from_the_offline_signer_is_accepted() {
        // Produced by private/signer with the key whose public half is compiled
        // in above. Pins the canonical JSON contract across both sides.
        let grant: LicenseGrant = serde_json::from_str(
            r#"{
                "payload": {
                    "id": "LC-TEST-0001",
                    "edition": "pro",
                    "capabilities": {
                        "importExport": true,
                        "multiTab": true,
                        "customUi": true,
                        "batch": true,
                        "batchManagement": true,
                        "resultExport": true,
                        "connectionImport": true,
                        "versionHistory": true
                    },
                    "device": "test-device",
                    "expiresAt": 0,
                    "issuedAt": 1795585938,
                    "nonce": "6a0076c1-87f9-4afc-b729-747616ac8431"
                },
                "signature": "aQN77wkvzDev8E+MI7JhFXImDwVUQiQZyd3eRXk773psVP0cRuZoj9Z0ma9tPBAXab/84get/LF/dg1CKabSCA=="
            }"#,
        )
        .unwrap();
        assert_eq!(
            verify_grant_at(&grant, "test-device", 1795585939),
            Ok(grant.payload.clone())
        );
        assert_eq!(
            verify_grant_at(&grant, "other-device", 1795585939),
            Err(LicenseError::DeviceMismatch)
        );
    }
}
