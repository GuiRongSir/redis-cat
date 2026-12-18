use std::sync::{Arc, Mutex};

use redis_rdb::RdbIndex;

use crate::license::LicenseRuntime;
use crate::runtime::{
    BulkRegistry, JobRegistry, KeyspaceRegistry, MetricsCollector, MigrationRegistry,
    MonitorRegistry, PubSubRegistry, SessionRegistry,
};
use crate::storage::secret::SecretCipher;
use crate::storage::sqlite::ProfileStore;

pub struct AppState {
    pub profiles: Arc<ProfileStore>,
    pub secrets: SecretCipher,
    pub sessions: Arc<SessionRegistry>,
    pub keyspaces: Arc<KeyspaceRegistry>,
    pub pubsub: Arc<PubSubRegistry>,
    pub monitors: Arc<MonitorRegistry>,
    pub metrics: Arc<MetricsCollector>,
    pub archive: Arc<JobRegistry>,
    /// Bulk deletes and expiries running on their own tasks.
    pub bulk: Arc<BulkRegistry>,
    /// Walks copying keys between two live databases, and the cursors of the ones
    /// that stopped partway so they can be resumed.
    pub migrate: Arc<MigrationRegistry>,
    /// The dump opened in the offline panel, if one is open. The index holds the
    /// file's bytes, so exactly one may be in memory at a time.
    pub rdb: Arc<Mutex<Option<RdbIndex>>>,
    /// Current edition and the local files that back it.
    pub license: Arc<LicenseRuntime>,
}

impl AppState {
    pub fn new(profiles: ProfileStore, secrets: SecretCipher) -> Self {
        Self {
            profiles: Arc::new(profiles),
            secrets,
            sessions: Arc::new(SessionRegistry::new()),
            keyspaces: Arc::new(KeyspaceRegistry::new()),
            pubsub: Arc::new(PubSubRegistry::new()),
            monitors: Arc::new(MonitorRegistry::new()),
            metrics: Arc::new(MetricsCollector::new()),
            archive: Arc::new(JobRegistry::new()),
            bulk: Arc::new(BulkRegistry::new()),
            migrate: Arc::new(MigrationRegistry::new()),
            rdb: Arc::new(Mutex::new(None)),
            license: Arc::new(LicenseRuntime::unactivated(String::new())),
        }
    }
}
