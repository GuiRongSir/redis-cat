use serde::{Deserialize, Serialize};

/// Stable error codes consumed by the UI for i18n and recovery hints.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    AuthFailed,
    /// The credentials were accepted but the account is not allowed to do this
    /// (`NOPERM`). Distinct from `AuthFailed`: typing the password again will
    /// not help, the account's ACL rules have to change.
    NoPermission,
    ConnectionRefused,
    DnsFailed,
    TlsError,
    SshError,
    /// The SSH server's identity is not known or no longer matches, so the
    /// client has to show the fingerprint before anything is trusted.
    SshHostKey,
    Timeout,
    ReadOnly,
    /// The command needs a premium edition that the active licence does not
    /// grant. The UI uses this to point at the activation panel.
    LicenseRequired,
    /// An activation attempt was refused. Distinct from `LicenseRequired` so
    /// the server's reason reaches the reader instead of the generic edition
    /// hint, and so no "unlock Pro" bubble is raised for a failed activation.
    LicenseActivationFailed,
    Unsupported,
    NotFound,
    WrongType,
    LimitExceeded,
    Cancelled,
    ServerError,
    InvalidConfig,
    Internal,
}

impl ErrorCode {
    pub fn is_retryable(self) -> bool {
        matches!(
            self,
            Self::ConnectionRefused | Self::Timeout | Self::ServerError
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub retryable: bool,
}

impl IpcError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: None,
            retryable: code.is_retryable(),
        }
    }

    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }
}

impl std::fmt::Display for IpcError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for IpcError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipc_error_serializes_camel_case() {
        let error = IpcError::new(ErrorCode::AuthFailed, "bad credentials")
            .with_detail("ERR invalid password");
        let json = serde_json::to_string(&error).expect("serialize");
        assert!(json.contains("\"code\":\"authFailed\""));
        assert!(json.contains("\"detail\":\"ERR invalid password\""));
        assert!(!error.retryable);
    }

    #[test]
    fn retryable_codes_are_flagged() {
        assert!(IpcError::new(ErrorCode::Timeout, "slow").retryable);
        assert!(!IpcError::new(ErrorCode::ReadOnly, "no writes").retryable);
    }
}
