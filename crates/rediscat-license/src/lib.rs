//! Offline license verification for Redis Cat.
//!
//! The crate holds the public key, verifies a signed grant, and keeps the
//! in-memory edition state. It has no network, Tauri, or filesystem access:
//! callers feed it bytes and read back the resulting capability set. Signing
//! keys never enter this crate — only the public half is compiled in.

mod error;
mod grant;
mod state;

pub use error::LicenseError;
pub use grant::{PUBLIC_KEY_BASE64, verify_grant, verify_grant_at};
pub use state::{LicenseState, grant_payload, license_info_from_payload};
