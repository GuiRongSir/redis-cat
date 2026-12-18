//! Encryption at rest for stored connection secrets.
//!
//! The database never holds a plaintext password. A random per-machine key file
//! sits next to `rediscat.db`; its bytes are mixed with build-in key material
//! through SHA-256 to derive a ChaCha20-Poly1305 key, so a `.db` file copied out
//! of this directory yields nothing usable.
//!
//! An export travels further than this directory, so it uses a second key: the
//! one [`SecretCipher::portable`] builds is the same in every copy of the app,
//! which is what lets another install open what this one sealed.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ring::aead::{Aad, CHACHA20_POLY1305, LessSafeKey, Nonce, UnboundKey};
use ring::digest::{SHA256, digest};
use ring::rand::{SecureRandom, SystemRandom};
use thiserror::Error;

/// Name of the per-machine key file inside the app data directory.
const KEY_FILE: &str = "rediscat.key";
/// Build-in material folded into the derived key.
const APP_KEY_MATERIAL: &[u8] = b"app.rediscat.desktop/secret-v1";
/// Material of the key a file's own secrets travel under. No machine key is
/// folded in, so another copy of this app can open what this one sealed.
const BUNDLE_KEY_MATERIAL: &[u8] = b"app.rediscat.desktop/bundle-v1";
/// Marks a blob sealed for a file. `seal` alone never writes one, so an
/// exported secret can never be mistaken for a local one.
const BUNDLE_PREFIX: &str = "cb1:";
const KEY_BYTES: usize = 32;
const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

#[derive(Debug, Error)]
pub enum SecretError {
    #[error("could not access the local key file: {0}")]
    Io(#[from] io::Error),
    #[error("the system random source is unavailable")]
    Random,
    #[error("the stored secret is corrupt")]
    Corrupt,
    #[error("the stored secret could not be decrypted with this machine's key")]
    Undecryptable,
}

/// Seals and opens connection passwords with the machine key.
#[derive(Debug, Clone)]
pub struct SecretCipher {
    key: [u8; KEY_BYTES],
}

impl SecretCipher {
    /// Reads the key file inside `dir`, creating and locking it down on first run.
    pub fn open_or_create(dir: &Path) -> Result<Self, SecretError> {
        let path = dir.join(KEY_FILE);
        let machine_key = match read_key_file(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let bytes = random_bytes()?;
                write_key_file(&path, &bytes)?;
                bytes
            }
            Err(error) => return Err(error.into()),
        };
        Ok(Self::from_machine_key(&machine_key))
    }

    /// Derives the AEAD key from build-in material plus the machine key bytes.
    fn from_machine_key(machine_key: &[u8; KEY_BYTES]) -> Self {
        Self {
            key: derive_key(APP_KEY_MATERIAL, machine_key),
        }
    }

    /// The cipher an exported file's secrets are sealed with. Its key is the
    /// same in every copy of this app, which is what lets the file be read
    /// after it travels; anything kept only on this machine still uses the
    /// machine key.
    pub fn portable() -> Self {
        Self {
            key: derive_key(BUNDLE_KEY_MATERIAL, &[]),
        }
    }

    /// Seals for a file rather than for this machine: the same blob, marked so
    /// `open` can never be handed one by mistake.
    pub fn seal_portable(&self, plaintext: &str) -> Result<String, SecretError> {
        Ok(format!("{BUNDLE_PREFIX}{}", self.seal(plaintext)?))
    }

    /// Reverses [`SecretCipher::seal_portable`]. A blob without the mark is
    /// refused rather than tried against the portable key.
    pub fn open_portable(&self, blob: &str) -> Result<String, SecretError> {
        match blob.strip_prefix(BUNDLE_PREFIX) {
            Some(body) => self.open(body),
            None => Err(SecretError::Corrupt),
        }
    }

    /// Encrypts a password into a `base64(nonce ‖ ciphertext ‖ tag)` blob.
    pub fn seal(&self, plaintext: &str) -> Result<String, SecretError> {
        let nonce_bytes: [u8; NONCE_BYTES] = random_bytes()?;
        let nonce =
            Nonce::try_assume_unique_for_key(&nonce_bytes).map_err(|_| SecretError::Random)?;
        let mut in_out = plaintext.as_bytes().to_vec();
        let tag = self
            .aead_key()?
            .seal_in_place_separate_tag(nonce, Aad::empty(), &mut in_out)
            .map_err(|_| SecretError::Corrupt)?;
        let mut blob = Vec::with_capacity(NONCE_BYTES + in_out.len() + TAG_BYTES);
        blob.extend_from_slice(&nonce_bytes);
        blob.extend_from_slice(&in_out);
        blob.extend_from_slice(tag.as_ref());
        Ok(BASE64.encode(blob))
    }

    /// Reverses [`SecretCipher::seal`].
    pub fn open(&self, blob: &str) -> Result<String, SecretError> {
        let bytes = BASE64.decode(blob).map_err(|_| SecretError::Corrupt)?;
        if bytes.len() < NONCE_BYTES + TAG_BYTES {
            return Err(SecretError::Corrupt);
        }
        let (nonce_bytes, payload) = bytes.split_at(NONCE_BYTES);
        let nonce =
            Nonce::try_assume_unique_for_key(nonce_bytes).map_err(|_| SecretError::Corrupt)?;
        let mut in_out = payload.to_vec();
        let plaintext = self
            .aead_key()?
            .open_in_place(nonce, Aad::empty(), &mut in_out)
            .map_err(|_| SecretError::Undecryptable)?;
        String::from_utf8(plaintext.to_vec()).map_err(|_| SecretError::Corrupt)
    }

    fn aead_key(&self) -> Result<LessSafeKey, SecretError> {
        let unbound =
            UnboundKey::new(&CHACHA20_POLY1305, &self.key).map_err(|_| SecretError::Corrupt)?;
        Ok(LessSafeKey::new(unbound))
    }

    /// Path of the key file inside `dir`, so callers can log or repair it.
    pub fn key_path(dir: &Path) -> PathBuf {
        dir.join(KEY_FILE)
    }

    #[cfg(test)]
    fn with_key(key: [u8; KEY_BYTES]) -> Self {
        Self { key }
    }
}

/// SHA-256 over the build-in material and, for the local key, the machine key.
fn derive_key(material: &[u8], machine_key: &[u8]) -> [u8; KEY_BYTES] {
    let mut bytes = Vec::with_capacity(material.len() + machine_key.len());
    bytes.extend_from_slice(material);
    bytes.extend_from_slice(machine_key);
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(digest(&SHA256, &bytes).as_ref());
    key
}

fn read_key_file(path: &Path) -> Result<[u8; KEY_BYTES], io::Error> {
    let bytes = fs::read(path)?;
    if bytes.len() != KEY_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "key file has the wrong length",
        ));
    }
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&bytes);
    Ok(key)
}

fn write_key_file(path: &Path, bytes: &[u8; KEY_BYTES]) -> Result<(), io::Error> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, bytes)?;
    restrict_permissions(path)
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

/// ChaCha20-Poly1305 needs a 12-byte nonce, the key file 32 random bytes.
fn random_bytes<const N: usize>() -> Result<[u8; N], SecretError> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; N];
    rng.fill(&mut bytes).map_err(|_| SecretError::Random)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cipher(seed: u8) -> SecretCipher {
        let mut key = [0u8; KEY_BYTES];
        key[0] = seed;
        SecretCipher::with_key(key)
    }

    #[test]
    fn seals_and_opens_a_password() {
        let cipher = cipher(7);
        let blob = cipher.seal("s3cret/pässwörd").expect("seal");
        assert!(!blob.contains("s3cret"));
        assert_eq!(cipher.open(&blob).expect("open"), "s3cret/pässwörd");
    }

    #[test]
    fn each_seal_uses_a_fresh_nonce() {
        let cipher = cipher(7);
        assert_ne!(
            cipher.seal("a").expect("seal"),
            cipher.seal("a").expect("seal")
        );
    }

    #[test]
    fn another_machines_key_cannot_decrypt_the_blob() {
        let blob = cipher(7).seal("hunter2").expect("seal");
        assert!(cipher(8).open(&blob).is_err());
    }

    #[test]
    fn a_portable_blob_opens_without_a_machine_key() {
        let blob = SecretCipher::portable()
            .seal_portable("s3cret/pässwörd")
            .expect("seal");
        assert!(blob.starts_with(BUNDLE_PREFIX));
        assert!(!blob.contains("s3cret"));
        assert_eq!(
            SecretCipher::portable().open_portable(&blob).expect("open"),
            "s3cret/pässwörd"
        );
    }

    #[test]
    fn a_portable_blob_is_not_a_local_one() {
        let portable = SecretCipher::portable()
            .seal_portable("hunter2")
            .expect("seal");
        let body = portable.strip_prefix(BUNDLE_PREFIX).expect("prefix");
        assert!(cipher(7).open(body).is_err());
        let local = cipher(7).seal("hunter2").expect("seal");
        assert!(matches!(
            SecretCipher::portable().open_portable(&local),
            Err(SecretError::Corrupt)
        ));
    }

    #[test]
    fn rejects_tampered_or_truncated_blobs() {
        let cipher = cipher(7);
        assert!(matches!(
            cipher.open("not base64"),
            Err(SecretError::Corrupt)
        ));
        assert!(matches!(
            cipher.open(&BASE64.encode([1u8; 4])),
            Err(SecretError::Corrupt)
        ));
        let mut bytes = BASE64
            .decode(cipher.seal("hunter2").expect("seal"))
            .expect("decode");
        let last = bytes.len() - 1;
        bytes[last] ^= 0b1;
        assert!(matches!(
            cipher.open(&BASE64.encode(bytes)),
            Err(SecretError::Undecryptable)
        ));
    }

    #[test]
    fn a_portable_blob_survives_a_machine_change() {
        let sealed = SecretCipher::portable()
            .seal_portable("hunter2")
            .expect("seal");
        // What a second install decrypts with: its own key file differs, the
        // portable cipher does not.
        let elsewhere = SecretCipher::open_or_create(&test_dir("elsewhere"));
        assert!(elsewhere.is_ok());
        assert_eq!(
            SecretCipher::portable()
                .open_portable(&sealed)
                .expect("open"),
            "hunter2"
        );
    }

    #[test]
    fn creates_then_reuses_the_key_file() {
        let dir = test_dir("create");
        let first = SecretCipher::open_or_create(&dir).expect("create");
        assert!(SecretCipher::key_path(&dir).exists());
        let again = SecretCipher::open_or_create(&dir).expect("reuse");
        let blob = first.seal("pw").expect("seal");
        assert_eq!(again.open(&blob).expect("open"), "pw");
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn refuses_a_truncated_key_file() {
        let dir = test_dir("short-key");
        fs::write(SecretCipher::key_path(&dir), b"tiny").expect("write");
        assert!(SecretCipher::open_or_create(&dir).is_err());
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    fn test_dir(name: &str) -> PathBuf {
        let mut path = std::env::temp_dir();
        path.push(format!("rediscat-secret-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("dir");
        path
    }
}
