use std::collections::HashMap;

use parking_lot::RwLock;
use redis_core::RedisSession;
use rediscat_sdk::{ConnectionProfile, ConnectionRuntime, ConnectionStatus, PingResult};
use uuid::Uuid;

/// Builds the runtime view of a freshly handshaked connection.
pub fn build_runtime(
    id: Uuid,
    profile: &ConnectionProfile,
    description: &PingResult,
) -> ConnectionRuntime {
    ConnectionRuntime {
        id,
        status: ConnectionStatus::Connected,
        server_version: description.server_version.clone(),
        mode: profile.mode,
        role: description.role.clone(),
        databases: description.databases,
        latency_ms: Some(description.latency_ms),
        capabilities: rediscat_sdk::Capabilities {
            redis_version: description.server_version.clone().unwrap_or_default(),
            ..Default::default()
        },
        last_error: None,
    }
}

/// Runtime registry: connection-level facts plus one Redis session per
/// `(connection, database)`.
///
/// A single multiplexed `ConnectionManager` is pinned to the database it was
/// opened against (via the URL path); reading or scanning another database
/// while a shared session stays selected elsewhere would interleave commands
/// unsafely. So every database that gets browsed opens its own dedicated,
/// cached session and owns its keyspace index independently.
///
/// `RedisSession` is cheap to clone and shares the underlying pool, so
/// commands clone a handle out of the registry instead of holding the lock
/// across `await` points.
#[derive(Default)]
pub struct SessionRegistry {
    runtimes: RwLock<HashMap<Uuid, ConnectionRuntime>>,
    sessions: RwLock<HashMap<(Uuid, u8), RedisSession>>,
    /// Secrets typed at connect time for profiles that refuse to store them.
    /// They live exactly as long as the session does and never touch the disk.
    transient: RwLock<HashMap<Uuid, TransientSecrets>>,
}

/// The two secrets a connection can need, kept only while it is live.
#[derive(Default)]
struct TransientSecrets {
    redis: Option<String>,
    ssh: Option<String>,
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records the connection-level facts produced by a handshake.
    pub fn insert_runtime(&self, id: Uuid, runtime: ConnectionRuntime) {
        self.runtimes.write().insert(id, runtime);
    }

    pub fn runtime(&self, id: Uuid) -> Option<ConnectionRuntime> {
        self.runtimes.read().get(&id).cloned()
    }

    pub fn runtimes(&self) -> Vec<ConnectionRuntime> {
        self.runtimes.read().values().cloned().collect()
    }

    /// Whether a live session has been established for this connection.
    pub fn contains(&self, id: Uuid) -> bool {
        self.runtimes.read().contains_key(&id)
    }

    /// Clone out the session handle for one `(connection, database)`.
    pub fn get_session(&self, id: Uuid, db: u8) -> Option<RedisSession> {
        self.sessions.read().get(&(id, db)).cloned()
    }

    /// Clone out any cached session for a connection. Server-wide commands
    /// (`INFO keyspace`) report every database regardless of which one the
    /// socket is pinned to, so this avoids opening a dedicated connection.
    pub fn any_session(&self, id: Uuid) -> Option<RedisSession> {
        self.sessions
            .read()
            .iter()
            .find(|((conn, _), _)| *conn == id)
            .map(|(_, session)| session.clone())
    }

    /// Cache a freshly opened per-database session.
    pub fn insert_session(&self, id: Uuid, db: u8, session: RedisSession) {
        self.sessions.write().insert((id, db), session);
    }

    /// Forget one database's session, so the next call opens a fresh socket
    /// instead of reusing one whose state was changed from under it.
    pub fn drop_session(&self, id: Uuid, db: u8) -> bool {
        self.sessions.write().remove(&(id, db)).is_some()
    }

    /// Keeps an unsaved password for the lifetime of the live session.
    pub fn set_transient_password(&self, id: Uuid, password: Option<String>) {
        self.update_transient(id, |secrets| secrets.redis = password);
    }

    pub fn transient_password(&self, id: Uuid) -> Option<String> {
        self.transient
            .read()
            .get(&id)
            .and_then(|secrets| secrets.redis.clone())
    }

    /// The SSH login password, or the passphrase of the private key.
    pub fn set_transient_ssh_secret(&self, id: Uuid, secret: Option<String>) {
        self.update_transient(id, |secrets| secrets.ssh = secret);
    }

    pub fn transient_ssh_secret(&self, id: Uuid) -> Option<String> {
        self.transient
            .read()
            .get(&id)
            .and_then(|secrets| secrets.ssh.clone())
    }

    /// Writes one slot and drops the entry once neither secret is left, so an
    /// ended prompt leaves nothing behind to find later.
    fn update_transient(&self, id: Uuid, change: impl FnOnce(&mut TransientSecrets)) {
        let mut all = self.transient.write();
        let entry = all.entry(id).or_default();
        change(entry);
        if entry.redis.is_none() && entry.ssh.is_none() {
            all.remove(&id);
        }
    }

    /// Drops the connection's runtime plus every per-database session.
    /// Returns whether a live session existed for the connection.
    pub fn remove(&self, id: Uuid) -> bool {
        // Drop all `(id, *)` sessions before the runtime so `contains` flips
        // to false in one step for any concurrent reader.
        self.sessions.write().retain(|(conn, _), _| *conn != id);
        self.transient.write().remove(&id);
        self.runtimes.write().remove(&id).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> ConnectionProfile {
        ConnectionProfile {
            name: "Local".into(),
            host: "127.0.0.1".into(),
            ..ConnectionProfile::default()
        }
    }

    fn description() -> PingResult {
        PingResult {
            latency_ms: 3,
            server_version: Some("7.2.4".into()),
            role: Some("master".into()),
            databases: 16,
        }
    }

    #[test]
    fn runtime_starts_empty() {
        let registry = SessionRegistry::new();
        assert!(registry.runtimes().is_empty());
        assert!(!registry.remove(Uuid::new_v4()));
        assert!(registry.runtime(Uuid::new_v4()).is_none());
        assert!(!registry.contains(Uuid::new_v4()));
        assert!(registry.get_session(Uuid::new_v4(), 0).is_none());
    }

    #[test]
    fn remove_drops_runtime_and_all_db_sessions() {
        let id = Uuid::new_v4();
        let registry = SessionRegistry::new();
        registry.insert_runtime(id, build_runtime(id, &profile(), &description()));
        assert!(registry.contains(id));
        assert!(registry.remove(id));
        assert!(!registry.contains(id));
        assert!(registry.runtime(id).is_none());
    }

    #[test]
    fn transient_password_dies_with_the_session() {
        let id = Uuid::new_v4();
        let registry = SessionRegistry::new();
        assert_eq!(registry.transient_password(id), None);
        registry.set_transient_password(id, Some("typed-at-connect".into()));
        assert_eq!(
            registry.transient_password(id).as_deref(),
            Some("typed-at-connect")
        );
        registry.insert_runtime(id, build_runtime(id, &profile(), &description()));
        assert!(registry.remove(id));
        assert_eq!(registry.transient_password(id), None);
    }

    #[test]
    fn build_runtime_marks_connection_as_connected() {
        let id = Uuid::new_v4();
        let runtime = build_runtime(id, &profile(), &description());
        assert_eq!(runtime.id, id);
        assert_eq!(runtime.status, ConnectionStatus::Connected);
        assert_eq!(runtime.mode, rediscat_sdk::ConnectionMode::Standalone);
        assert_eq!(runtime.server_version.as_deref(), Some("7.2.4"));
        assert_eq!(runtime.role.as_deref(), Some("master"));
        assert_eq!(runtime.databases, 16);
        assert_eq!(runtime.latency_ms, Some(3));
        assert_eq!(runtime.capabilities.redis_version, "7.2.4");
        assert_eq!(runtime.last_error, None);
    }

    #[test]
    fn runtime_serializes_for_the_frontend() {
        let runtime = build_runtime(Uuid::new_v4(), &profile(), &description());
        let json = serde_json::to_value(&runtime).expect("serialize");
        assert_eq!(json["status"], "connected");
        assert_eq!(json["serverVersion"], "7.2.4");
        assert_eq!(json["latencyMs"], 3);
        assert!(json.get("lastError").is_some());
    }
}
