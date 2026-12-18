//! Edition capabilities and the license contract shared by the client and the
//! signing tools. This crate never verifies a signature: it only carries the
//! shapes both sides agree on.

use serde::{Deserialize, Serialize};

/// The premium groups a licence can unlock. A basic build holds all of them
/// false; a signed grant selects which ones switch on.
///
/// `batch` and `import_export` now cover only the management surfaces of those
/// areas. The data-moving commands themselves are allowed in the basic edition
/// up to the counts in [`EditionLimits`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditionCapabilities {
    #[serde(default)]
    pub import_export: bool,
    #[serde(default)]
    pub multi_tab: bool,
    #[serde(default)]
    pub custom_ui: bool,
    #[serde(default)]
    pub batch: bool,
    /// Batch task management, cancellation and selection statistics.
    #[serde(default)]
    pub batch_management: bool,
    /// Result tables exported to Excel / JSON / Markdown.
    #[serde(default)]
    pub result_export: bool,
    /// Connection import and clipboard connection-string parsing.
    #[serde(default)]
    pub connection_import: bool,
    /// Local key snapshots ("version history") and their restore surface.
    #[serde(default)]
    pub version_history: bool,
}

impl EditionCapabilities {
    /// Everything a basic install can do without a licence.
    pub const fn basic() -> Self {
        Self {
            import_export: false,
            multi_tab: false,
            custom_ui: false,
            batch: false,
            batch_management: false,
            result_export: false,
            connection_import: false,
            version_history: false,
        }
    }

    /// Every premium group, used by the signing tool for a full licence.
    pub const fn full() -> Self {
        Self {
            import_export: true,
            multi_tab: true,
            custom_ui: true,
            batch: true,
            batch_management: true,
            result_export: true,
            connection_import: true,
            version_history: true,
        }
    }
}

/// A capability the client checks before running a gated command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditionCapability {
    ImportExport,
    MultiTab,
    CustomUi,
    Batch,
    BatchManagement,
    ResultExport,
    ConnectionImport,
    VersionHistory,
}

impl EditionCapability {
    /// Stable wire name, used in error details and log lines.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ImportExport => "importExport",
            Self::MultiTab => "multiTab",
            Self::CustomUi => "customUi",
            Self::Batch => "batch",
            Self::BatchManagement => "batchManagement",
            Self::ResultExport => "resultExport",
            Self::ConnectionImport => "connectionImport",
            Self::VersionHistory => "versionHistory",
        }
    }
}

impl EditionCapabilities {
    /// Whether the named premium group is enabled.
    pub fn allows(self, cap: EditionCapability) -> bool {
        match cap {
            EditionCapability::ImportExport => self.import_export,
            EditionCapability::MultiTab => self.multi_tab,
            EditionCapability::CustomUi => self.custom_ui,
            EditionCapability::Batch => self.batch,
            EditionCapability::BatchManagement => self.batch_management,
            EditionCapability::ResultExport => self.result_export,
            EditionCapability::ConnectionImport => self.connection_import,
            EditionCapability::VersionHistory => self.version_history,
        }
    }
}

/// Per-operation ceilings for the basic edition. Zero means "no limit"; the
/// full edition uses [`EditionLimits::unlimited`]. Counts are per single
/// operation, matching the product rule that limits are never accumulated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditionLimits {
    pub batch_delete: u64,
    pub batch_ttl: u64,
    pub batch_copy_move: u64,
    pub batch_rename: u64,
    /// Migration scan rate in keys per second.
    pub migrate_rate: u64,
    /// Maximum keys one migration task may move in total.
    pub migrate_keys: u64,
    /// Maximum keys a single migration run may move.
    pub migrate_run_keys: u64,
    pub archive_import: u64,
    pub archive_export: u64,
    pub rdb_restore: u64,
    pub rdb_export: u64,
    pub result_export_rows: u64,
    pub max_bulk_jobs: u32,
    pub max_migrate_jobs: u32,
    pub max_archive_jobs: u32,
    /// Console panes per connection. Zero means unlimited.
    pub console_panes: u32,
    /// Keys pinned to a connection's favourites shelf. Zero means unlimited.
    pub favorite_keys: u64,
    /// Keys retained in a connection's visit history. Zero means unlimited.
    pub history_keys: u64,
}

impl EditionLimits {
    /// The quotas chosen for the basic edition in the product questionnaire.
    pub const fn basic() -> Self {
        Self {
            batch_delete: 0,
            batch_ttl: 10,
            batch_copy_move: 10,
            batch_rename: 10,
            migrate_rate: 50,
            migrate_keys: 5000,
            migrate_run_keys: 10,
            archive_import: 10,
            archive_export: 10,
            rdb_restore: 10,
            rdb_export: 0,
            result_export_rows: 0,
            max_bulk_jobs: 1,
            max_migrate_jobs: 1,
            max_archive_jobs: 1,
            console_panes: 2,
            favorite_keys: 20,
            history_keys: 20,
        }
    }

    /// No ceilings at all, used whenever a verified pro grant is active.
    pub const fn unlimited() -> Self {
        Self {
            batch_delete: 0,
            batch_ttl: 0,
            batch_copy_move: 0,
            batch_rename: 0,
            migrate_rate: 0,
            migrate_keys: 0,
            migrate_run_keys: 0,
            archive_import: 0,
            archive_export: 0,
            rdb_restore: 0,
            rdb_export: 0,
            result_export_rows: 0,
            max_bulk_jobs: 0,
            max_migrate_jobs: 0,
            max_archive_jobs: 0,
            console_panes: 0,
            favorite_keys: 0,
            history_keys: 0,
        }
    }

    /// Whether `requested` is within `limit`; zero never refuses.
    pub const fn within(limit: u64, requested: u64) -> bool {
        limit == 0 || requested <= limit
    }

    /// Whether `current` is below a concurrency ceiling; zero never refuses.
    pub const fn below(limit: u32, current: usize) -> bool {
        limit == 0 || (current as u64) < limit as u64
    }
}

/// What the client believes about the current edition, sent to the UI on
/// startup and after every activation or check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LicenseInfo {
    pub edition: Edition,
    pub capabilities: EditionCapabilities,
    /// Per-operation ceilings enforced by the command layer.
    pub limits: EditionLimits,
    /// Identifier of the active grant, when the client is activated.
    pub code_id: Option<String>,
    /// Original activation code, kept locally so users can view it again.
    /// Never part of the signed payload or server audit trail.
    #[serde(default)]
    pub code: Option<String>,
    /// Unix seconds when this device was activated, taken from the signed
    /// payload's `issuedAt`; zero means there is no active grant.
    #[serde(default)]
    pub activated_at: i64,
    /// Unix seconds; zero means the grant never expires.
    pub expires_at: i64,
    /// Hash of the device the grant was issued for.
    pub device_hash: String,
    /// Unix seconds of the last successful online check, zero if never.
    pub last_checked_at: i64,
}

impl LicenseInfo {
    /// A fresh, unactivated client: basic edition, no grant, no check.
    pub fn basic(device_hash: String) -> Self {
        Self {
            edition: Edition::Basic,
            capabilities: EditionCapabilities::basic(),
            limits: EditionLimits::basic(),
            code_id: None,
            code: None,
            activated_at: 0,
            expires_at: 0,
            device_hash,
            last_checked_at: 0,
        }
    }
}

/// Which tier a grant represents. Kept as a string in the payload so a future
/// tier does not need a client rebuild to be signed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Edition {
    Basic,
    Pro,
}

impl Edition {
    /// Stable wire name for the tier.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Basic => "basic",
            Self::Pro => "pro",
        }
    }
}

/// The payload the signing tool signs and the client verifies. Field order is
/// fixed because the signature is over the canonical JSON of this struct.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LicensePayload {
    pub id: String,
    pub edition: Edition,
    pub capabilities: EditionCapabilities,
    /// Hash of the single device this grant is bound to.
    pub device: String,
    /// Unix seconds; zero means the grant never expires.
    pub expires_at: i64,
    /// Unix seconds when the grant was signed.
    pub issued_at: i64,
    /// Random string that makes each signature unique.
    pub nonce: String,
}

/// A signed payload as delivered to the client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LicenseGrant {
    pub payload: LicensePayload,
    /// Base64-encoded Ed25519 signature of the canonical payload JSON.
    pub signature: String,
}

/// The result of an online check, describing an explicit decision by the
/// server. A transport failure is not one of these: it leaves the local grant
/// untouched by design.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LicenseVerdict {
    /// The server confirmed the grant is still usable.
    Valid,
    /// The grant was revoked, rebound to another device, or never existed.
    Invalid,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basic_and_full_are_complements() {
        let basic = EditionCapabilities::basic();
        let full = EditionCapabilities::full();
        for cap in [
            EditionCapability::ImportExport,
            EditionCapability::MultiTab,
            EditionCapability::CustomUi,
            EditionCapability::Batch,
            EditionCapability::BatchManagement,
            EditionCapability::ResultExport,
            EditionCapability::ConnectionImport,
        ] {
            assert!(!basic.allows(cap));
            assert!(full.allows(cap));
        }
    }

    #[test]
    fn basic_license_carries_no_capabilities() {
        let info = LicenseInfo::basic("device".into());
        assert_eq!(info.edition, Edition::Basic);
        assert_eq!(info.capabilities, EditionCapabilities::basic());
        assert_eq!(info.code_id, None);
        assert_eq!(info.last_checked_at, 0);
    }

    #[test]
    fn capability_names_are_stable() {
        assert_eq!(EditionCapability::ImportExport.as_str(), "importExport");
        assert_eq!(EditionCapability::MultiTab.as_str(), "multiTab");
        assert_eq!(
            EditionCapability::BatchManagement.as_str(),
            "batchManagement"
        );
        assert_eq!(EditionCapability::ResultExport.as_str(), "resultExport");
        assert_eq!(
            EditionCapability::ConnectionImport.as_str(),
            "connectionImport"
        );
        assert_eq!(Edition::Pro.as_str(), "pro");
        assert_eq!(Edition::Basic.as_str(), "basic");
    }

    #[test]
    fn basic_quota_matches_the_questionnaire() {
        let limits = EditionLimits::basic();
        assert!(!EditionLimits::within(limits.batch_ttl, 11));
        assert!(EditionLimits::within(limits.batch_ttl, 10));
        assert!(EditionLimits::within(limits.batch_delete, 100_000));
        assert!(!EditionLimits::below(limits.max_bulk_jobs, 1));
        assert!(EditionLimits::below(limits.max_bulk_jobs, 0));
        assert_eq!(limits.console_panes, 2);
        assert!(!EditionLimits::within(limits.favorite_keys, 21));
        assert!(EditionLimits::within(limits.favorite_keys, 20));
        assert!(!EditionLimits::within(limits.history_keys, 21));
        assert!(EditionLimits::within(limits.history_keys, 20));
        assert_eq!(EditionLimits::unlimited().favorite_keys, 0);
        assert_eq!(EditionLimits::unlimited().history_keys, 0);
        assert!(EditionLimits::within(
            EditionLimits::unlimited().batch_ttl,
            u64::MAX
        ));
    }
}
