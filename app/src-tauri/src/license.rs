//! License runtime: holds the active edition and performs the online calls.
//!
//! Network access lives here rather than in the command module so commands stay
//! thin. Only an explicit `Invalid` verdict from the server revokes a local
//! grant; every transport failure leaves it untouched by design.

use std::net::UdpSocket;
use std::sync::OnceLock;

use parking_lot::RwLock;
use rediscat_license::{LicenseError, LicenseState, verify_grant};
use rediscat_sdk::{
    Edition, EditionCapabilities, EditionCapability, ErrorCode, IpcError, LicenseGrant, LicenseInfo,
};
use serde::{Deserialize, Serialize};

use crate::storage::license::{LicenseStore, LicenseStoreError};

/// Server base URL. Set `REDISCAT_LICENSE_URL` to point at a deployment; the
/// default is a placeholder that will fail closed only on explicit responses.
fn server_url() -> String {
    std::env::var("REDISCAT_LICENSE_URL")
        .unwrap_or_else(|_| "https://rediscat.rcgzs.top".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// Client environment reported with every license request.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClientInfo {
    agent: String,
    ip: String,
    device: String,
    app_version: String,
    os: String,
    arch: String,
}

impl ClientInfo {
    /// Build the client fingerprint for the current device hash.
    fn new(device: String) -> Self {
        Self {
            agent: client_agent(),
            ip: local_ip().unwrap_or_default(),
            device,
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
        }
    }
}

/// Body of an activation request.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActivateRequest {
    code: String,
    #[serde(flatten)]
    client: ClientInfo,
}

/// Body of a status check.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckRequest {
    code_id: String,
    #[serde(flatten)]
    client: ClientInfo,
}

/// Body of a deactivation request.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeactivateRequest {
    code_id: String,
    #[serde(flatten)]
    client: ClientInfo,
}

/// Stable User-Agent shared by the request header and JSON body.
fn client_agent() -> String {
    format!(
        "RedisCat/{} ({}; {})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    )
}

/// Best-effort local address used for outbound connections. UDP connect only
/// selects a route; it does not send traffic.
fn local_ip() -> Option<String> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    let address = socket.local_addr().ok()?;
    Some(address.ip().to_string())
}

/// Server reply to an activation call.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivateResponse {
    grant: Option<LicenseGrant>,
    code: Option<String>,
    reason: Option<String>,
}

/// Server reply to a check call.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckResponse {
    verdict: String,
}

/// Result of an online check, kept separate from transport errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckOutcome {
    /// The grant was confirmed valid.
    Valid,
    /// The server explicitly said the grant is no longer usable.
    Invalid,
    /// The server could not be reached or replied in an unexpected way. The
    /// local grant must be left untouched.
    Unreachable,
}

/// Shared holder of the in-memory state and the local files.
#[derive(Debug)]
pub struct LicenseRuntime {
    state: RwLock<LicenseState>,
    store: OnceLock<LicenseStore>,
    client: reqwest::Client,
}

impl LicenseRuntime {
    /// A placeholder used before the app data directory is known.
    pub fn unactivated(device_hash: String) -> Self {
        // reqwest chooses its TLS backend while the client is built. With
        // rustls-no-provider that panics unless a provider is installed first,
        // and AppState is created before any Redis connection installs one.
        let _ = rustls::crypto::ring::default_provider().install_default();
        Self {
            state: RwLock::new(LicenseState::basic(device_hash)),
            store: OnceLock::new(),
            client: reqwest::Client::builder()
                .user_agent(client_agent())
                .timeout(std::time::Duration::from_secs(8))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    /// Bind the runtime to the app data directory and load any stored grant.
    pub fn open(&self, dir: &std::path::Path) -> Result<(), LicenseStoreError> {
        let store = LicenseStore::new(dir);
        let device = store.device_hash()?;
        let mut state = LicenseState::basic(device.clone());
        if let Some(grant) = store.read_grant()? {
            match verify_grant(&grant, &device) {
                Ok(payload) => {
                    if let Ok(mut loaded) = LicenseState::from_payload(&payload, &device, 0) {
                        if let Some(code) = store.read_code()? {
                            loaded.set_code(code);
                        }
                        state = loaded;
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, "stored license could not be verified");
                }
            }
        }
        *self.state.write() = state;
        let _ = self.store.set(store);
        Ok(())
    }

    /// Current edition snapshot for the UI.
    pub fn info(&self) -> LicenseInfo {
        let mut info = self.state.read().info().clone();
        if dev_bypass() {
            info.edition = Edition::Pro;
            info.capabilities = EditionCapabilities::full();
            info.limits = rediscat_sdk::EditionLimits::unlimited();
            if info.code_id.is_none() {
                info.code_id = Some("dev-bypass".to_string());
            }
        }
        info
    }

    /// Whether the named capability is currently allowed.
    pub fn allows(&self, cap: EditionCapability) -> bool {
        dev_bypass() || self.state.read().allows(cap)
    }

    /// The device hash shown in the activation panel.
    pub fn device_hash(&self) -> String {
        self.state.read().info().device_hash.clone()
    }

    /// Activate with a code, binding it on the server before trusting the
    /// returned grant. The grant is verified against this device and signature
    /// before anything is written locally.
    pub async fn activate(&self, code: &str) -> Result<LicenseInfo, IpcError> {
        let device = self.device_hash();
        let url = format!("{}/api/license/activate", server_url());
        let response = self
            .client
            .post(url)
            .json(&ActivateRequest {
                code: code.to_string(),
                client: ClientInfo::new(device.clone()),
            })
            .send()
            .await
            .map_err(|error| {
                tracing::warn!(%error, "activation request failed");
                IpcError::new(
                    rediscat_sdk::ErrorCode::LicenseActivationFailed,
                    "could not reach the license server",
                )
            })?;
        if !response.status().is_success() {
            return Err(IpcError::new(
                rediscat_sdk::ErrorCode::LicenseActivationFailed,
                "the license server refused the activation",
            ));
        }
        let reply: ActivateResponse = response.json().await.map_err(|_| {
            IpcError::new(
                rediscat_sdk::ErrorCode::LicenseActivationFailed,
                "the license server replied in an unexpected format",
            )
        })?;
        let grant = reply.grant.ok_or_else(|| {
            IpcError::new(
                rediscat_sdk::ErrorCode::LicenseActivationFailed,
                reply
                    .reason
                    .unwrap_or_else(|| "the activation code was not accepted".into()),
            )
        })?;
        let payload = verify_grant(&grant, &device).map_err(|error| {
            IpcError::new(
                rediscat_sdk::ErrorCode::LicenseActivationFailed,
                license_message(&error),
            )
        })?;
        let mut state =
            LicenseState::from_payload(&payload, &device, now_secs()).map_err(|error| {
                IpcError::new(
                    rediscat_sdk::ErrorCode::LicenseActivationFailed,
                    license_message(&error),
                )
            })?;
        let store = self
            .store
            .get()
            .ok_or_else(|| IpcError::internal("license storage is not ready"))?;
        store.write_grant(&grant).map_err(|error| {
            IpcError::new(
                rediscat_sdk::ErrorCode::Internal,
                format!("could not save the license: {error}"),
            )
        })?;
        let saved_code = reply
            .code
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| code.trim().to_string());
        store.write_code(&saved_code).map_err(|error| {
            IpcError::new(
                rediscat_sdk::ErrorCode::Internal,
                format!("could not save the activation code: {error}"),
            )
        })?;
        state.set_code(saved_code);
        let info = state.info().clone();
        *self.state.write() = state;
        Ok(info)
    }

    /// Deactivate locally and tell the server to release the code. A failed
    /// remote call still clears the local grant so the user is not stuck.
    pub async fn deactivate(&self) -> Result<LicenseInfo, IpcError> {
        let snapshot = self.info();
        if let Some(code_id) = snapshot.code_id.as_deref() {
            let url = format!("{}/api/license/deactivate", server_url());
            let _ = self
                .client
                .post(url)
                .json(&DeactivateRequest {
                    code_id: code_id.to_string(),
                    client: ClientInfo::new(snapshot.device_hash.clone()),
                })
                .send()
                .await;
        }
        if let Some(store) = self.store.get() {
            store.clear_grant().map_err(|error| {
                IpcError::new(
                    rediscat_sdk::ErrorCode::Internal,
                    format!("could not clear the license: {error}"),
                )
            })?;
        }
        let mut guard = self.state.write();
        *guard = LicenseState::basic(snapshot.device_hash.clone());
        Ok(guard.info().clone())
    }

    /// Startup check. Only an explicit invalid verdict revokes the grant.
    pub async fn check(&self) -> CheckOutcome {
        let (code_id, had_grant) = {
            let guard = self.state.read();
            match guard.info().code_id.as_deref() {
                Some(id) => (id.to_string(), guard.has_grant()),
                None => return CheckOutcome::Unreachable,
            }
        };
        if !had_grant {
            return CheckOutcome::Unreachable;
        }
        let url = format!("{}/api/license/check", server_url());
        let response = self
            .client
            .post(url)
            .json(&CheckRequest {
                code_id,
                client: ClientInfo::new(self.device_hash()),
            })
            .send()
            .await;
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                tracing::warn!(%error, "license check could not reach the server");
                return CheckOutcome::Unreachable;
            }
        };
        if !response.status().is_success() {
            // A 5xx or 4xx is not an explicit decision about this grant.
            tracing::warn!(status = %response.status(), "license check had no decision");
            return CheckOutcome::Unreachable;
        }
        let reply: CheckResponse = match response.json().await {
            Ok(reply) => reply,
            Err(error) => {
                tracing::warn!(%error, "license check reply was malformed");
                return CheckOutcome::Unreachable;
            }
        };
        match reply.verdict.as_str() {
            "valid" => {
                self.state.write().mark_checked(now_secs());
                CheckOutcome::Valid
            }
            "invalid" => {
                let mut guard = self.state.write();
                guard.revoke();
                if let Some(store) = self.store.get()
                    && let Err(error) = store.clear_grant()
                {
                    tracing::warn!(%error, "revoked license could not be cleared");
                }
                CheckOutcome::Invalid
            }
            other => {
                tracing::warn!(verdict = other, "license check had an unknown verdict");
                CheckOutcome::Unreachable
            }
        }
    }
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

/// Local development escape hatch. Never set this in released builds.
fn dev_bypass() -> bool {
    std::env::var("REDISCAT_DEV_LICENSE")
        .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

/// Reject a command when the active edition does not carry `cap`.
///
/// This is the authoritative gate: the UI only hides entry points, while this
/// check runs in the command layer regardless of what the webview sends.
pub fn ensure_capability(runtime: &LicenseRuntime, cap: EditionCapability) -> Result<(), IpcError> {
    if runtime.allows(cap) {
        Ok(())
    } else {
        Err(IpcError::new(
            ErrorCode::LicenseRequired,
            "this feature requires the pro edition",
        ))
    }
}

/// Reject an operation whose item count exceeds its basic-edition quota.
/// `select` picks the relevant field from [`EditionLimits`].
pub fn ensure_count(
    runtime: &LicenseRuntime,
    select: fn(&rediscat_sdk::EditionLimits) -> u64,
    requested: usize,
) -> Result<(), IpcError> {
    let limits = runtime.info().limits;
    if rediscat_sdk::EditionLimits::within(select(&limits), requested as u64) {
        Ok(())
    } else {
        Err(IpcError::new(
            ErrorCode::LicenseRequired,
            "this operation exceeds the basic edition limit",
        ))
    }
}

/// Reject a new concurrent job when the basic-edition ceiling is reached.
pub fn ensure_concurrency(
    runtime: &LicenseRuntime,
    select: fn(&rediscat_sdk::EditionLimits) -> u32,
    current: usize,
) -> Result<(), IpcError> {
    let limits = runtime.info().limits;
    if rediscat_sdk::EditionLimits::below(select(&limits), current) {
        Ok(())
    } else {
        Err(IpcError::new(
            ErrorCode::LicenseRequired,
            "the basic edition allows only one job at a time",
        ))
    }
}

/// Convert an internal reason into user-facing text without sensitive data.
fn license_message(error: &LicenseError) -> String {
    match error {
        LicenseError::BadSignature => "the license signature is not valid".into(),
        LicenseError::DeviceMismatch => "the license is bound to another device".into(),
        LicenseError::Expired => "the license has expired".into(),
        LicenseError::UnsupportedEdition => "the license edition is not supported".into(),
        LicenseError::Malformed => "the license data is malformed".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fresh_runtime_can_build_its_http_client() {
        // Before the provider was installed here, this construction panicked
        // at startup with rustls-no-provider on the first AppState creation.
        let runtime = LicenseRuntime::unactivated("device-a".to_string());
        assert_eq!(runtime.info().edition, Edition::Basic);
    }
}
