//! In-memory edition state derived from a verified grant.

use rediscat_sdk::{
    Edition, EditionCapabilities, EditionCapability, EditionLimits, LicenseInfo, LicensePayload,
};

use crate::error::LicenseError;

/// The authoritative view of the client's edition. Built only from a verified
/// payload, so UI and command gating read the same capabilities.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LicenseState {
    info: LicenseInfo,
    has_grant: bool,
}

impl LicenseState {
    /// A client with no accepted grant: basic edition, every premium gate shut.
    pub fn basic(device_hash: String) -> Self {
        Self {
            info: LicenseInfo::basic(device_hash),
            has_grant: false,
        }
    }

    /// Build state from a payload whose signature and device were already
    /// verified by `verify_grant`.
    pub fn from_payload(
        payload: &LicensePayload,
        device_hash: &str,
        last_checked_at: i64,
    ) -> Result<Self, LicenseError> {
        if payload.device != device_hash {
            return Err(LicenseError::DeviceMismatch);
        }
        let info = license_info_from_payload(payload, last_checked_at);
        Ok(Self {
            info,
            has_grant: true,
        })
    }

    /// Current snapshot sent to the UI.
    pub fn info(&self) -> &LicenseInfo {
        &self.info
    }

    /// Whether a verified grant is active.
    pub fn has_grant(&self) -> bool {
        self.has_grant
    }

    /// Capabilities used by both the command layer and the UI.
    pub fn capabilities(&self) -> EditionCapabilities {
        self.info.capabilities
    }

    /// Attach the original activation code from local storage. It is UI-only
    /// data and never enters the signed payload.
    pub fn set_code(&mut self, code: String) {
        self.info.code = Some(code);
    }

    /// Record a successful online check without changing the grant.
    pub fn mark_checked(&mut self, at: i64) {
        self.info.last_checked_at = at;
    }

    /// Drop to basic edition after an explicit invalidation by the server.
    pub fn revoke(&mut self) {
        let device = std::mem::take(&mut self.info.device_hash);
        self.info = LicenseInfo::basic(device);
        self.has_grant = false;
    }

    /// Whether a command requiring `cap` may run. A Pro grant unlocks the
    /// whole tier, so the capability name is not consulted individually.
    pub fn allows(&self, _cap: EditionCapability) -> bool {
        self.has_grant()
    }
}

/// Project a verified payload into the DTO the UI consumes.
pub fn license_info_from_payload(payload: &LicensePayload, last_checked_at: i64) -> LicenseInfo {
    LicenseInfo {
        edition: Edition::Pro,
        // A Pro grant unlocks the whole tier; individual capabilities are kept
        // in the signed payload for wire compatibility but are not consulted.
        capabilities: EditionCapabilities::full(),
        limits: EditionLimits::unlimited(),
        code_id: Some(payload.id.clone()),
        code: None,
        activated_at: payload.issued_at,
        expires_at: payload.expires_at,
        device_hash: payload.device.clone(),
        last_checked_at,
    }
}

/// The signed payload inside a grant, exposed for the state builder.
pub fn grant_payload(grant: &rediscat_sdk::LicenseGrant) -> &LicensePayload {
    &grant.payload
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload() -> LicensePayload {
        LicensePayload {
            id: "c".into(),
            edition: Edition::Pro,
            capabilities: EditionCapabilities::full(),
            device: "d".into(),
            expires_at: 0,
            issued_at: 1,
            nonce: "n".into(),
        }
    }

    #[test]
    fn basic_state_blocks_every_gate() {
        let state = LicenseState::basic("d".into());
        assert!(!state.has_grant());
        assert_eq!(state.info().edition, Edition::Basic);
        assert!(!state.allows(EditionCapability::Batch));
    }

    #[test]
    fn verified_payload_opens_its_capabilities() {
        let state = LicenseState::from_payload(&payload(), "d", 42).unwrap();
        assert!(state.has_grant());
        assert_eq!(state.info().edition, Edition::Pro);
        assert_eq!(state.info().code_id.as_deref(), Some("c"));
        assert!(state.allows(EditionCapability::ImportExport));
        assert_eq!(state.info().activated_at, 1);
        assert_eq!(state.info().last_checked_at, 42);
    }

    #[test]
    fn pro_payload_with_partial_capabilities_still_unlocks_every_gate() {
        let mut partial = payload();
        partial.capabilities = EditionCapabilities::basic();
        let state = LicenseState::from_payload(&partial, "d", 0).unwrap();
        for cap in [
            EditionCapability::ImportExport,
            EditionCapability::MultiTab,
            EditionCapability::CustomUi,
            EditionCapability::Batch,
            EditionCapability::BatchManagement,
            EditionCapability::ResultExport,
            EditionCapability::ConnectionImport,
            EditionCapability::VersionHistory,
        ] {
            assert!(state.allows(cap), "Pro grant must unlock {:?}", cap);
        }
    }

    #[test]
    fn activation_code_is_kept_outside_the_signed_payload() {
        let mut state = LicenseState::from_payload(&payload(), "d", 0).unwrap();
        assert_eq!(state.info().code, None);
        state.set_code("RCAT-TEST".to_string());
        assert_eq!(state.info().code.as_deref(), Some("RCAT-TEST"));
        assert_eq!(state.info().code_id.as_deref(), Some("c"));
    }

    #[test]
    fn payload_for_another_device_is_refused() {
        assert_eq!(
            LicenseState::from_payload(&payload(), "other", 0),
            Err(LicenseError::DeviceMismatch)
        );
    }

    #[test]
    fn revoke_returns_to_basic_but_keeps_the_device() {
        let mut state = LicenseState::from_payload(&payload(), "d", 42).unwrap();
        state.revoke();
        assert!(!state.has_grant());
        assert_eq!(state.info().device_hash, "d");
        assert!(!state.allows(EditionCapability::Batch));
    }

    #[test]
    fn mark_checked_keeps_grant() {
        let mut state = LicenseState::from_payload(&payload(), "d", 0).unwrap();
        state.mark_checked(99);
        assert_eq!(state.info().last_checked_at, 99);
        assert!(state.has_grant());
    }
}
