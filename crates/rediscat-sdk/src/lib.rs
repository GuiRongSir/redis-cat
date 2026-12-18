//! Shared data transfer objects for the Redis Cat desktop client.
//!
//! This crate must stay free of Tauri and Redis dependencies so it can be
//! reused by the CLI and by integration tests.

pub mod acl;
pub mod analysis;
pub mod cluster;
pub mod codec;
pub mod command;
pub mod connection;
pub mod edition;
pub mod error;
pub mod favorite;
pub mod jobs;
pub mod key_version;
pub mod keyspace;
pub mod metrics;
pub mod migrate;
pub mod monitor;
pub mod pubsub;
pub mod rdb;
pub mod saved_key;
pub mod sentinel;
pub mod server;
pub mod stream;
pub mod value;

pub use acl::{AclUser, AclUserDraft};
pub use analysis::{AnalysisKeyView, AnalysisTypeBucket, AnalysisWindow};
pub use cluster::{
    ClusterNode, ClusterRole, ClusterTopology, KeySlotInfo, ReshardPlan, ReshardStep, SlotMove,
    SlotRange,
};
pub use codec::{CodecDecodeItem, CodecDecodeRequest, CodecDecodeResponse};
pub use command::{CommandResult, CommandValue, KeyValue};
pub use connection::{
    Capabilities, ConnectionMode, ConnectionProfile, ConnectionRuntime, ConnectionStatus,
    DbFilterMode, EndpointKind, KeyViewMode, PingResult, RedactRule, SshConfig, SshHostKey,
    TlsConfig,
};
pub use edition::{
    Edition, EditionCapabilities, EditionCapability, EditionLimits, LicenseGrant, LicenseInfo,
    LicensePayload, LicenseVerdict,
};
pub use error::{ErrorCode, IpcError};
pub use favorite::FavoriteCommand;
pub use jobs::{JobCounts, JobKind, JobNote, JobRecord, JobStart, JobStatus, JobsQuery};
pub use key_version::{
    DEFAULT_KEY_VERSION_LIMIT, KeyVersionRecord, KeyVersionSettings, MAX_KEY_VERSION_LIMIT,
    MAX_KEY_VERSION_NOTE_CHARS, clamp_note,
};
pub use keyspace::{
    IndexProgress, KeyMeta, KeyPage, KeyQuery, KeySearchPage, KeySummary, KeyType, KeysUnderResult,
    KeyspaceStatus, TreeFilter, TreeNodeView, TreePage,
};
pub use metrics::MetricSample;
pub use migrate::{
    MigrateRun, MigrateTask, MigrateTaskView, MigrationConflict, MigrationEstimate,
    MigrationFailure, MigrationMode, MigrationProgress, MigrationRequest, MigrationResult,
    RunStatus, StartedMigration, StoppedMigration,
};
pub use monitor::{MonitorBatch, MonitorLine};
pub use pubsub::{PubSubChannelStat, PubSubMessage, PubSubOverview, PubSubSubscription};
pub use rdb::{
    RdbAux, RdbDatabase, RdbExpiry, RdbKey, RdbKeyPage, RdbKeyQuery, RdbReport, RdbTreeNode,
    RdbTreePage, RdbTreeQuery, RdbTypeCount, RdbUnsupported, RdbValue,
};
pub use saved_key::{SavedKey, SavedKeysChanged};
pub use sentinel::{SentinelMaster, SentinelPeer, SentinelReplica, SentinelTopology};
pub use server::{ClientInfo, ConfigEntry, SlowlogEntry};
pub use stream::{StreamConsumerInfo, StreamGroupInfo, StreamPendingEntry};
pub use value::{
    BundleEntry, GeoRow, HashEntry, StreamEntry, StringEncoding, ValueBundle, ValueEnvelope,
    ValueFilter, ValueFilterScope, ValueMatchMode, ValuePage, ValueScoreFilter,
    ValueScoreRangeKind, ValueStreamFilter, ValueStreamRangeKind, ValueWriteOp, ZSetEntry,
};
