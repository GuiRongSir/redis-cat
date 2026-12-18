//! Local license files: the device identity and the accepted grant.
//!
//! Both files live beside `rediscat.db` and are created with 0600 permissions,
//! like the secret key. A grant is only ever written after its signature and
//! device binding were verified by `rediscat_license`.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use rediscat_sdk::LicenseGrant;
use ring::digest::{SHA256, digest};
use thiserror::Error;
use uuid::Uuid;

/// Stable identifier of this installation. Regenerated only if the file is
/// lost, which is why losing it invalidates the device binding.
const DEVICE_FILE: &str = "rediscat.device";
/// The verified grant currently in force.
const GRANT_FILE: &str = "rediscat.license";
/// The original activation code, retained locally so users can view it again.
const CODE_FILE: &str = "rediscat.license.code";

#[derive(Debug, Error)]
pub enum LicenseStoreError {
    #[error("could not access local license files: {0}")]
    Io(#[from] io::Error),
    #[error("the stored license is malformed")]
    Malformed,
}

/// Reads and writes the two license files in an app data directory.
#[derive(Debug, Clone)]
pub struct LicenseStore {
    device_path: PathBuf,
    grant_path: PathBuf,
    code_path: PathBuf,
}

impl LicenseStore {
    /// Locate the license files inside `dir`.
    pub fn new(dir: &Path) -> Self {
        Self {
            device_path: dir.join(DEVICE_FILE),
            grant_path: dir.join(GRANT_FILE),
            code_path: dir.join(CODE_FILE),
        }
    }

    /// Return the device hash, creating a fresh identifier on first run.
    pub fn device_hash(&self) -> Result<String, LicenseStoreError> {
        let id = match fs::read_to_string(&self.device_path) {
            Ok(text) => text.trim().to_string(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let id = Uuid::new_v4().to_string();
                self.write_locked(&self.device_path, id.as_bytes())?;
                id
            }
            Err(error) => return Err(error.into()),
        };
        if id.is_empty() {
            return Err(LicenseStoreError::Malformed);
        }
        let mut material = id.into_bytes();
        material.extend_from_slice(std::env::consts::OS.as_bytes());
        material.extend_from_slice(std::env::consts::ARCH.as_bytes());
        let sum = digest(&SHA256, &material);
        Ok(hex(sum.as_ref()))
    }

    /// Return the stored grant, if any. A missing file is not an error: a basic
    /// install simply has no grant.
    pub fn read_grant(&self) -> Result<Option<LicenseGrant>, LicenseStoreError> {
        let bytes = match fs::read(&self.grant_path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let grant = serde_json::from_slice(&bytes).map_err(|_| LicenseStoreError::Malformed)?;
        Ok(Some(grant))
    }

    /// Persist a verified grant, replacing any previous one.
    pub fn write_grant(&self, grant: &LicenseGrant) -> Result<(), LicenseStoreError> {
        let bytes = serde_json::to_vec(grant).map_err(|_| LicenseStoreError::Malformed)?;
        self.write_locked(&self.grant_path, &bytes)
    }

    /// Return the original activation code stored for the active grant.
    pub fn read_code(&self) -> Result<Option<String>, LicenseStoreError> {
        let text = match fs::read_to_string(&self.code_path) {
            Ok(text) => text.trim().to_string(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        Ok((!text.is_empty()).then_some(text))
    }

    /// Store the original activation code for the active grant.
    pub fn write_code(&self, code: &str) -> Result<(), LicenseStoreError> {
        self.write_locked(&self.code_path, code.trim().as_bytes())
    }

    /// Remove the local grant and its activation code. The device file stays so
    /// a later activation on the same install keeps the same device hash.
    pub fn clear_grant(&self) -> Result<(), LicenseStoreError> {
        for path in [&self.grant_path, &self.code_path] {
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }

    fn write_locked(&self, path: &Path, bytes: &[u8]) -> Result<(), LicenseStoreError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, bytes)?;
        restrict_permissions(path)?;
        Ok(())
    }
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

#[cfg(unix)]
fn restrict_permissions(path: &Path) -> Result<(), io::Error> {
    use std::os::unix::fs::PermissionsExt;

    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn restrict_permissions(_path: &Path) -> Result<(), io::Error> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_encodes_nibbles() {
        assert_eq!(hex(&[0x00, 0x0f, 0xff]), "000fff");
    }
}
