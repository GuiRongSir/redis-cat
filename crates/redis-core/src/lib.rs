//! Redis connection and command primitives shared by the desktop app and CLI.

mod acl;
mod cluster;
mod cluster_ops;
mod command;
mod dump;
mod error;
mod info;
mod metrics;
mod migrate;
mod monitor;
mod payload;
mod pubsub;
mod rebuild;
mod sentinel;
mod server;
mod session;
mod stream;
mod value;

pub use acl::{acl_setuser_rules, parse_acl_list};
pub use cluster::{build_cluster_topology, node_profile, parse_node_address};
pub use cluster_ops::{MIGRATE_BATCH, MigrateAuth, move_candidates, pick_slots, reshard_step};
pub use command::{is_write_command, parse_command_line};
pub use dump::{KeyDump, RestoreOutcome, RestoreRefusal};
pub use error::CoreError;
pub use info::InfoSnapshot;
pub use metrics::metric_sample;
pub use migrate::{
    COPY_SUFFIX, ChunkPlan, DEFAULT_RATE, KeyCopy, MAX_CONFLICTS, MAX_FAILURES, MIGRATE_CHUNK,
    MigrationOptions, MigrationTally, SAMPLE_KEYS, SCAN_COUNT, TTL_TOLERANCE_MS, copy_name,
    pace_delay, plan_chunk, ttl_within, verify_verdict,
};
pub use monitor::{MonitorSource, PREVIEW_LIMIT, parse_monitor_line};
pub use payload::PayloadFault;
pub use pubsub::Subscriber;
pub use rebuild::{CopyFailure, MAX_REBUILD_STRING, REBUILD_CHUNK};
pub use session::{
    CommandArg, ConnectSecrets, RedisSession, ScanBatch, SessionConnection, build_redis_url,
    test_connection,
};
