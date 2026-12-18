use thiserror::Error;

/// Why a grant could not be accepted. Messages never carry a signature or a
/// license code, so they are safe to surface through IPC and logs.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum LicenseError {
    #[error("the license file is malformed")]
    Malformed,
    #[error("the license signature is invalid")]
    BadSignature,
    #[error("the license is bound to another device")]
    DeviceMismatch,
    #[error("the license has expired")]
    Expired,
    #[error("the license contains an unsupported edition")]
    UnsupportedEdition,
}
