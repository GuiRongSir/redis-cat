use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// How the client reaches the Redis deployment.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionMode {
    #[default]
    Standalone,
    Cluster,
    Sentinel,
}

/// What the address half of a profile names: a TCP host and port, or a Unix
/// domain socket on this machine. A socket speaks the same protocol and holds
/// no host or port of its own.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EndpointKind {
    #[default]
    Tcp,
    Unix,
}

/// What a database shows when it is expanded: the prefix directory tree, or a
/// flat list of every key. A per-connection browsing preference.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyViewMode {
    #[default]
    Tree,
    Flat,
}

/// Which databases the keyspace sidebar lists. `All` shows every one; `Include`
/// shows only those in `db_filter_list`; `Exclude` hides them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DbFilterMode {
    #[default]
    All,
    Include,
    Exclude,
}

/// How the keyspace sidebar presents the databases it lists. `List` gives every
/// one a row of its own; `Picker` shows one at a time behind a dropdown, with the
/// row's own tools lifted into a bar above it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DbNavMode {
    #[default]
    List,
    Picker,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionStatus {
    #[default]
    Disconnected,
    Connecting,
    Connected,
    Degraded,
    Error,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub ca_cert_path: Option<String>,
    #[serde(default)]
    pub client_cert_path: Option<String>,
    #[serde(default)]
    pub client_key_path: Option<String>,
    /// Explicitly allow invalid certificates. The UI must display a warning.
    #[serde(default)]
    pub insecure: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub private_key_path: Option<String>,
    /// Whether a password is stored in the local database.
    #[serde(default)]
    pub has_password: bool,
}

fn default_ssh_port() -> u16 {
    22
}

/// The identity an SSH server presents, in the form `ssh-keygen -l` prints it:
/// the key type plus the SHA-256 fingerprint the user is asked to compare.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostKey {
    /// The key type, e.g. `ssh-ed25519`.
    pub algorithm: String,
    /// The fingerprint, e.g. `SHA256:ldyiXa1JQakitNU5tErauu8DvWQ1dZ7aXu+rm7KQuog`.
    pub fingerprint: String,
}

impl Default for SshConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            host: String::new(),
            port: default_ssh_port(),
            username: String::new(),
            private_key_path: None,
            has_password: false,
        }
    }
}

/// One shape of key whose value the inspector keeps behind a gate. The rule is
/// carried by the connection rather than the application: what counts as a
/// secret differs between a production cluster and a local scratch database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactRule {
    /// Stable handle so a row can be toggled or removed without being rewritten.
    #[serde(default)]
    pub id: String,
    /// A Redis glob, matched against the key name alone; the value is never
    /// read to decide whether to hide it.
    pub pattern: String,
    /// A disabled rule stays in the list but hides nothing.
    #[serde(default = "default_redact_enabled")]
    pub enabled: bool,
}

impl Default for RedactRule {
    fn default() -> Self {
        Self {
            id: String::new(),
            pattern: String::new(),
            enabled: default_redact_enabled(),
        }
    }
}

fn default_redact_enabled() -> bool {
    true
}

/// A saved connection profile. The Redis password itself is never part of
/// this struct; it lives encrypted in the local database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    #[serde(default)]
    pub id: Uuid,
    pub name: String,
    #[serde(default)]
    pub group: Option<String>,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    /// Whether the address above is a TCP endpoint or a socket path is held in
    /// `socket_path`. `Tcp` is what every profile written before sockets existed
    /// already means.
    #[serde(default)]
    pub endpoint: EndpointKind,
    /// The socket file a `Unix` profile connects through; ignored on TCP so
    /// switching back keeps the remembered host and port.
    #[serde(default)]
    pub socket_path: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub db: u8,
    #[serde(default)]
    pub mode: ConnectionMode,
    #[serde(default)]
    pub sentinel_master: Option<String>,
    #[serde(default)]
    pub tls: TlsConfig,
    #[serde(default)]
    pub ssh: SshConfig,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default = "default_key_delimiter")]
    pub key_delimiter: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default = "default_connect_timeout_ms")]
    pub connect_timeout_ms: u64,
    /// Ceiling for one command round trip on this connection, in milliseconds.
    /// `0` waits for the server as long as it takes; any other value abandons
    /// the wait (and reports it) once the deadline passes.
    #[serde(default)]
    pub exec_timeout_ms: u64,
    /// The `SCAN MATCH` pattern a database opens with, and the one a cleared
    /// filter falls back to. `*` (the default) means "no filter": the database
    /// opens on its tree, exactly as it did before this setting existed.
    #[serde(default = "default_key_pattern")]
    pub default_key_pattern: String,
    /// Keys a segmented keyspace scan pulls before pausing (Tiny RDM style).
    /// Reaching it stops the scan in `Paused`; the UI then offers "load more".
    #[serde(default = "default_scan_batch_size")]
    pub scan_batch_size: u64,
    #[serde(default)]
    pub has_password: bool,
    /// Whether the password may be persisted locally. When false the secret is
    /// only kept for the lifetime of the live session, never on disk.
    #[serde(default = "default_remember_password")]
    pub remember_password: bool,
    /// Per-database display names, keyed by the database index as a string.
    /// A database with no entry (or a blank one) is shown as `db{index}`.
    #[serde(default)]
    pub db_aliases: BTreeMap<String, String>,
    /// Whether an expanded database opens on the prefix tree or a flat list.
    #[serde(default)]
    pub default_key_view: KeyViewMode,
    /// Which databases the sidebar lists (see `DbFilterMode`).
    #[serde(default)]
    pub db_filter_mode: DbFilterMode,
    /// The database indexes the filter acts on, as chosen with `db_filter_mode`.
    #[serde(default)]
    pub db_filter_list: Vec<u8>,
    /// Whether the sidebar lists every database or one at a time behind a picker.
    #[serde(default)]
    pub db_nav_mode: DbNavMode,
    /// Key shapes whose values stay behind a gate. Empty (the default) means no
    /// value is hidden on this connection.
    #[serde(default)]
    pub redact_rules: Vec<RedactRule>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

fn default_port() -> u16 {
    6379
}

fn default_key_delimiter() -> String {
    ":".to_string()
}

fn default_connect_timeout_ms() -> u64 {
    60_000
}

fn default_key_pattern() -> String {
    "*".to_string()
}

fn default_scan_batch_size() -> u64 {
    10_000
}

fn default_remember_password() -> bool {
    true
}

impl Default for ConnectionProfile {
    fn default() -> Self {
        Self {
            id: Uuid::nil(),
            name: String::new(),
            group: None,
            host: "127.0.0.1".to_string(),
            port: default_port(),
            endpoint: EndpointKind::Tcp,
            socket_path: None,
            username: None,
            db: 0,
            mode: ConnectionMode::Standalone,
            sentinel_master: None,
            tls: TlsConfig::default(),
            ssh: SshConfig::default(),
            read_only: false,
            key_delimiter: default_key_delimiter(),
            color: None,
            connect_timeout_ms: default_connect_timeout_ms(),
            exec_timeout_ms: 0,
            default_key_pattern: default_key_pattern(),
            scan_batch_size: default_scan_batch_size(),
            has_password: false,
            remember_password: default_remember_password(),
            db_aliases: BTreeMap::new(),
            default_key_view: KeyViewMode::default(),
            db_filter_mode: DbFilterMode::default(),
            db_filter_list: Vec::new(),
            db_nav_mode: DbNavMode::default(),
            redact_rules: Vec::new(),
            created_at: 0,
            updated_at: 0,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    #[serde(default)]
    pub redis_version: String,
    #[serde(default)]
    pub has_json: bool,
    #[serde(default)]
    pub has_search: bool,
    #[serde(default)]
    pub has_timeseries: bool,
    #[serde(default)]
    pub has_bloom: bool,
    #[serde(default)]
    pub supports_scan_type: bool,
    #[serde(default)]
    pub supports_client_kill_id: bool,
    #[serde(default)]
    pub supports_sharded_pubsub: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRuntime {
    pub id: Uuid,
    pub status: ConnectionStatus,
    #[serde(default)]
    pub server_version: Option<String>,
    pub mode: ConnectionMode,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default = "default_databases")]
    pub databases: u16,
    #[serde(default)]
    pub latency_ms: Option<u64>,
    #[serde(default)]
    pub capabilities: Capabilities,
    #[serde(default)]
    pub last_error: Option<String>,
}

fn default_databases() -> u16 {
    16
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PingResult {
    pub latency_ms: u64,
    #[serde(default)]
    pub server_version: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default = "default_databases")]
    pub databases: u16,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_defaults_are_frontend_friendly() {
        let profile = ConnectionProfile::default();
        assert_eq!(profile.port, 6379);
        assert_eq!(profile.db, 0);
        assert_eq!(profile.key_delimiter, ":");
        assert_eq!(profile.connect_timeout_ms, 60_000);
        assert_eq!(profile.exec_timeout_ms, 0);
        assert_eq!(profile.default_key_pattern, "*");
        assert_eq!(profile.ssh.port, 22);
        assert_eq!(profile.mode, ConnectionMode::Standalone);
        assert!(profile.db_aliases.is_empty());
        assert_eq!(profile.default_key_view, KeyViewMode::Tree);
        assert_eq!(profile.db_filter_mode, DbFilterMode::All);
        assert!(profile.db_filter_list.is_empty());
    }

    #[test]
    fn profile_round_trips_as_camel_case() {
        let profile = ConnectionProfile {
            name: "Local".into(),
            host: "127.0.0.1".into(),
            ..ConnectionProfile::default()
        };
        let json = serde_json::to_string(&profile).expect("serialize");
        assert!(json.contains("\"keyDelimiter\":\":\""));
        assert!(json.contains("\"connectTimeoutMs\":60000"));
        assert!(json.contains("\"defaultKeyPattern\":\"*\""));
        assert!(json.contains("\"execTimeoutMs\":0"));
        assert!(json.contains("\"defaultKeyView\":\"tree\""));
        assert!(json.contains("\"dbFilterMode\":\"all\""));
        let decoded: ConnectionProfile = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded, profile);
    }
}
