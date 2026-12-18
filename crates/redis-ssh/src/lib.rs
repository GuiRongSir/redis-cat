//! SSH tunnels for Redis connections.
//!
//! A tunnel owns a listener on loopback and turns every connection accepted
//! there into one `direct-tcpip` channel of a single SSH session. The Redis
//! client keeps speaking plain Redis to `127.0.0.1`, which means the connection
//! code in `redis-core` needs no SSH support at all — it just gets a different
//! port to dial.
//!
//! Server identity is checked the way OpenSSH checks it: against
//! `~/.ssh/known_hosts`. A host that was never learned is refused with its
//! fingerprint instead of being trusted on sight, and a host whose key changed
//! is refused outright, because that is what interception looks like.

use std::borrow::Cow;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rediscat_sdk::SshConfig;
use russh::client::{self, Handle};
use russh::keys::known_hosts::{
    check_known_hosts_path, known_host_keys_path, learn_known_hosts_path,
};
use russh::keys::{
    HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate, load_secret_key,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

/// How long the tunnel waits for the SSH server to answer, unless told otherwise.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);

/// How often an idle session is poked so a dead bastion is noticed.
const KEEPALIVE: Duration = Duration::from_secs(30);

/// The identity a server presents, in the form `ssh-keygen -l` prints it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKey {
    /// The key type, e.g. `ssh-ed25519`.
    pub algorithm: String,
    /// The SHA-256 fingerprint, e.g. `SHA256:ldyiXa1JQakitNU5tErauu8DvWQ1dZ7aXu+rm7KQuog`.
    pub fingerprint: String,
}

impl HostKey {
    fn of(key: &PublicKey) -> Self {
        Self {
            algorithm: key.algorithm().to_string(),
            fingerprint: key.fingerprint(HashAlg::Sha256).to_string(),
        }
    }
}

#[derive(Debug, Error)]
pub enum SshError {
    #[error(
        "the SSH host {host}:{port} is not in {known_hosts}; it presented a {algorithm} key with fingerprint {fingerprint}"
    )]
    UnknownHostKey {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
        known_hosts: String,
    },
    #[error(
        "the SSH host {host}:{port} presented {fingerprint}, but line {line} of {known_hosts} records a different key"
    )]
    HostKeyChanged {
        host: String,
        port: u16,
        fingerprint: String,
        known_hosts: String,
        line: usize,
    },
    #[error(
        "the SSH host {host}:{port} answered with {actual} instead of the confirmed {expected}"
    )]
    HostKeyMoved {
        host: String,
        port: u16,
        expected: String,
        actual: String,
    },
    #[error("the SSH server did not present a host key")]
    NoHostKey,
    #[error("the SSH server {host}:{port} refused the login for {user}")]
    LoginRefused {
        host: String,
        port: u16,
        user: String,
    },
    #[error("an SSH tunnel needs the address of its SSH host")]
    MissingHost,
    #[error("an SSH tunnel needs the user to log in as")]
    MissingUser,
    #[error("the private key {path} could not be read: {source}")]
    PrivateKey {
        path: String,
        source: russh::keys::Error,
    },
    #[error(transparent)]
    KnownHosts(#[from] russh::keys::Error),
    #[error(transparent)]
    Transport(#[from] russh::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("the SSH host did not answer within {0:?}")]
    Timeout(Duration),
}

impl SshError {
    /// Whether the failure was about who the server is, rather than about what
    /// it answered. The UI offers to look at (and record) the key for these.
    pub fn is_host_key(&self) -> bool {
        matches!(
            self,
            Self::UnknownHostKey { .. } | Self::HostKeyChanged { .. } | Self::HostKeyMoved { .. }
        )
    }

    /// Whether the host answered and turned the credentials away, which means
    /// the secret is missing or stale rather than the tunnel being broken.
    pub fn is_login(&self) -> bool {
        matches!(self, Self::LoginRefused { .. })
    }
}

/// The SSH side of a tunnel: where to connect, as whom, and what to trust.
pub struct SshEndpoint<'a> {
    config: &'a SshConfig,
    /// The login password, or the passphrase of the private key when one is set.
    secret: Option<&'a str>,
    known_hosts: PathBuf,
    timeout: Duration,
}

impl<'a> SshEndpoint<'a> {
    pub fn new(config: &'a SshConfig, secret: Option<&'a str>) -> Self {
        Self {
            config,
            secret,
            known_hosts: default_known_hosts(),
            timeout: DEFAULT_TIMEOUT,
        }
    }

    #[must_use]
    pub fn with_known_hosts(mut self, path: PathBuf) -> Self {
        self.known_hosts = path;
        self
    }

    #[must_use]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// The file this machine records trusted host keys in.
    pub fn known_hosts(&self) -> &Path {
        &self.known_hosts
    }

    /// Settle the answer to every question that has one before a socket opens:
    /// an empty host would only fail later, and much less clearly.
    ///
    /// The user is not checked here: reading a host key needs no login, so a
    /// fingerprint can be shown before the account is known. `sign_in` refuses
    /// a blank user before it authenticates.
    fn ready(&self) -> Result<Ready, SshError> {
        let host = self.config.host.trim();
        if host.is_empty() {
            return Err(SshError::MissingHost);
        }
        let user = self.config.username.trim();
        let port = if self.config.port == 0 {
            22
        } else {
            self.config.port
        };
        // A password is used exactly as typed; only "nothing was typed" is
        // filtered out, since leading spaces are legitimate in a passphrase.
        let secret = self.secret.filter(|value| !value.is_empty());
        let key_path = self
            .config
            .private_key_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty());
        let auth = match key_path {
            Some(path) => Auth::Key {
                path: PathBuf::from(path),
                passphrase: secret.map(str::to_owned),
            },
            None => match secret {
                Some(password) => Auth::Password(password.to_owned()),
                None => Auth::None,
            },
        };
        Ok(Ready {
            host: host.to_owned(),
            port,
            user: user.to_owned(),
            auth,
            known_hosts: self.known_hosts.clone(),
        })
    }
}

/// A validated endpoint: every field is known to be usable.
struct Ready {
    host: String,
    port: u16,
    user: String,
    auth: Auth,
    known_hosts: PathBuf,
}

/// How to prove the SSH user's identity.
enum Auth {
    /// A private key file, optionally unlocked by a passphrase.
    Key {
        path: PathBuf,
        passphrase: Option<String>,
    },
    Password(String),
    /// No credentials at all, which servers that trust the client's address allow.
    None,
}

/// A running tunnel. Dropping it stops the listener and closes the session.
pub struct SshTunnel {
    local_port: u16,
    task: JoinHandle<()>,
}

impl SshTunnel {
    /// Sign in and start forwarding. `target` is where connections land, as the
    /// SSH host resolves it — a Redis server behind a bastion is usually just
    /// `127.0.0.1:6379` on that host.
    pub async fn open(
        endpoint: &SshEndpoint<'_>,
        target_host: &str,
        target_port: u16,
    ) -> Result<Self, SshError> {
        let ready = endpoint.ready()?;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let local_port = listener.local_addr()?.port();
        let session = Arc::new(sign_in(&ready, endpoint.timeout).await?);
        let target = (target_host.to_owned(), target_port);
        let task = tokio::spawn(accept_loop(listener, session, target));
        Ok(Self { local_port, task })
    }

    /// The loopback port a Redis client should dial.
    pub fn local_port(&self) -> u16 {
        self.local_port
    }
}

impl Drop for SshTunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Read the host key a server presents, without signing in.
///
/// The first connection to a host needs the fingerprint before anything is
/// trusted, so this handshake deliberately accepts whatever answers and hands
/// the key back for the user to compare.
pub async fn probe_host_key(endpoint: &SshEndpoint<'_>) -> Result<HostKey, SshError> {
    let ready = endpoint.ready()?;
    let key = handshake(&ready, endpoint.timeout).await?;
    Ok(HostKey::of(&key))
}

/// Record `confirmed` as this host's key, so later connections can verify it.
///
/// The server is asked again, and what it offers has to be exactly what the
/// user confirmed: a host that changes between the two answers is an error, not
/// something to quietly write down.
pub async fn trust_host_key(
    endpoint: &SshEndpoint<'_>,
    confirmed: &HostKey,
) -> Result<HostKey, SshError> {
    let ready = endpoint.ready()?;
    let key = handshake(&ready, endpoint.timeout).await?;
    let offered = HostKey::of(&key);
    if &offered != confirmed {
        return Err(SshError::HostKeyMoved {
            host: ready.host.clone(),
            port: ready.port,
            expected: confirmed.fingerprint.clone(),
            actual: offered.fingerprint,
        });
    }
    let already = known_host_keys_path(&ready.host, ready.port, &ready.known_hosts)?
        .into_iter()
        .any(|(_, known)| known == key);
    if !already {
        learn_known_hosts_path(&ready.host, ready.port, &key, &ready.known_hosts)?;
    }
    Ok(offered)
}

async fn sign_in(ready: &Ready, timeout: Duration) -> Result<Handle<Verifier>, SshError> {
    if ready.user.is_empty() {
        return Err(SshError::MissingUser);
    }
    let verifier = Verifier {
        host: ready.host.clone(),
        port: ready.port,
        known_hosts: ready.known_hosts.clone(),
    };
    let config = Arc::new(client_config());
    let connecting = client::connect(config, (ready.host.as_str(), ready.port), verifier);
    let mut session = tokio::time::timeout(timeout, connecting)
        .await
        .map_err(|_| SshError::Timeout(timeout))??;

    let accepted = match &ready.auth {
        Auth::Key { path, passphrase } => {
            let key = load_secret_key(path, passphrase.as_deref()).map_err(|source| {
                SshError::PrivateKey {
                    path: path.display().to_string(),
                    source,
                }
            })?;
            // RSA signatures come in two hashes; ask the server which one it
            // takes before offering the key, or the signature is rejected.
            let hash = session.best_supported_rsa_hash().await?.flatten();
            session
                .authenticate_publickey(
                    ready.user.as_str(),
                    PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                )
                .await?
                .success()
        }
        Auth::Password(password) => session
            .authenticate_password(ready.user.as_str(), password)
            .await?
            .success(),
        Auth::None => session
            .authenticate_none(ready.user.as_str())
            .await?
            .success(),
    };
    if !accepted {
        return Err(SshError::LoginRefused {
            host: ready.host.clone(),
            port: ready.port,
            user: ready.user.clone(),
        });
    }
    Ok(session)
}

async fn handshake(ready: &Ready, timeout: Duration) -> Result<PublicKey, SshError> {
    let slot = Arc::new(tokio::sync::Mutex::new(None));
    let capturer = Capturer {
        slot: Arc::clone(&slot),
    };
    let config = Arc::new(client_config());
    let connecting = client::connect(config, (ready.host.as_str(), ready.port), capturer);
    let session = tokio::time::timeout(timeout, connecting)
        .await
        .map_err(|_| SshError::Timeout(timeout))??;
    let key = slot.lock().await.clone();
    // Dropping the handle disconnects before any login would be attempted.
    drop(session);
    key.ok_or(SshError::NoHostKey)
}

async fn accept_loop(listener: TcpListener, session: Arc<Handle<Verifier>>, target: (String, u16)) {
    loop {
        let (socket, origin) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(error) => {
                tracing::debug!(%error, "ssh tunnel stopped accepting");
                break;
            }
        };
        let session = Arc::clone(&session);
        let target = target.clone();
        tokio::spawn(async move {
            if let Err(error) = forward(socket, session, target, origin).await {
                tracing::debug!(%error, "ssh channel ended with a failure");
            }
        });
    }
}

async fn forward(
    mut socket: TcpStream,
    session: Arc<Handle<Verifier>>,
    (host, port): (String, u16),
    origin: SocketAddr,
) -> Result<(), SshError> {
    let channel = session
        .channel_open_direct_tcpip(
            host,
            u32::from(port),
            origin.ip().to_string(),
            u32::from(origin.port()),
        )
        .await?;
    let mut remote = channel.into_stream();
    tokio::io::copy_bidirectional(&mut socket, &mut remote).await?;
    Ok(())
}

fn client_config() -> client::Config {
    client::Config {
        // A tunnel carries interactive round trips, so a delayed packet is a
        // delayed keystroke, not a saved syscall.
        nodelay: true,
        keepalive_interval: Some(KEEPALIVE),
        keepalive_max: 3,
        ..client::Config::default()
    }
}

/// Verifies the server against `known_hosts`; anything else is refused.
struct Verifier {
    host: String,
    port: u16,
    known_hosts: PathBuf,
}

impl client::Handler for Verifier {
    type Error = SshError;

    async fn check_server_key(
        &mut self,
        presented: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let key = presented_key(presented);
        match check_known_hosts_path(&self.host, self.port, &key, &self.known_hosts) {
            Ok(true) => Ok(true),
            Ok(false) => {
                let offered = HostKey::of(&key);
                Err(SshError::UnknownHostKey {
                    host: self.host.clone(),
                    port: self.port,
                    algorithm: offered.algorithm,
                    fingerprint: offered.fingerprint,
                    known_hosts: self.known_hosts.display().to_string(),
                })
            }
            Err(russh::keys::Error::KeyChanged { line }) => Err(SshError::HostKeyChanged {
                host: self.host.clone(),
                port: self.port,
                fingerprint: HostKey::of(&key).fingerprint,
                known_hosts: self.known_hosts.display().to_string(),
                line,
            }),
            Err(error) => Err(SshError::KnownHosts(error)),
        }
    }
}

/// Accepts whatever answers and hands the key back, for the trust prompt.
struct Capturer {
    slot: Arc<tokio::sync::Mutex<Option<PublicKey>>>,
}

impl client::Handler for Capturer {
    type Error = SshError;

    async fn check_server_key(
        &mut self,
        presented: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        *self.slot.lock().await = Some(presented_key(presented).into_owned());
        Ok(true)
    }
}

/// The bare key behind whatever the server offered. A host certificate is
/// normally verified through the CA that signed it, which `known_hosts` only
/// expresses with `@cert-authority` lines this client does not read; the key
/// the certificate wraps is the identity left to compare.
fn presented_key(presented: &PublicKeyOrCertificate) -> Cow<'_, PublicKey> {
    match presented {
        PublicKeyOrCertificate::PublicKey { key, .. } => Cow::Borrowed(key),
        PublicKeyOrCertificate::Certificate(certificate) => {
            Cow::Owned(PublicKey::from(certificate.public_key().clone()))
        }
    }
}

/// `~/.ssh/known_hosts`, which is where OpenSSH itself looks.
fn default_known_hosts() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default()
        .join(".ssh")
        .join("known_hosts")
}

#[cfg(test)]
mod tests {
    use russh::keys::parse_public_key_base64;

    use super::*;

    const ED25519: &str = "AAAAC3NzaC1lZDI1NTE5AAAAILagOJFgwaMNhBWQINinKOXmqS4Gh5NgxgriXwdOoINJ";

    fn endpoint<'a>(ssh: &'a SshConfig, secret: Option<&'a str>) -> SshEndpoint<'a> {
        SshEndpoint::new(ssh, secret)
    }

    fn addressed() -> SshConfig {
        SshConfig {
            enabled: true,
            host: "bastion.example.com".into(),
            port: 2222,
            username: "deploy".into(),
            ..SshConfig::default()
        }
    }

    #[test]
    fn fingerprints_are_printed_the_way_openssh_prints_them() {
        let key = parse_public_key_base64(ED25519).expect("key");
        let identity = HostKey::of(&key);
        assert_eq!(identity.algorithm, "ssh-ed25519");
        assert_eq!(
            identity.fingerprint,
            "SHA256:ldyiXa1JQakitNU5tErauu8DvWQ1dZ7aXu+rm7KQuog"
        );
    }

    #[test]
    fn a_password_is_used_exactly_as_typed() {
        let ssh = addressed();
        let ready = endpoint(&ssh, Some(" spaced pass phrase "))
            .ready()
            .expect("ready");
        match &ready.auth {
            Auth::Password(password) => assert_eq!(password, " spaced pass phrase "),
            _ => panic!("a password without a key path is a password login"),
        }
    }

    #[test]
    fn a_key_path_turns_the_secret_into_its_passphrase() {
        let mut ssh = addressed();
        ssh.private_key_path = Some("/home/deploy/.ssh/id_ed25519".into());
        let ready = endpoint(&ssh, Some("unlock")).ready().expect("ready");
        match &ready.auth {
            Auth::Key { path, passphrase } => {
                assert_eq!(path, &PathBuf::from("/home/deploy/.ssh/id_ed25519"));
                assert_eq!(passphrase.as_deref(), Some("unlock"));
            }
            _ => panic!("a key path is a key login"),
        }
    }

    #[test]
    fn a_blank_secret_logs_in_without_credentials() {
        let ssh = addressed();
        let ready = endpoint(&ssh, Some("")).ready().expect("ready");
        assert!(matches!(ready.auth, Auth::None));
    }

    #[test]
    fn an_empty_port_falls_back_to_twenty_two() {
        let ssh = SshConfig {
            port: 0,
            ..addressed()
        };
        let ready = endpoint(&ssh, None).ready().expect("ready");
        assert_eq!(ready.port, 22);
    }

    #[test]
    fn a_tunnel_without_a_host_is_refused_before_connecting() {
        let missing_host = SshConfig {
            host: "  ".into(),
            ..addressed()
        };
        assert!(matches!(
            endpoint(&missing_host, None).ready(),
            Err(SshError::MissingHost)
        ));
    }

    #[tokio::test]
    async fn a_login_without_a_user_is_refused_before_connecting() {
        let missing_user = SshConfig {
            username: String::new(),
            ..addressed()
        };
        let ready = endpoint(&missing_user, None)
            .ready()
            .expect("reading a host key needs no user");
        assert!(matches!(
            sign_in(&ready, Duration::from_secs(1)).await,
            Err(SshError::MissingUser)
        ));
    }

    #[test]
    fn known_hosts_sits_where_openssh_keeps_it() {
        let path = default_known_hosts();
        assert!(path.ends_with(".ssh/known_hosts"), "{path:?}");
    }
}
