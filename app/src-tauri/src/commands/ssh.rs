//! The SSH server's identity, before anything is trusted or sent through it.
//!
//! `known_hosts` verification is only as good as the first fingerprint the user
//! accepts, so the dialog asks the server what it presents and shows it. Both
//! commands stop at the handshake: no password or key is offered, which is why
//! a fingerprint can be read for a host the app cannot log in to yet.

use std::time::Duration;

use redis_ssh::{HostKey, SshEndpoint, SshError};
use rediscat_sdk::{ErrorCode, IpcError, SshConfig, SshHostKey};
use serde::Deserialize;

/// Long enough for a slow bastion, short enough that a wrong address does not
/// look like a hang.
const PROBE_TIMEOUT_MS: u64 = 10_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshProbeInput {
    pub ssh: SshConfig,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTrustInput {
    pub ssh: SshConfig,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// The fingerprint the user saw and accepted.
    pub confirmed: SshHostKey,
}

impl SshProbeInput {
    fn endpoint(&self) -> SshEndpoint<'_> {
        SshEndpoint::new(&self.ssh, None).with_timeout(timeout(self.timeout_ms))
    }
}

/// What the SSH host presents right now, for the user to compare with what the
/// server's operator published.
#[tauri::command]
pub async fn ssh_host_key(input: SshProbeInput) -> Result<SshHostKey, IpcError> {
    let endpoint = input.endpoint();
    redis_ssh::probe_host_key(&endpoint)
        .await
        .map(present)
        .map_err(ipc)
}

/// Record the confirmed key in `known_hosts`, so later connections can verify
/// the host instead of asking again. The server is asked once more, and a key
/// that moved between the two answers is refused rather than written down.
#[tauri::command]
pub async fn ssh_trust_host_key(input: SshTrustInput) -> Result<SshHostKey, IpcError> {
    let endpoint = SshEndpoint::new(&input.ssh, None).with_timeout(timeout(input.timeout_ms));
    let confirmed = HostKey {
        algorithm: input.confirmed.algorithm,
        fingerprint: input.confirmed.fingerprint,
    };
    redis_ssh::trust_host_key(&endpoint, &confirmed)
        .await
        .map(present)
        .map_err(ipc)
}

fn timeout(ms: Option<u64>) -> Duration {
    Duration::from_millis(ms.unwrap_or(PROBE_TIMEOUT_MS).clamp(500, 60_000))
}

fn present(key: HostKey) -> SshHostKey {
    SshHostKey {
        algorithm: key.algorithm,
        fingerprint: key.fingerprint,
    }
}

fn ipc(error: SshError) -> IpcError {
    let code = if error.is_host_key() {
        ErrorCode::SshHostKey
    } else {
        ErrorCode::SshError
    };
    IpcError::new(code, error.to_string())
}
