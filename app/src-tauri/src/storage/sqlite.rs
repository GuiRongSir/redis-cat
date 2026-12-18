use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use rediscat_sdk::{
    ConnectionProfile, FavoriteCommand, JobCounts, JobRecord, JobStatus, JobsQuery, KeyType,
    KeyVersionRecord, KeyVersionSettings, MigrateRun, MigrateTask, MigrateTaskView, RunStatus,
    SavedKey, clamp_note,
};
use rusqlite::{Connection, OptionalExtension, Row, params, params_from_iter};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const MIGRATION_V1: &str = r#"
CREATE TABLE IF NOT EXISTS connections (
    id                 TEXT PRIMARY KEY NOT NULL,
    name               TEXT NOT NULL,
    grp                TEXT,
    host               TEXT NOT NULL,
    port               INTEGER NOT NULL,
    username           TEXT,
    db                 INTEGER NOT NULL,
    mode               TEXT NOT NULL,
    sentinel_master    TEXT,
    tls_json           TEXT NOT NULL,
    ssh_json           TEXT NOT NULL,
    read_only          INTEGER NOT NULL DEFAULT 0,
    key_delimiter      TEXT NOT NULL DEFAULT ':',
    color              TEXT,
    connect_timeout_ms INTEGER NOT NULL DEFAULT 5000,
    exec_timeout_ms   INTEGER NOT NULL DEFAULT 0,
    default_key_pattern TEXT NOT NULL DEFAULT '*',
    has_password       INTEGER NOT NULL DEFAULT 0,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_connections_name ON connections (name);
"#;

// A first-class, self-referential group tree. `parent_id` is NULL for roots,
// so nesting is unbounded. `connections.grp` now stores a *group id* rather
// than a free-text group name (legacy names are migrated once on open).
const MIGRATION_V2: &str = r#"
CREATE TABLE IF NOT EXISTS groups (
    id         TEXT PRIMARY KEY NOT NULL,
    name       TEXT NOT NULL,
    parent_id  TEXT,
    sort       INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_groups_parent ON groups (parent_id);
"#;

// Append-only log of the write operations the app has performed, surfaced in
// the history panel. `conn_name` is denormalised so an entry stays readable
// after its connection is deleted. Rows are pruned by the UI (clear), never by
// TTL. `key` is quoted because it collides with a SQLite keyword.
const MIGRATION_V3: &str = r#"
CREATE TABLE IF NOT EXISTS operations (
    id         TEXT PRIMARY KEY NOT NULL,
    conn_id    TEXT NOT NULL,
    conn_name  TEXT NOT NULL,
    db         INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    "key"      TEXT,
    detail     TEXT,
    status     TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_operations_created ON operations (created_at DESC);
"#;

// User-defined value decoders, modelled on Tiny RDM: each one points at an
// external program that turns a base64 payload back into readable text (and,
// optionally, the other way). `decode_args`/`encode_args` are stored verbatim
// (a `{VALUE}` placeholder is substituted with the base64 payload at run time),
// and an empty `encode_path` means the decoder is read-only.
const MIGRATION_V4: &str = r#"
CREATE TABLE IF NOT EXISTS decoders (
    id          TEXT PRIMARY KEY NOT NULL,
    name        TEXT NOT NULL,
    decode_path TEXT NOT NULL,
    decode_args TEXT NOT NULL DEFAULT '',
    encode_path TEXT NOT NULL DEFAULT '',
    encode_args TEXT NOT NULL DEFAULT '',
    auto_decode INTEGER NOT NULL DEFAULT 0,
    sort        INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_decoders_sort ON decoders (sort ASC, name COLLATE NOCASE ASC);
"#;

// Migration kept as a task list: a task is the definition (both ends and the
// rules), and each time it runs it makes a run of its own, so the record of a
// night's walk survives the next one. A run's id is the migration job's own id,
// which is what progress and settlement name. `limit` is quoted because it
// collides with a SQLite keyword; the failures and conflicts are JSON arrays,
// capped where they are collected.
const MIGRATION_V5: &str = r#"
CREATE TABLE IF NOT EXISTS migrate_tasks (
    id              TEXT PRIMARY KEY NOT NULL,
    name            TEXT NOT NULL,
    source_id       TEXT NOT NULL,
    source_name     TEXT NOT NULL,
    source_db       INTEGER NOT NULL,
    target_id       TEXT NOT NULL,
    target_name     TEXT NOT NULL,
    target_db       INTEGER NOT NULL,
    pattern         TEXT,
    conflict        TEXT NOT NULL,
    mode            TEXT NOT NULL DEFAULT 'payload',
    keep_ttl        INTEGER NOT NULL DEFAULT 1,
    keys_per_second INTEGER NOT NULL DEFAULT 2000,
    verify          INTEGER NOT NULL DEFAULT 1,
    "limit"         INTEGER,
    all_dbs         INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_migrate_tasks_name ON migrate_tasks (name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS migrate_runs (
    id                 TEXT PRIMARY KEY NOT NULL,
    task_id            TEXT NOT NULL REFERENCES migrate_tasks (id) ON DELETE CASCADE,
    status             TEXT NOT NULL,
    started_at         INTEGER NOT NULL,
    finished_at        INTEGER,
    total              INTEGER NOT NULL DEFAULT 0,
    scanned            INTEGER NOT NULL DEFAULT 0,
    moved              INTEGER NOT NULL DEFAULT 0,
    skipped            INTEGER NOT NULL DEFAULT 0,
    failed             INTEGER NOT NULL DEFAULT 0,
    bytes              INTEGER NOT NULL DEFAULT 0,
    cursor             INTEGER NOT NULL DEFAULT 0,
    resumed_from       TEXT,
    error              TEXT,
    conflicts_json     TEXT NOT NULL DEFAULT '[]',
    failures_json      TEXT NOT NULL DEFAULT '[]',
    failures_truncated INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_migrate_runs_task ON migrate_runs (task_id, started_at DESC);
"#;

// One row per piece of work the window started, whichever kind it was: the task
// centre lists these and opens one for its details. A migration keeps its own
// run row beside this one — the run holds the cursor and the complaints, this
// holds what the list and the detail page read — and both carry the same id, so
// the two can never name different work. `detail` is the job's aim in the
// operator's terms (a file, a glob); the failures and conflicts are JSON arrays,
// capped where they are collected.
const MIGRATION_V6: &str = r#"
CREATE TABLE IF NOT EXISTS jobs (
    id                 TEXT PRIMARY KEY NOT NULL,
    kind               TEXT NOT NULL,
    title              TEXT NOT NULL DEFAULT '',
    conn               TEXT NOT NULL,
    db                 INTEGER NOT NULL,
    target_conn        TEXT,
    target_db          INTEGER,
    status             TEXT NOT NULL,
    total              INTEGER NOT NULL DEFAULT 0,
    done               INTEGER NOT NULL DEFAULT 0,
    affected           INTEGER NOT NULL DEFAULT 0,
    failed             INTEGER NOT NULL DEFAULT 0,
    bytes              INTEGER NOT NULL DEFAULT 0,
    started_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    finished_at        INTEGER,
    error              TEXT,
    detail             TEXT,
    conflicts_json     TEXT NOT NULL DEFAULT '[]',
    failures_json      TEXT NOT NULL DEFAULT '[]',
    failures_truncated INTEGER NOT NULL DEFAULT 0,
    resumable          INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_jobs_started ON jobs (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_kind ON jobs (kind, started_at DESC);
"#;

// Local snapshots of the values the client is about to change. The payload is
// the server's own DUMP bytes: opaque, type-agnostic, and RESTORE-ready. It
// stays in this database and is never sent to the webview with the list.
const MIGRATION_V7: &str = r#"
CREATE TABLE IF NOT EXISTS key_versions (
    id          TEXT PRIMARY KEY NOT NULL,
    conn_id     TEXT NOT NULL,
    db          INTEGER NOT NULL,
    "key"       TEXT NOT NULL,
    key_type    TEXT NOT NULL,
    ttl_ms      INTEGER NOT NULL,
    payload     BLOB NOT NULL,
    size        INTEGER NOT NULL,
    kind        TEXT NOT NULL,
    detail      TEXT,
    created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_key_versions_lookup
    ON key_versions (conn_id, db, "key", created_at DESC);
"#;

// A tiny key/value table for app-wide preferences that the native side also
// needs to read. Retention lives here so every write prunes with the same rule,
// whichever UI path asked for the snapshot.
const MIGRATION_V8: &str = r#"
CREATE TABLE IF NOT EXISTS app_settings (
    key   TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
);
"#;

// Version numbers used to be inferred from the list position, so pruning the
// oldest row renumbered everything above it. Store the number on the row, and
// backfill existing snapshots in the order they were written.
const MIGRATION_V9: &str = r#"
WITH numbered AS (
    SELECT rowid AS rid,
           ROW_NUMBER() OVER (
             PARTITION BY conn_id, db, "key"
             ORDER BY created_at ASC, rowid ASC
           ) AS n
    FROM key_versions
)
UPDATE key_versions
SET version_no = (SELECT n FROM numbered WHERE numbered.rid = key_versions.rowid)
WHERE version_no = 0;
"#;

const MIGRATION_V10: &str = r#"
CREATE TABLE IF NOT EXISTS command_favorites (
    id TEXT PRIMARY KEY NOT NULL,
    conn_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    command TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    shared INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_command_favorites_conn ON command_favorites (conn_id);
"#;

// Shared bookmarks are independent copies, not a flag on a connection row.
const MIGRATION_V11: &str = r#"
CREATE TABLE IF NOT EXISTS shared_favorites (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    command TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER
);
"#;

// Keys pinned to a connection and keys it has visited. Both shelves live in
// the app database only; the unique row per (connection, db, key) lets a visit
// refresh its own stamp instead of filling the list with duplicates.
const MIGRATION_V12: &str = r#"
CREATE TABLE IF NOT EXISTS key_favorites (
    id TEXT PRIMARY KEY NOT NULL,
    conn_id TEXT NOT NULL,
    db INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    at INTEGER NOT NULL,
    key_type TEXT,
    UNIQUE (conn_id, db, "key")
);
CREATE INDEX IF NOT EXISTS idx_key_favorites_conn ON key_favorites (conn_id, at DESC);

CREATE TABLE IF NOT EXISTS key_history (
    id TEXT PRIMARY KEY NOT NULL,
    conn_id TEXT NOT NULL,
    db INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    at INTEGER NOT NULL,
    key_type TEXT,
    UNIQUE (conn_id, db, "key")
);
CREATE INDEX IF NOT EXISTS idx_key_history_conn ON key_history (conn_id, at DESC);
"#;

// Passwords left the OS keychain: `connections.password` keeps an encrypted
// blob written by `storage::secret`, and `remember_password` records whether
// the owner agreed to persist it at all. Neither column is part of a profile
// handed to the UI, which only sees the `has_password` marker.

/// A node in the connection group tree. Lives entirely in the app crate; the
/// SDK profile only carries the owning group's id in its `group` field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionGroup {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub sort: i64,
}

/// A version row together with the bytes needed to put it back. The record is
/// what the UI may see; the payload leaves this process only for a restore.
#[derive(Debug, Clone)]
pub struct StoredKeyVersion {
    pub record: KeyVersionRecord,
    pub payload: Vec<u8>,
}

/// A user-defined value decoder backed by an external program. Lives in the app
/// crate like [`ConnectionGroup`]; the SDK only carries the built-in decoder ids.
///
/// The external protocol mirrors Tiny RDM: the raw payload is base64-encoded and
/// substituted for every `{VALUE}` in the args (and fed on stdin), and the
/// program answers with a base64 string on stdout. A reply starting with
/// `[RDM-ERROR]` marks failure. An empty `encode_path` means the decoder cannot
/// write values back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomDecoder {
    pub id: String,
    pub name: String,
    pub decode_path: String,
    /// Runtime arguments, one per entry. Stored in the `decode_args` TEXT column
    /// as a JSON array; `{VALUE}` in any entry is substituted with the base64
    /// payload at run time (the payload also arrives on stdin).
    #[serde(default)]
    pub decode_args: Vec<String>,
    #[serde(default)]
    pub encode_path: String,
    #[serde(default)]
    pub encode_args: Vec<String>,
    #[serde(default)]
    pub auto_decode: bool,
    #[serde(default)]
    pub sort: i64,
}

/// One recorded write operation, handed to the history panel. The `kind` is a
/// stable machine tag (e.g. `"setString"`, `"keyDelete"`, `"console"`) that the
/// UI localises; `key`/`detail` carry the human-readable operands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationRecord {
    pub id: String,
    pub conn_id: String,
    pub conn_name: String,
    pub db: i64,
    pub kind: String,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    pub status: String,
    pub created_at: i64,
}

/// What the history grid asks for: which rows survive the filters, in what
/// order, and which slice of them. Every absent field leaves its column alone,
/// so an empty query means "everything, newest first".
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OperationQuery {
    /// Keep only this connection's operations.
    pub conn_id: Option<Uuid>,
    /// Keep only these kinds; an empty list is no constraint.
    pub kinds: Vec<String>,
    /// `"ok"` or `"error"`.
    pub status: Option<String>,
    /// Inclusive lower bound on `created_at`, in epoch milliseconds.
    pub from: Option<i64>,
    /// Exclusive upper bound on `created_at`, in epoch milliseconds.
    pub to: Option<i64>,
    /// Substring matched against the key, the detail and the connection name.
    pub search: Option<String>,
    /// Column to order by. Anything unrecognised falls back to the timestamp,
    /// so the string crossing the IPC boundary can never name a column we do
    /// not offer.
    pub sort_by: Option<String>,
    /// Unset means newest first.
    pub sort_desc: Option<bool>,
    pub offset: i64,
    pub limit: i64,
}

/// One page of the log, plus how many rows the same filter matches overall so
/// the grid can render a pager without a second round trip.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationPage {
    pub rows: Vec<OperationRecord>,
    pub total: i64,
}

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("profile serialization failed: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("profile not found: {0}")]
    NotFound(String),
    #[error("invalid profile row: {0}")]
    InvalidRow(String),
    #[error("the connections table could not be upgraded: {0}")]
    Migration(rusqlite::Error),
}

/// SQLite-backed store for connection profiles.
///
/// The `password` column holds an encrypted blob written by
/// [`crate::storage::secret::SecretCipher`]; the profile structs handed to the
/// UI only carry the `has_password` marker.
pub struct ProfileStore {
    connection: Mutex<Connection>,
}

impl ProfileStore {
    pub fn open(path: &Path) -> Result<Self, StorageError> {
        let connection = Connection::open(path)?;
        Self::from_connection(connection)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, StorageError> {
        let connection = Connection::open_in_memory()?;
        Self::from_connection(connection)
    }

    fn from_connection(connection: Connection) -> Result<Self, StorageError> {
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "foreign_keys", true)?;
        connection.execute_batch(MIGRATION_V1)?;
        connection.execute_batch(MIGRATION_V2)?;
        connection.execute_batch(MIGRATION_V3)?;
        connection.execute_batch(MIGRATION_V4)?;
        connection.execute_batch(MIGRATION_V5)?;
        connection.execute_batch(MIGRATION_V6)?;
        connection.execute_batch(MIGRATION_V7)?;
        connection.execute_batch(MIGRATION_V8)?;
        add_column_to(
            &connection,
            "key_versions",
            "version_no",
            "ALTER TABLE key_versions ADD COLUMN version_no INTEGER NOT NULL DEFAULT 0",
        )?;
        connection.execute_batch(MIGRATION_V9)?;
        connection.execute_batch(MIGRATION_V10)?;
        // Bookmarks saved before titles existed keep their command as a label.
        add_column_to(
            &connection,
            "command_favorites",
            "title",
            "ALTER TABLE command_favorites ADD COLUMN title TEXT NOT NULL DEFAULT ''",
        )?;
        connection.execute(
            "UPDATE command_favorites SET title = command WHERE title = ''",
            [],
        )?;
        add_column_to(
            &connection,
            "command_favorites",
            "deleted_at",
            "ALTER TABLE command_favorites ADD COLUMN deleted_at INTEGER",
        )?;
        add_column_to(
            &connection,
            "command_favorites",
            "shared",
            "ALTER TABLE command_favorites ADD COLUMN shared INTEGER NOT NULL DEFAULT 0",
        )?;
        connection.execute_batch(MIGRATION_V11)?;
        connection.execute_batch(MIGRATION_V12)?;
        // Key shelves remember the type seen at save time so their marks do not
        // depend on a fresh keyspace read. Existing rows keep an unknown type.
        add_column_to(
            &connection,
            "key_favorites",
            "key_type",
            "ALTER TABLE key_favorites ADD COLUMN key_type TEXT",
        )?;
        add_column_to(
            &connection,
            "key_history",
            "key_type",
            "ALTER TABLE key_history ADD COLUMN key_type TEXT",
        )?;
        // Bookmarks flagged shared by the earlier model become independent
        // copies in the new shelf, keeping their ids and timestamps.
        connection.execute(
            "INSERT INTO shared_favorites (id, title, command, created_at, deleted_at)
             SELECT id, title, command, created_at, deleted_at
             FROM command_favorites
             WHERE shared = 1 AND id NOT IN (SELECT id FROM shared_favorites)",
            [],
        )?;
        // Operator notes on saved versions. Existing snapshots start unlabelled.
        add_column_to(
            &connection,
            "key_versions",
            "note",
            "ALTER TABLE key_versions ADD COLUMN note TEXT NOT NULL DEFAULT ''",
        )?;
        // A task written before "all databases" existed moves one database; the
        // flag arrives with a default rather than being inferred.
        add_column_to(
            &connection,
            "migrate_tasks",
            "all_dbs",
            "ALTER TABLE migrate_tasks ADD COLUMN all_dbs INTEGER NOT NULL DEFAULT 0",
        )?;
        ensure_secret_columns(&connection)?;
        // The SSH secret is sealed like the Redis one: a login password, or the
        // passphrase of the private key when the profile names one.
        add_column(
            &connection,
            "ssh_password",
            "ALTER TABLE connections ADD COLUMN ssh_password TEXT",
        )?;
        // Per-connection keyspace scan batch size (segmented loading). Idempotent
        // so a database written before the column gains it on first open.
        add_column(
            &connection,
            "scan_batch_size",
            "ALTER TABLE connections ADD COLUMN scan_batch_size INTEGER NOT NULL DEFAULT 10000",
        )?;
        // Per-database display aliases, stored as a JSON map keyed by the db
        // index, and the default browse view (`tree` / `flat`) for the db rows.
        // Both idempotent so older databases gain them on first open.
        add_column(
            &connection,
            "db_aliases_json",
            "ALTER TABLE connections ADD COLUMN db_aliases_json TEXT NOT NULL DEFAULT '{}'",
        )?;
        add_column(
            &connection,
            "default_key_view",
            "ALTER TABLE connections ADD COLUMN default_key_view TEXT NOT NULL DEFAULT 'tree'",
        )?;
        // Which databases the sidebar lists, and the indexes that filter acts
        // on (a JSON array). Both idempotent.
        add_column(
            &connection,
            "db_filter_mode",
            "ALTER TABLE connections ADD COLUMN db_filter_mode TEXT NOT NULL DEFAULT 'all'",
        )?;
        add_column(
            &connection,
            "db_filter_list_json",
            "ALTER TABLE connections ADD COLUMN db_filter_list_json TEXT NOT NULL DEFAULT '[]'",
        )?;
        // Whether the sidebar lists every database or one at a time behind a
        // picker. A profile written before the choice existed lists them all.
        add_column(
            &connection,
            "db_nav_mode",
            "ALTER TABLE connections ADD COLUMN db_nav_mode TEXT NOT NULL DEFAULT 'list'",
        )?;
        // The key shapes whose values stay hidden on this connection, as a JSON
        // array of `{ id, pattern, enabled }`. Idempotent like the rest, so a
        // database written before the rules moved here gains the column empty.
        add_column(
            &connection,
            "redact_rules_json",
            "ALTER TABLE connections ADD COLUMN redact_rules_json TEXT NOT NULL DEFAULT '[]'",
        )?;
        // How the address is reached (TCP host and port, or a Unix socket) and
        // the socket file itself. A profile written before sockets existed is
        // `tcp`, which is what the column's default says.
        add_column(
            &connection,
            "endpoint",
            "ALTER TABLE connections ADD COLUMN endpoint TEXT NOT NULL DEFAULT 'tcp'",
        )?;
        add_column(
            &connection,
            "socket_path",
            "ALTER TABLE connections ADD COLUMN socket_path TEXT",
        )?;
        // The command ceiling (0 = no ceiling) and the `SCAN MATCH` pattern a
        // database opens with. Both idempotent, so a database written before
        // they existed gains them on first open.
        add_column(
            &connection,
            "exec_timeout_ms",
            "ALTER TABLE connections ADD COLUMN exec_timeout_ms INTEGER NOT NULL DEFAULT 0",
        )?;
        add_column(
            &connection,
            "default_key_pattern",
            "ALTER TABLE connections ADD COLUMN default_key_pattern TEXT NOT NULL DEFAULT '*'",
        )?;
        migrate_legacy_groups(&connection)?;
        // A history written before retention existed may be larger than the
        // default. Bring it into line on open unless the user opted out.
        let retention = key_version_settings_from(&connection)?;
        if !retention.unlimited {
            prune_all_key_versions(&connection, retention.max_versions)?;
        }
        Ok(Self {
            connection: Mutex::new(connection),
        })
    }

    pub fn list(&self) -> Result<Vec<ConnectionProfile>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, name, grp, host, port, endpoint, socket_path, username, db, mode,
                    sentinel_master,
                    tls_json, ssh_json, read_only, key_delimiter, color,
                    connect_timeout_ms, exec_timeout_ms, default_key_pattern,
                    scan_batch_size, has_password, remember_password,
                    db_aliases_json, default_key_view, db_filter_mode, db_filter_list_json,
                    db_nav_mode, redact_rules_json, created_at, updated_at
             FROM connections
             ORDER BY updated_at DESC, name COLLATE NOCASE ASC",
        )?;
        let rows = statement.query_map([], row_to_profile)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Fetch a single profile.
    pub fn get(&self, id: Uuid) -> Result<Option<ConnectionProfile>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, name, grp, host, port, endpoint, socket_path, username, db, mode,
                    sentinel_master,
                    tls_json, ssh_json, read_only, key_delimiter, color,
                    connect_timeout_ms, exec_timeout_ms, default_key_pattern,
                    scan_batch_size, has_password, remember_password,
                    db_aliases_json, default_key_view, db_filter_mode, db_filter_list_json,
                    db_nav_mode, redact_rules_json, created_at, updated_at
             FROM connections WHERE id = ?1",
        )?;
        statement
            .query_row([id.to_string()], row_to_profile)
            .optional()
            .map_err(Into::into)
    }

    /// Insert or update a profile. Passwords are written separately through
    /// [`ProfileStore::set_password_blob`], never via this call.
    pub fn upsert(
        &self,
        mut profile: ConnectionProfile,
    ) -> Result<ConnectionProfile, StorageError> {
        if profile.name.trim().is_empty() {
            return Err(StorageError::InvalidRow("profile name is required".into()));
        }
        // An empty pattern would filter every key away; the column's own
        // default stands in for it.
        if profile.default_key_pattern.trim().is_empty() {
            profile.default_key_pattern = "*".to_string();
        }
        // A blank socket path is no path at all; the column keeps the absence
        // rather than an empty string. The host and port are still written when
        // the endpoint is `unix`, so switching back to TCP finds them again.
        profile.socket_path = profile
            .socket_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .map(str::to_string);
        if profile.id.is_nil() {
            profile.id = Uuid::new_v4();
        }

        let now = now_millis();
        let created_at = if profile.created_at <= 0 {
            now
        } else {
            profile.created_at
        };
        profile.created_at = created_at;
        profile.updated_at = now;

        let tls_json = serde_json::to_string(&profile.tls)?;
        let ssh_json = serde_json::to_string(&profile.ssh)?;
        let mode = serde_json::to_value(profile.mode)?
            .as_str()
            .unwrap_or("standalone")
            .to_string();
        let db_aliases_json = serde_json::to_string(&profile.db_aliases)?;
        let default_key_view = serde_json::to_value(profile.default_key_view)?
            .as_str()
            .unwrap_or("tree")
            .to_string();
        let db_filter_mode = serde_json::to_value(profile.db_filter_mode)?
            .as_str()
            .unwrap_or("all")
            .to_string();
        let db_filter_list_json = serde_json::to_string(&profile.db_filter_list)?;
        let db_nav_mode = serde_json::to_value(profile.db_nav_mode)?
            .as_str()
            .unwrap_or("list")
            .to_string();
        let redact_rules_json = serde_json::to_string(&profile.redact_rules)?;
        let endpoint = serde_json::to_value(profile.endpoint)?
            .as_str()
            .unwrap_or("tcp")
            .to_string();
        let id = profile.id.to_string();

        let connection = self.connection.lock();
        connection.execute(
            "INSERT INTO connections (
                id, name, grp, host, port, endpoint, socket_path, username, db, mode,
                sentinel_master,
                tls_json, ssh_json, read_only, key_delimiter, color,
                connect_timeout_ms, exec_timeout_ms, default_key_pattern,
                scan_batch_size, has_password, remember_password,
                db_aliases_json, default_key_view, db_filter_mode, db_filter_list_json,
                db_nav_mode, redact_rules_json, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                grp = excluded.grp,
                host = excluded.host,
                port = excluded.port,
                endpoint = excluded.endpoint,
                socket_path = excluded.socket_path,
                username = excluded.username,
                db = excluded.db,
                mode = excluded.mode,
                sentinel_master = excluded.sentinel_master,
                tls_json = excluded.tls_json,
                ssh_json = excluded.ssh_json,
                read_only = excluded.read_only,
                key_delimiter = excluded.key_delimiter,
                color = excluded.color,
                connect_timeout_ms = excluded.connect_timeout_ms,
                exec_timeout_ms = excluded.exec_timeout_ms,
                default_key_pattern = excluded.default_key_pattern,
                scan_batch_size = excluded.scan_batch_size,
                has_password = excluded.has_password,
                remember_password = excluded.remember_password,
                db_aliases_json = excluded.db_aliases_json,
                default_key_view = excluded.default_key_view,
                db_filter_mode = excluded.db_filter_mode,
                db_filter_list_json = excluded.db_filter_list_json,
                db_nav_mode = excluded.db_nav_mode,
                redact_rules_json = excluded.redact_rules_json,
                updated_at = excluded.updated_at",
            params![
                id,
                profile.name.trim(),
                profile.group,
                profile.host.trim(),
                profile.port,
                endpoint,
                profile.socket_path,
                profile.username,
                profile.db,
                mode,
                profile.sentinel_master,
                tls_json,
                ssh_json,
                profile.read_only,
                profile.key_delimiter,
                profile.color,
                profile.connect_timeout_ms as i64,
                profile.exec_timeout_ms as i64,
                profile.default_key_pattern.trim(),
                profile.scan_batch_size.max(1) as i64,
                profile.has_password,
                profile.remember_password,
                db_aliases_json,
                default_key_view,
                db_filter_mode,
                db_filter_list_json,
                db_nav_mode,
                redact_rules_json,
                profile.created_at,
                profile.updated_at,
            ],
        )?;

        Ok(profile)
    }

    pub fn delete(&self, id: Uuid) -> Result<bool, StorageError> {
        let connection = self.connection.lock();
        let removed =
            connection.execute("DELETE FROM connections WHERE id = ?1", [id.to_string()])?;
        Ok(removed > 0)
    }

    /// Encrypted password blob of one profile; `None` when nothing is stored.
    pub fn password_blob(&self, id: Uuid) -> Result<Option<String>, StorageError> {
        let connection = self.connection.lock();
        connection
            .query_row(
                "SELECT password FROM connections WHERE id = ?1",
                [id.to_string()],
                |row| row.get::<_, Option<String>>("password"),
            )
            .optional()
            .map(|stored| stored.flatten())
            .map_err(Into::into)
    }

    /// Stores (`Some`) or wipes (`None`) the encrypted blob and keeps the
    /// `has_password` marker in step, so callers never have to reconcile them.
    pub fn set_password_blob(&self, id: Uuid, blob: Option<&str>) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        let updated = connection.execute(
            "UPDATE connections SET password = ?2, has_password = ?3, updated_at = ?4 WHERE id = ?1",
            params![id.to_string(), blob, blob.is_some(), now_millis()],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(id.to_string()));
        }
        Ok(())
    }

    /// Encrypted SSH secret of one profile; `None` when nothing is stored.
    pub fn ssh_password_blob(&self, id: Uuid) -> Result<Option<String>, StorageError> {
        let connection = self.connection.lock();
        connection
            .query_row(
                "SELECT ssh_password FROM connections WHERE id = ?1",
                [id.to_string()],
                |row| row.get::<_, Option<String>>("ssh_password"),
            )
            .optional()
            .map(|stored| stored.flatten())
            .map_err(Into::into)
    }

    /// Stores (`Some`) or wipes (`None`) the encrypted SSH secret. The
    /// `has_password` marker inside `ssh_json` is the caller's to keep in step,
    /// the same way the Redis blob's marker lives on the profile.
    pub fn set_ssh_password_blob(&self, id: Uuid, blob: Option<&str>) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        let updated = connection.execute(
            "UPDATE connections SET ssh_password = ?2, updated_at = ?3 WHERE id = ?1",
            params![id.to_string(), blob, now_millis()],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(id.to_string()));
        }
        Ok(())
    }

    // ---- Group tree ---------------------------------------------------------

    pub fn list_groups(&self) -> Result<Vec<ConnectionGroup>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, name, parent_id, sort FROM groups
             ORDER BY sort ASC, name COLLATE NOCASE ASC",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(ConnectionGroup {
                id: row.get("id")?,
                name: row.get("name")?,
                parent_id: row.get("parent_id")?,
                sort: row.get("sort")?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn create_group(
        &self,
        name: &str,
        parent_id: Option<String>,
    ) -> Result<ConnectionGroup, StorageError> {
        let name = name.trim();
        if name.is_empty() {
            return Err(StorageError::InvalidRow("group name is required".into()));
        }
        let now = now_millis();
        let group = ConnectionGroup {
            id: Uuid::new_v4().to_string(),
            name: name.to_string(),
            parent_id,
            sort: now,
        };
        let connection = self.connection.lock();
        if let Some(parent) = &group.parent_id {
            let exists: Option<String> = connection
                .query_row(
                    "SELECT id FROM groups WHERE id = ?1",
                    params![parent],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_none() {
                return Err(StorageError::NotFound(parent.clone()));
            }
        }
        connection.execute(
            "INSERT INTO groups (id, name, parent_id, sort, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![group.id, group.name, group.parent_id, group.sort, now],
        )?;
        Ok(group)
    }

    pub fn rename_group(&self, id: &str, name: &str) -> Result<(), StorageError> {
        let name = name.trim();
        if name.is_empty() {
            return Err(StorageError::InvalidRow("group name is required".into()));
        }
        let updated = self.connection.lock().execute(
            "UPDATE groups SET name = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, name, now_millis()],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(id.to_string()));
        }
        Ok(())
    }

    /// Reparent a group. Rejects moves that would create a cycle (dropping a
    /// group onto itself or one of its own descendants).
    pub fn move_group(&self, id: &str, new_parent_id: Option<String>) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        let exists: Option<String> = connection
            .query_row("SELECT id FROM groups WHERE id = ?1", params![id], |row| {
                row.get::<_, String>(0)
            })
            .optional()?;
        if exists.is_none() {
            return Err(StorageError::NotFound(id.to_string()));
        }
        if let Some(parent) = &new_parent_id {
            if parent == id {
                return Err(StorageError::InvalidRow(
                    "cannot move a group into itself".into(),
                ));
            }
            let parent_exists: Option<String> = connection
                .query_row(
                    "SELECT id FROM groups WHERE id = ?1",
                    params![parent],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            if parent_exists.is_none() {
                return Err(StorageError::NotFound(parent.clone()));
            }
            // Walk up from the proposed parent; reaching `id` would form a loop.
            let mut cursor: Option<String> = Some(parent.clone());
            while let Some(node) = cursor {
                if node == id {
                    return Err(StorageError::InvalidRow(
                        "cannot move a group into one of its own descendants".into(),
                    ));
                }
                cursor = connection
                    .query_row(
                        "SELECT parent_id FROM groups WHERE id = ?1",
                        params![node],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .optional()?
                    .flatten();
            }
        }
        connection.execute(
            "UPDATE groups SET parent_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, new_parent_id, now_millis()],
        )?;
        Ok(())
    }

    /// Delete a group. Its child groups are promoted to its own parent and its
    /// connections become ungrouped. Connections are never removed.
    pub fn delete_group(&self, id: &str) -> Result<(), StorageError> {
        let mut guard = self.connection.lock();
        let tx = guard.transaction()?;
        let parent: Option<Option<String>> = tx
            .query_row(
                "SELECT parent_id FROM groups WHERE id = ?1",
                params![id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?;
        let parent = parent.ok_or_else(|| StorageError::NotFound(id.to_string()))?;
        tx.execute(
            "UPDATE groups SET parent_id = ?2 WHERE parent_id = ?1",
            params![id, parent],
        )?;
        tx.execute("UPDATE connections SET grp = NULL WHERE grp = ?1", [id])?;
        tx.execute("DELETE FROM groups WHERE id = ?1", [id])?;
        tx.commit()?;
        Ok(())
    }

    /// Point a connection at a group id (or `None` to ungroup it).
    pub fn set_connection_group(
        &self,
        connection_id: Uuid,
        group_id: Option<String>,
    ) -> Result<(), StorageError> {
        if let Some(group) = &group_id {
            let connection = self.connection.lock();
            let exists: Option<String> = connection
                .query_row(
                    "SELECT id FROM groups WHERE id = ?1",
                    params![group],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            if exists.is_none() {
                return Err(StorageError::NotFound(group.clone()));
            }
        }
        let updated = self.connection.lock().execute(
            "UPDATE connections SET grp = ?2, updated_at = ?3 WHERE id = ?1",
            params![connection_id.to_string(), group_id, now_millis()],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(connection_id.to_string()));
        }
        Ok(())
    }

    // ---- Custom decoders ----------------------------------------------------

    /// Every configured decoder, in display order (explicit `sort`, then name).
    pub fn list_decoders(&self) -> Result<Vec<CustomDecoder>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, name, decode_path, decode_args, encode_path, encode_args,
                    auto_decode, sort
             FROM decoders
             ORDER BY sort ASC, name COLLATE NOCASE ASC",
        )?;
        let rows = statement.query_map([], map_decoder)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Fetch one decoder by id. The decode command resolves a non-built-in
    /// decoder id through this before spawning its external program.
    pub fn get_decoder(&self, id: &str) -> Result<Option<CustomDecoder>, StorageError> {
        let connection = self.connection.lock();
        let row = connection
            .query_row(
                "SELECT id, name, decode_path, decode_args, encode_path, encode_args,
                        auto_decode, sort
                 FROM decoders WHERE id = ?1",
                params![id],
                map_decoder,
            )
            .optional()?;
        Ok(row)
    }

    /// Insert (empty `id`) or update (known `id`) a decoder, returning the
    /// stored row. A new decoder with `sort == 0` is stamped with the current
    /// time so it lands after the existing ones rather than at the very top.
    pub fn upsert_decoder(&self, draft: &CustomDecoder) -> Result<CustomDecoder, StorageError> {
        let name = draft.name.trim();
        if name.is_empty() {
            return Err(StorageError::InvalidRow("decoder name is required".into()));
        }
        if draft.decode_path.trim().is_empty() {
            return Err(StorageError::InvalidRow(
                "decoder program path is required".into(),
            ));
        }
        let now = now_millis();
        let decode_args = write_args(&draft.decode_args);
        let encode_args = write_args(&draft.encode_args);
        let connection = self.connection.lock();
        if draft.id.is_empty() {
            let decoder = CustomDecoder {
                id: Uuid::new_v4().to_string(),
                name: name.to_string(),
                decode_path: draft.decode_path.clone(),
                decode_args: draft.decode_args.clone(),
                encode_path: draft.encode_path.clone(),
                encode_args: draft.encode_args.clone(),
                auto_decode: draft.auto_decode,
                sort: if draft.sort == 0 { now } else { draft.sort },
            };
            connection.execute(
                "INSERT INTO decoders (id, name, decode_path, decode_args, encode_path,
                        encode_args, auto_decode, sort, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
                params![
                    decoder.id,
                    decoder.name,
                    decoder.decode_path,
                    decode_args,
                    decoder.encode_path,
                    encode_args,
                    decoder.auto_decode,
                    decoder.sort,
                    now
                ],
            )?;
            return Ok(decoder);
        }
        let updated = connection.execute(
            "UPDATE decoders SET name = ?2, decode_path = ?3, decode_args = ?4,
                    encode_path = ?5, encode_args = ?6, auto_decode = ?7, sort = ?8,
                    updated_at = ?9
             WHERE id = ?1",
            params![
                draft.id,
                name,
                draft.decode_path,
                decode_args,
                draft.encode_path,
                encode_args,
                draft.auto_decode,
                draft.sort,
                now
            ],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(draft.id.clone()));
        }
        Ok(CustomDecoder {
            id: draft.id.clone(),
            name: name.to_string(),
            ..draft.clone()
        })
    }

    pub fn delete_decoder(&self, id: &str) -> Result<(), StorageError> {
        let deleted = self
            .connection
            .lock()
            .execute("DELETE FROM decoders WHERE id = ?1", [id])?;
        if deleted == 0 {
            return Err(StorageError::NotFound(id.to_string()));
        }
        Ok(())
    }

    // ---- Migration tasks ----------------------------------------------------

    /// Every saved task beside the run it made last, most recently edited first.
    /// The last run is what a list calls the task's state, so it travels with it
    /// rather than costing the panel a query per row.
    pub fn migrate_tasks(&self) -> Result<Vec<MigrateTaskView>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(&format!(
            "SELECT {TASK_COLUMNS} FROM migrate_tasks
                 ORDER BY updated_at DESC, name COLLATE NOCASE ASC"
        ))?;
        let tasks = statement
            .query_map([], row_to_task)?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        let mut views = Vec::with_capacity(tasks.len());
        for task in tasks {
            let last_run = latest_run(&connection, task.id)?;
            let run_count: i64 = connection.query_row(
                "SELECT COUNT(*) FROM migrate_runs WHERE task_id = ?1",
                params![task.id.to_string()],
                |row| row.get(0),
            )?;
            views.push(MigrateTaskView {
                task,
                last_run,
                run_count: run_count.max(0) as u64,
            });
        }
        Ok(views)
    }

    pub fn get_migrate_task(&self, id: Uuid) -> Result<Option<MigrateTask>, StorageError> {
        let connection = self.connection.lock();
        let task = connection
            .query_row(
                &format!("SELECT {TASK_COLUMNS} FROM migrate_tasks WHERE id = ?1"),
                params![id.to_string()],
                row_to_task,
            )
            .optional()?;
        Ok(task)
    }

    /// Insert a task whose id is nil, or update one by its id, returning what was
    /// stored. A new task keeps its own blank `created_at` from reaching the row:
    /// the stamp is the store's to write.
    pub fn save_migrate_task(&self, draft: &MigrateTask) -> Result<MigrateTask, StorageError> {
        let name = draft.name.trim();
        if name.is_empty() {
            return Err(StorageError::InvalidRow(
                "a migration task needs a name".into(),
            ));
        }
        let now = now_millis();
        let connection = self.connection.lock();
        let conflict = wire(&draft.conflict)?;
        let mode = wire(&draft.mode)?;
        let limit = draft.limit.map(|limit| limit.min(i64::MAX as u64) as i64);
        let source_db = i64::from(draft.source_db);
        let target_db = i64::from(draft.target_db);
        let keys_per_second = i64::from(draft.keys_per_second);
        if draft.id.is_nil() {
            let task = MigrateTask {
                id: Uuid::new_v4(),
                name: name.to_string(),
                created_at: now,
                updated_at: now,
                ..draft.clone()
            };
            connection.execute(
                "INSERT INTO migrate_tasks (id, name, source_id, source_name, source_db,
                        target_id, target_name, target_db, pattern, conflict, mode, keep_ttl,
                        keys_per_second, verify, \"limit\", all_dbs, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                        ?15, ?16, ?17, ?17)",
                params![
                    task.id.to_string(),
                    name,
                    draft.source_id.to_string(),
                    draft.source_name,
                    source_db,
                    draft.target_id.to_string(),
                    draft.target_name,
                    target_db,
                    draft.pattern,
                    conflict,
                    mode,
                    draft.keep_ttl,
                    keys_per_second,
                    draft.verify,
                    limit,
                    draft.all_dbs,
                    now
                ],
            )?;
            return Ok(task);
        }
        let updated = connection.execute(
            "UPDATE migrate_tasks SET name = ?2, source_id = ?3, source_name = ?4,
                    source_db = ?5, target_id = ?6, target_name = ?7, target_db = ?8,
                    pattern = ?9, conflict = ?10, mode = ?11, keep_ttl = ?12,
                    keys_per_second = ?13, verify = ?14, \"limit\" = ?15, all_dbs = ?16,
                    updated_at = ?17
             WHERE id = ?1",
            params![
                draft.id.to_string(),
                name,
                draft.source_id.to_string(),
                draft.source_name,
                source_db,
                draft.target_id.to_string(),
                draft.target_name,
                target_db,
                draft.pattern,
                conflict,
                mode,
                draft.keep_ttl,
                keys_per_second,
                draft.verify,
                limit,
                draft.all_dbs,
                now
            ],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(draft.id.to_string()));
        }
        Ok(MigrateTask {
            name: name.to_string(),
            updated_at: now,
            ..draft.clone()
        })
    }

    /// Drop a task and, with it, every run it recorded.
    pub fn delete_migrate_task(&self, id: Uuid) -> Result<(), StorageError> {
        let deleted = self
            .connection
            .lock()
            .execute("DELETE FROM migrate_tasks WHERE id = ?1", [id.to_string()])?;
        if deleted == 0 {
            return Err(StorageError::NotFound(id.to_string()));
        }
        Ok(())
    }

    /// A task's runs, newest first.
    pub fn migrate_runs(&self, task_id: Uuid) -> Result<Vec<MigrateRun>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(&format!(
            "SELECT {RUN_COLUMNS} FROM migrate_runs WHERE task_id = ?1
             ORDER BY started_at DESC, rowid DESC"
        ))?;
        let runs = statement.query_map(params![task_id.to_string()], row_to_run)?;
        runs.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Record a run about to begin, so a history lists it while it is still
    /// walking and a crash leaves a row saying what was under way.
    pub fn start_migrate_run(&self, run: &MigrateRun) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "INSERT INTO migrate_runs (id, task_id, status, started_at, total, resumed_from,
                    conflicts_json, failures_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, '[]', '[]')",
            params![
                run.id.to_string(),
                run.task_id.to_string(),
                wire(&run.status)?,
                run.started_at,
                run.total as i64,
                run.resumed_from.map(|id| id.to_string()),
            ],
        )?;
        Ok(())
    }

    /// Close out runs a previous session left walking. Nothing is walking them
    /// any more, so they are marked as the failure they are rather than reading
    /// as still in progress forever. Answers how many rows were closed.
    pub fn settle_orphan_runs(&self) -> Result<u64, StorageError> {
        let closed = self.connection.lock().execute(
            "UPDATE migrate_runs SET status = ?1, finished_at = ?2,
                    error = 'the app closed while this run was walking'
             WHERE status = ?3",
            params![
                wire(&RunStatus::Error)?,
                now_millis(),
                wire(&RunStatus::Running)?
            ],
        )?;
        Ok(closed as u64)
    }

    /// Write a settled run over the row it began as.
    pub fn finish_migrate_run(&self, run: &MigrateRun) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        let updated = connection.execute(
            "UPDATE migrate_runs SET status = ?2, finished_at = ?3, total = ?4,
                    scanned = ?5, moved = ?6, skipped = ?7, failed = ?8, bytes = ?9,
                    cursor = ?10, error = ?11, conflicts_json = ?12, failures_json = ?13,
                    failures_truncated = ?14
             WHERE id = ?1",
            params![
                run.id.to_string(),
                wire(&run.status)?,
                run.finished_at,
                run.total as i64,
                run.scanned as i64,
                run.moved as i64,
                run.skipped as i64,
                run.failed as i64,
                run.bytes.min(i64::MAX as u64) as i64,
                run.cursor.min(i64::MAX as u64) as i64,
                run.error,
                serde_json::to_string(&run.conflicts)?,
                serde_json::to_string(&run.failures)?,
                run.failures_truncated,
            ],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(run.id.to_string()));
        }
        Ok(())
    }

    // ---- Jobs (the task centre) -------------------------------------------

    /// Record a job about to begin, so the task centre lists it while it works
    /// and a crash leaves a row saying what was under way.
    pub fn start_job(&self, job: &JobRecord) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "INSERT INTO jobs (id, kind, title, conn, db, target_conn, target_db, status, total,
                    done, affected, failed, bytes, started_at, updated_at, finished_at, error,
                    detail, conflicts_json, failures_json, failures_truncated, resumable)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                    ?17, ?18, '[]', '[]', ?19, ?20)",
            params![
                job.id.to_string(),
                wire(&job.kind)?,
                job.title,
                job.conn.to_string(),
                i64::from(job.db),
                job.target_conn.map(|id| id.to_string()),
                job.target_db.map(i64::from),
                wire(&job.status)?,
                job.total.min(i64::MAX as u64) as i64,
                job.done.min(i64::MAX as u64) as i64,
                job.affected.min(i64::MAX as u64) as i64,
                job.failed.min(i64::MAX as u64) as i64,
                job.bytes.min(i64::MAX as u64) as i64,
                job.started_at,
                job.updated_at,
                job.finished_at,
                job.error,
                job.detail,
                job.failures_truncated,
                job.resumable,
            ],
        )?;
        Ok(())
    }

    /// Write a job's last word over the row it began as. What it was aimed at
    /// and where it stood are fixed at the start; everything else is the result.
    pub fn finish_job(&self, job: &JobRecord) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        let updated = connection.execute(
            "UPDATE jobs SET title = ?2, status = ?3, total = ?4, done = ?5, affected = ?6,
                    failed = ?7, bytes = ?8, updated_at = ?9, finished_at = ?10, error = ?11,
                    detail = ?12, conflicts_json = ?13, failures_json = ?14,
                    failures_truncated = ?15, resumable = ?16
             WHERE id = ?1",
            params![
                job.id.to_string(),
                job.title,
                wire(&job.status)?,
                job.total.min(i64::MAX as u64) as i64,
                job.done.min(i64::MAX as u64) as i64,
                job.affected.min(i64::MAX as u64) as i64,
                job.failed.min(i64::MAX as u64) as i64,
                job.bytes.min(i64::MAX as u64) as i64,
                job.updated_at,
                job.finished_at,
                job.error,
                job.detail,
                serde_json::to_string(&job.conflicts)?,
                serde_json::to_string(&job.failures)?,
                job.failures_truncated,
                job.resumable,
            ],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(job.id.to_string()));
        }
        Ok(())
    }

    /// Write how far a job has got, without touching anything it settles with.
    /// The list is read while a job runs, so a row that only moved at the end
    /// would report every run at zero until it finished. A total only ever
    /// grows: a sweep can meet more keys than the window counted. A row that has
    /// already settled is left alone — a late event must not reopen it.
    pub fn progress_job(
        &self,
        id: Uuid,
        done: u64,
        affected: u64,
        total: u64,
    ) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "UPDATE jobs SET done = ?2, affected = ?3, total = MAX(total, ?4), updated_at = ?5
             WHERE id = ?1 AND finished_at IS NULL",
            params![
                id.to_string(),
                done.min(i64::MAX as u64) as i64,
                affected.min(i64::MAX as u64) as i64,
                total.min(i64::MAX as u64) as i64,
                now_millis(),
            ],
        )?;
        Ok(())
    }

    /// A page of the task list, newest first. A dimension left empty keeps every
    /// kind and every state; a limit of zero is the list's own default rather
    /// than an empty page.
    pub fn jobs(&self, query: &JobsQuery) -> Result<Vec<JobRecord>, StorageError> {
        let connection = self.connection.lock();
        let mut conditions: Vec<String> = Vec::new();
        let mut binds: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
        if !query.kinds.is_empty() {
            conditions.push(in_list("kind", query.kinds.len()));
            for kind in &query.kinds {
                binds.push(Box::new(wire(kind)?));
            }
        }
        if !query.statuses.is_empty() {
            conditions.push(in_list("status", query.statuses.len()));
            for status in &query.statuses {
                binds.push(Box::new(wire(status)?));
            }
        }
        if !query.conns.is_empty() {
            conditions.push(in_list("conn", query.conns.len()));
            for conn in &query.conns {
                binds.push(Box::new(conn.to_string()));
            }
        }
        let clause = if conditions.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", conditions.join(" AND "))
        };
        // A caller that named no limit gets a page, not a single row.
        let limit = if query.limit == 0 {
            100
        } else {
            query.limit.clamp(1, 500)
        };
        binds.push(Box::new(i64::from(limit)));
        binds.push(Box::new(i64::from(query.offset)));
        let args: Vec<&dyn rusqlite::ToSql> = binds.iter().map(|bind| &**bind).collect();
        let mut statement = connection.prepare(&format!(
            "SELECT {JOB_COLUMNS} FROM jobs{clause}
             ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?"
        ))?;
        let rows = statement.query_map(args.as_slice(), row_to_job)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// One job by its id, which is the handle progress and settlement name.
    pub fn job(&self, id: Uuid) -> Result<Option<JobRecord>, StorageError> {
        let connection = self.connection.lock();
        let job = connection
            .query_row(
                &format!("SELECT {JOB_COLUMNS} FROM jobs WHERE id = ?1"),
                params![id.to_string()],
                row_to_job,
            )
            .optional()?;
        Ok(job)
    }

    /// The counts the rail badge and the empty states need.
    pub fn job_counts(&self) -> Result<JobCounts, StorageError> {
        let connection = self.connection.lock();
        let mut counts = JobCounts::default();
        let mut statement =
            connection.prepare("SELECT status, COUNT(*) FROM jobs GROUP BY status")?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (status, count) = row?;
            let count = count.max(0) as u64;
            match status.as_str() {
                "running" => counts.running += count,
                "queued" => counts.queued += count,
                "failed" | "interrupted" | "partial" => counts.failed += count,
                _ => {}
            }
        }
        Ok(counts)
    }

    /// Drop a row from the list. Only a settled job may go: what is still
    /// running is the only thing stopping it, and a row that vanishes mid-run
    /// would leave a stop button with nothing behind it.
    pub fn dismiss_job(&self, id: Uuid) -> Result<bool, StorageError> {
        let settled = [
            JobStatus::Succeeded,
            JobStatus::Partial,
            JobStatus::Failed,
            JobStatus::Cancelled,
            JobStatus::Interrupted,
        ];
        let connection = self.connection.lock();
        let mut statement = connection
            .prepare("DELETE FROM jobs WHERE id = ?1 AND status IN (?2, ?3, ?4, ?5, ?6)")?;
        let dropped = statement.execute(params![
            id.to_string(),
            wire(&settled[0])?,
            wire(&settled[1])?,
            wire(&settled[2])?,
            wire(&settled[3])?,
            wire(&settled[4])?,
        ])?;
        Ok(dropped > 0)
    }

    /// Close out jobs a previous session left working. Nothing is working them
    /// any more, so they are marked as the interruption they are rather than
    /// reading as still in progress forever. Answers how many rows were closed.
    pub fn settle_orphan_jobs(&self) -> Result<u64, StorageError> {
        let closed = self.connection.lock().execute(
            "UPDATE jobs SET status = ?1, finished_at = ?2, updated_at = ?2,
                    error = 'the app closed while this job was working'
             WHERE status IN (?3, ?4, ?5)",
            params![
                wire(&JobStatus::Interrupted)?,
                now_millis(),
                wire(&JobStatus::Queued)?,
                wire(&JobStatus::Running)?,
                wire(&JobStatus::Paused)?,
            ],
        )?;
        Ok(closed as u64)
    }

    // ---- Operation history --------------------------------------------------

    /// Append one write operation. `status` is `"ok"` or `"error"`; the id and
    /// timestamp are generated here so callers stay terse.
    #[allow(clippy::too_many_arguments)]
    pub fn record_operation(
        &self,
        conn_id: Uuid,
        conn_name: &str,
        db: u8,
        kind: &str,
        key: Option<&str>,
        detail: Option<&str>,
        status: &str,
    ) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "INSERT INTO operations (id, conn_id, conn_name, db, kind, \"key\", detail, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                Uuid::new_v4().to_string(),
                conn_id.to_string(),
                conn_name,
                i64::from(db),
                kind,
                key,
                detail,
                status,
                now_millis(),
            ],
        )?;
        Ok(())
    }

    /// One page of the log, filtered, sorted and paged in SQLite so the grid
    /// never ships more rows than it can show. `total` counts every row the
    /// same filter matches, which is what the pager needs.
    pub fn query_operations(&self, query: &OperationQuery) -> Result<OperationPage, StorageError> {
        let connection = self.connection.lock();
        let (clause, filters) = operation_filters(query);

        let args: Vec<&dyn rusqlite::ToSql> = filters.iter().map(|bind| &**bind).collect();
        let total: i64 = connection.query_row(
            &format!("SELECT COUNT(*) FROM operations{clause}"),
            args.as_slice(),
            |row| row.get(0),
        )?;

        let limit = query.limit.clamp(1, 500);
        let offset = query.offset.max(0);
        let mut paged = filters;
        paged.push(Box::new(limit));
        paged.push(Box::new(offset));
        let args: Vec<&dyn rusqlite::ToSql> = paged.iter().map(|bind| &**bind).collect();
        let sql = format!(
            "{OPERATION_SELECT}{clause} {} LIMIT ? OFFSET ?",
            operation_order(query)
        );
        let mut statement = connection.prepare(&sql)?;
        let rows = statement.query_map(args.as_slice(), row_to_operation)?;
        Ok(OperationPage {
            rows: rows.collect::<Result<Vec<_>, _>>()?,
            total,
        })
    }

    /// Remove the listed entries. An empty id list removes nothing.
    pub fn delete_operations(&self, ids: &[String]) -> Result<u64, StorageError> {
        if ids.is_empty() {
            return Ok(0);
        }
        let connection = self.connection.lock();
        let marks = vec!["?"; ids.len()].join(", ");
        let removed = connection.execute(
            &format!("DELETE FROM operations WHERE id IN ({marks})"),
            params_from_iter(ids.iter().map(String::as_str)),
        )?;
        Ok(removed as u64)
    }

    /// Drop recorded operations (all, or one connection's). Returns how many.
    pub fn clear_operations(&self, conn_id: Option<Uuid>) -> Result<u64, StorageError> {
        let connection = self.connection.lock();
        let removed = match conn_id {
            Some(id) => connection.execute(
                "DELETE FROM operations WHERE conn_id = ?1",
                [id.to_string()],
            )?,
            None => connection.execute("DELETE FROM operations", [])?,
        };
        Ok(removed as u64)
    }

    // ---- Local key versions -------------------------------------------------

    /// Keep the server's own serialization of a key as it stood before a write.
    /// The payload is opaque here, so every Redis type travels the same way.
    #[allow(clippy::too_many_arguments)]
    pub fn record_key_version(
        &self,
        conn_id: Uuid,
        db: u8,
        key: &str,
        key_type: KeyType,
        ttl_ms: i64,
        payload: &[u8],
        kind: &str,
        detail: Option<&str>,
    ) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        // Last line of defence: every write path, including the console, lands
        // here. With history switched off nothing is stored, whatever called it.
        if !key_version_settings_from(&connection)?.enabled {
            return Ok(());
        }
        let version_no: i64 = connection.query_row(
            "SELECT COALESCE(MAX(version_no), 0) + 1
             FROM key_versions
             WHERE conn_id = ?1 AND db = ?2 AND \"key\" = ?3",
            params![conn_id.to_string(), i64::from(db), key],
            |row| row.get(0),
        )?;
        connection.execute(
            "INSERT INTO key_versions
                (id, version_no, conn_id, db, \"key\", key_type, ttl_ms, payload, size, kind, detail, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                Uuid::new_v4().to_string(),
                version_no,
                conn_id.to_string(),
                i64::from(db),
                key,
                wire(&key_type)?,
                ttl_ms,
                payload,
                payload.len() as i64,
                kind,
                detail,
                now_millis(),
            ],
        )?;
        // Prune in the same transaction-ish lock as the insert: a reader can
        // never observe a snapshot that should already have been retired.
        let settings = key_version_settings_from(&connection)?;
        if !settings.unlimited {
            prune_key_versions_for(&connection, conn_id, db, key, settings.max_versions)?;
        }
        Ok(())
    }

    /// Newest snapshots first. Only metadata is read: the webview never needs
    /// the raw bytes to draw a list.
    pub fn key_versions(
        &self,
        conn_id: Uuid,
        db: u8,
        key: &str,
        limit: usize,
    ) -> Result<Vec<KeyVersionRecord>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, version_no, conn_id, db, \"key\", key_type, ttl_ms, size, kind, detail, note, created_at
             FROM key_versions
             WHERE conn_id = ?1 AND db = ?2 AND \"key\" = ?3
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?4",
        )?;
        let rows = statement.query_map(
            params![
                conn_id.to_string(),
                i64::from(db),
                key,
                limit.clamp(1, 500) as i64
            ],
            row_to_key_version,
        )?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// One version, payload included, for a restore.
    pub fn key_version(&self, id: &str) -> Result<Option<StoredKeyVersion>, StorageError> {
        let connection = self.connection.lock();
        let found = connection
            .query_row(
                "SELECT id, version_no, conn_id, db, \"key\", key_type, ttl_ms, payload, size, kind, detail, note, created_at
                 FROM key_versions WHERE id = ?1",
                [id],
                row_to_stored_key_version,
            )
            .optional()?;
        Ok(found)
    }

    /// Set the operator's note on one version, clamped to 50 characters.
    /// Returns the updated row, or none when the id belonged to another key.
    pub fn set_key_version_note(
        &self,
        conn_id: Uuid,
        id: &str,
        note: &str,
    ) -> Result<Option<KeyVersionRecord>, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "UPDATE key_versions SET note = ?1 WHERE id = ?2 AND conn_id = ?3",
            params![clamp_note(note), id, conn_id.to_string()],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let updated = connection
            .query_row(
                "SELECT id, version_no, conn_id, db, \"key\", key_type, ttl_ms, size, kind, detail, note, created_at
                 FROM key_versions WHERE id = ?1",
                [id],
                row_to_key_version,
            )
            .optional()?;
        Ok(updated)
    }

    /// Drop one key's snapshots (or a whole connection's), returning the count.
    pub fn clear_key_versions(
        &self,
        conn_id: Uuid,
        db: Option<u8>,
        key: Option<&str>,
    ) -> Result<u64, StorageError> {
        let connection = self.connection.lock();
        let removed = match (db, key) {
            (Some(db), Some(key)) => connection.execute(
                "DELETE FROM key_versions WHERE conn_id = ?1 AND db = ?2 AND \"key\" = ?3",
                params![conn_id.to_string(), i64::from(db), key],
            )?,
            (Some(db), None) => connection.execute(
                "DELETE FROM key_versions WHERE conn_id = ?1 AND db = ?2",
                params![conn_id.to_string(), i64::from(db)],
            )?,
            (None, _) => connection.execute(
                "DELETE FROM key_versions WHERE conn_id = ?1",
                [conn_id.to_string()],
            )?,
        };
        Ok(removed as u64)
    }

    /// Retention rule used by every snapshot write. Missing or damaged rows
    /// fall back to the documented default rather than failing a save.
    pub fn key_version_settings(&self) -> Result<KeyVersionSettings, StorageError> {
        let connection = self.connection.lock();
        key_version_settings_from(&connection)
    }

    /// Persist the rule and immediately bring an existing history in line with
    /// it, so lowering the cap takes effect without waiting for another write.
    pub fn set_key_version_settings(
        &self,
        settings: KeyVersionSettings,
    ) -> Result<KeyVersionSettings, StorageError> {
        let settings = settings.clamped();
        let mut connection = self.connection.lock();
        let transaction = connection.transaction()?;
        transaction.execute(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![
                "keyVersionEnabled",
                if settings.enabled { "1" } else { "0" }
            ],
        )?;
        transaction.execute(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params!["keyVersionMaxVersions", settings.max_versions.to_string()],
        )?;
        transaction.execute(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![
                "keyVersionUnlimited",
                if settings.unlimited { "1" } else { "0" }
            ],
        )?;
        if !settings.unlimited {
            prune_all_key_versions(&transaction, settings.max_versions)?;
        }
        transaction.commit()?;
        Ok(settings)
    }

    // ---- Console favourites ------------------------------------------------

    /// A connection's active bookmarks, newest first.
    pub fn favorite_list(&self, conn_id: Uuid) -> Result<Vec<FavoriteCommand>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, conn_id, title, command, created_at, deleted_at
             FROM command_favorites
             WHERE conn_id = ?1 AND deleted_at IS NULL
             ORDER BY created_at DESC, rowid DESC",
        )?;
        let rows = statement.query_map([conn_id.to_string()], row_to_favorite)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// This connection's trashed bookmarks, most recently removed first.
    pub fn favorite_trash_list(&self, conn_id: Uuid) -> Result<Vec<FavoriteCommand>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, conn_id, title, command, created_at, deleted_at
             FROM command_favorites
             WHERE conn_id = ?1 AND deleted_at IS NOT NULL
             ORDER BY deleted_at DESC, rowid DESC",
        )?;
        let rows = statement.query_map([conn_id.to_string()], row_to_favorite)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Active shared bookmarks, newest first. They are independent copies and
    /// have no owning connection.
    pub fn shared_favorite_list(&self) -> Result<Vec<FavoriteCommand>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, title, command, created_at, deleted_at
             FROM shared_favorites
             WHERE deleted_at IS NULL
             ORDER BY created_at DESC, rowid DESC",
        )?;
        let rows = statement.query_map([], row_to_shared_favorite)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Shared bookmarks in the trash, most recently removed first.
    pub fn shared_favorite_trash_list(&self) -> Result<Vec<FavoriteCommand>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, title, command, created_at, deleted_at
             FROM shared_favorites
             WHERE deleted_at IS NOT NULL
             ORDER BY deleted_at DESC, rowid DESC",
        )?;
        let rows = statement.query_map([], row_to_shared_favorite)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Add a shared bookmark. Copying a connection bookmark here starts a new
    /// independent row, so later edits to the original do not leak across.
    pub fn shared_favorite_add(
        &self,
        title: &str,
        command: &str,
    ) -> Result<FavoriteCommand, StorageError> {
        let connection = self.connection.lock();
        let favorite = FavoriteCommand {
            id: Uuid::new_v4().to_string(),
            conn_id: String::new(),
            title: title.trim().to_string(),
            command: command.to_string(),
            created_at: now_millis(),
            deleted_at: None,
        };
        connection.execute(
            "INSERT INTO shared_favorites (id, title, command, created_at, deleted_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                favorite.id,
                favorite.title,
                favorite.command,
                favorite.created_at,
                favorite.deleted_at
            ],
        )?;
        Ok(favorite)
    }

    /// Edit a shared bookmark's title and command together.
    pub fn shared_favorite_update(
        &self,
        id: &str,
        title: &str,
        command: &str,
    ) -> Result<Option<FavoriteCommand>, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "UPDATE shared_favorites SET title = ?1, command = ?2
             WHERE id = ?3 AND deleted_at IS NULL",
            params![title.trim(), command, id],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let updated = connection
            .query_row(
                "SELECT id, title, command, created_at, deleted_at
                 FROM shared_favorites WHERE id = ?1",
                [id],
                row_to_shared_favorite,
            )
            .optional()?;
        Ok(updated)
    }

    /// Move one shared bookmark to the trash.
    pub fn shared_favorite_trash(&self, id: &str) -> Result<bool, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "UPDATE shared_favorites SET deleted_at = ?1
             WHERE id = ?2 AND deleted_at IS NULL",
            params![now_millis(), id],
        )?;
        Ok(changed > 0)
    }

    /// Bring one shared bookmark back from the trash.
    pub fn shared_favorite_restore(&self, id: &str) -> Result<bool, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "UPDATE shared_favorites SET deleted_at = NULL
             WHERE id = ?1 AND deleted_at IS NOT NULL",
            [id],
        )?;
        Ok(changed > 0)
    }

    /// Drop one trashed shared bookmark for good.
    pub fn shared_favorite_purge(&self, id: &str) -> Result<bool, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "DELETE FROM shared_favorites WHERE id = ?1 AND deleted_at IS NOT NULL",
            [id],
        )?;
        Ok(changed > 0)
    }

    /// Empty the shared trash. Returns how many rows were removed.
    pub fn shared_favorite_trash_clear(&self) -> Result<usize, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "DELETE FROM shared_favorites WHERE deleted_at IS NOT NULL",
            [],
        )?;
        Ok(changed)
    }

    /// Pin one titled command under a connection.
    pub fn favorite_add(
        &self,
        conn_id: Uuid,
        title: &str,
        command: &str,
    ) -> Result<FavoriteCommand, StorageError> {
        let connection = self.connection.lock();
        let favorite = FavoriteCommand {
            id: Uuid::new_v4().to_string(),
            conn_id: conn_id.to_string(),
            title: title.trim().to_string(),
            command: command.to_string(),
            created_at: now_millis(),
            deleted_at: None,
        };
        connection.execute(
            "INSERT INTO command_favorites (id, conn_id, title, command, created_at, deleted_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                favorite.id,
                favorite.conn_id,
                favorite.title,
                favorite.command,
                favorite.created_at,
                favorite.deleted_at
            ],
        )?;
        Ok(favorite)
    }

    /// Edit a bookmark's title and command together. Both are scoped to the
    /// connection; a stale id in another connection changes nothing, and a
    /// bookmark in the trash has to be restored before it can be edited.
    pub fn favorite_update(
        &self,
        conn_id: Uuid,
        id: &str,
        title: &str,
        command: &str,
    ) -> Result<Option<FavoriteCommand>, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "UPDATE command_favorites SET title = ?1, command = ?2
             WHERE id = ?3 AND conn_id = ?4 AND deleted_at IS NULL",
            params![title.trim(), command, id, conn_id.to_string()],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let updated = connection
            .query_row(
                "SELECT id, conn_id, title, command, created_at, deleted_at
                 FROM command_favorites WHERE id = ?1",
                [id],
                row_to_favorite,
            )
            .optional()?;
        Ok(updated)
    }

    /// Move one bookmark to the trash. Returns whether it was active.
    pub fn favorite_trash(&self, conn_id: Uuid, id: &str) -> Result<bool, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "UPDATE command_favorites SET deleted_at = ?1
             WHERE id = ?2 AND conn_id = ?3 AND deleted_at IS NULL",
            params![now_millis(), id, conn_id.to_string()],
        )?;
        Ok(changed > 0)
    }

    /// Bring one bookmark back from the trash.
    pub fn favorite_restore(&self, conn_id: Uuid, id: &str) -> Result<bool, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "UPDATE command_favorites SET deleted_at = NULL
             WHERE id = ?1 AND conn_id = ?2 AND deleted_at IS NOT NULL",
            params![id, conn_id.to_string()],
        )?;
        Ok(changed > 0)
    }

    /// Delete one trashed bookmark for good.
    pub fn favorite_purge(&self, conn_id: Uuid, id: &str) -> Result<bool, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "DELETE FROM command_favorites
             WHERE id = ?1 AND conn_id = ?2 AND deleted_at IS NOT NULL",
            params![id, conn_id.to_string()],
        )?;
        Ok(changed > 0)
    }

    /// Empty this connection's trash. Returns how many rows were removed.
    pub fn favorite_trash_clear(&self, conn_id: Uuid) -> Result<usize, StorageError> {
        let connection = self.connection.lock();
        let changed = connection.execute(
            "DELETE FROM command_favorites WHERE conn_id = ?1 AND deleted_at IS NOT NULL",
            params![conn_id.to_string()],
        )?;
        Ok(changed)
    }

    /// Pinned keys for this connection, most recently pinned first.
    pub fn key_favorites(&self, conn_id: Uuid) -> Result<Vec<SavedKey>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, conn_id, db, \"key\", at, key_type FROM key_favorites
             WHERE conn_id = ?1 ORDER BY at DESC",
        )?;
        let rows = statement.query_map([conn_id.to_string()], row_to_saved_key)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Visited keys for this connection, most recently opened first.
    pub fn key_history(&self, conn_id: Uuid) -> Result<Vec<SavedKey>, StorageError> {
        let connection = self.connection.lock();
        let mut statement = connection.prepare(
            "SELECT id, conn_id, db, \"key\", at, key_type FROM key_history
             WHERE conn_id = ?1 ORDER BY at DESC",
        )?;
        let rows = statement.query_map([conn_id.to_string()], row_to_saved_key)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// How many keys are pinned. Used by the basic-edition ceiling.
    pub fn key_favorite_count(&self, conn_id: Uuid) -> Result<usize, StorageError> {
        let connection = self.connection.lock();
        let count = connection.query_row(
            "SELECT COUNT(*) FROM key_favorites WHERE conn_id = ?1",
            [conn_id.to_string()],
            |row| row.get::<_, i64>(0),
        )?;
        Ok(count as usize)
    }

    /// Pin a key, refreshing an existing row rather than duplicating it.
    pub fn key_favorite_add(
        &self,
        conn_id: Uuid,
        db: u8,
        key: &str,
        at: i64,
        key_type: KeyType,
    ) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "INSERT INTO key_favorites (id, conn_id, db, \"key\", at, key_type)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (conn_id, db, \"key\") DO UPDATE SET at = excluded.at, key_type = excluded.key_type",
            params![
                Uuid::new_v4().to_string(),
                conn_id.to_string(),
                db,
                key,
                at,
                key_type.as_str()
            ],
        )?;
        Ok(())
    }

    /// Unpin one key. Removing a key that is not pinned is not an error.
    pub fn key_favorite_remove(
        &self,
        conn_id: Uuid,
        db: u8,
        key: &str,
    ) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "DELETE FROM key_favorites WHERE conn_id = ?1 AND db = ?2 AND \"key\" = ?3",
            params![conn_id.to_string(), db, key],
        )?;
        Ok(())
    }

    /// Forget one visited key.
    pub fn key_history_remove(&self, conn_id: Uuid, db: u8, key: &str) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "DELETE FROM key_history WHERE conn_id = ?1 AND db = ?2 AND \"key\" = ?3",
            params![conn_id.to_string(), db, key],
        )?;
        Ok(())
    }

    /// Empty one database's pinned shelf, leaving the other databases and the
    /// visit history untouched.
    pub fn key_favorite_clear(&self, conn_id: Uuid, db: u8) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "DELETE FROM key_favorites WHERE conn_id = ?1 AND db = ?2",
            params![conn_id.to_string(), db],
        )?;
        Ok(())
    }

    /// Empty one database's visit history.
    pub fn key_history_clear(&self, conn_id: Uuid, db: u8) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "DELETE FROM key_history WHERE conn_id = ?1 AND db = ?2",
            params![conn_id.to_string(), db],
        )?;
        Ok(())
    }

    /// Record a visit, moving an older row to the front of the history.
    pub fn key_history_touch(
        &self,
        conn_id: Uuid,
        db: u8,
        key: &str,
        at: i64,
        key_type: KeyType,
    ) -> Result<(), StorageError> {
        let connection = self.connection.lock();
        connection.execute(
            "INSERT INTO key_history (id, conn_id, db, \"key\", at, key_type)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (conn_id, db, \"key\") DO UPDATE SET at = excluded.at, key_type = excluded.key_type",
            params![
                Uuid::new_v4().to_string(),
                conn_id.to_string(),
                db,
                key,
                at,
                key_type.as_str()
            ],
        )?;
        Ok(())
    }
}

fn row_to_saved_key(row: &Row<'_>) -> Result<SavedKey, rusqlite::Error> {
    Ok(SavedKey {
        id: row.get("id")?,
        conn_id: row.get("conn_id")?,
        db: row.get::<_, i64>("db")? as u8,
        key: row.get("key")?,
        at: row.get("at")?,
        key_type: row
            .get::<_, Option<String>>("key_type")?
            .map(|raw| KeyType::from_redis_type(&raw)),
    })
}

fn row_to_favorite(row: &Row<'_>) -> Result<FavoriteCommand, rusqlite::Error> {
    Ok(FavoriteCommand {
        id: row.get("id")?,
        conn_id: row.get("conn_id")?,
        title: row.get("title")?,
        command: row.get("command")?,
        created_at: row.get("created_at")?,
        deleted_at: row.get("deleted_at")?,
    })
}

/// Shared rows have no `conn_id`; the DTO keeps an empty one for one shape.
fn row_to_shared_favorite(row: &Row<'_>) -> Result<FavoriteCommand, rusqlite::Error> {
    Ok(FavoriteCommand {
        id: row.get("id")?,
        conn_id: String::new(),
        title: row.get("title")?,
        command: row.get("command")?,
        created_at: row.get("created_at")?,
        deleted_at: row.get("deleted_at")?,
    })
}

fn key_version_settings_from(connection: &Connection) -> Result<KeyVersionSettings, StorageError> {
    let default = KeyVersionSettings::default();
    let enabled = match setting_text(connection, "keyVersionEnabled")?.as_deref() {
        Some("1") => true,
        Some("0") => false,
        _ => default.enabled,
    };
    let max_versions = setting_text(connection, "keyVersionMaxVersions")?
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(default.max_versions);
    let unlimited = match setting_text(connection, "keyVersionUnlimited")?.as_deref() {
        Some("1") => true,
        Some("0") => false,
        _ => default.unlimited,
    };
    Ok(KeyVersionSettings {
        enabled,
        max_versions,
        unlimited,
    }
    .clamped())
}

fn setting_text(connection: &Connection, key: &str) -> Result<Option<String>, StorageError> {
    Ok(connection
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .optional()?)
}

fn prune_key_versions_for(
    connection: &Connection,
    conn_id: Uuid,
    db: u8,
    key: &str,
    max_versions: usize,
) -> Result<u64, StorageError> {
    let removed = connection.execute(
        "DELETE FROM key_versions
         WHERE conn_id = ?1 AND db = ?2 AND \"key\" = ?3
           AND rowid NOT IN (
             SELECT rowid FROM key_versions
             WHERE conn_id = ?1 AND db = ?2 AND \"key\" = ?3
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?4
           )",
        params![conn_id.to_string(), i64::from(db), key, max_versions as i64],
    )?;
    Ok(removed as u64)
}

fn prune_all_key_versions(
    connection: &Connection,
    max_versions: usize,
) -> Result<u64, StorageError> {
    let removed = connection.execute(
        "DELETE FROM key_versions
         WHERE rowid IN (
           SELECT rowid FROM (
             SELECT rowid,
                    ROW_NUMBER() OVER (
                      PARTITION BY conn_id, db, \"key\"
                      ORDER BY created_at DESC, rowid DESC
                    ) AS version_order
             FROM key_versions
           )
           WHERE version_order > ?1
         )",
        [max_versions as i64],
    )?;
    Ok(removed as u64)
}

fn row_to_key_version(row: &rusqlite::Row<'_>) -> rusqlite::Result<KeyVersionRecord> {
    let conn_id: String = row.get("conn_id")?;
    let db: i64 = row.get("db")?;
    let size: i64 = row.get("size")?;
    Ok(KeyVersionRecord {
        id: row.get("id")?,
        version_no: row.get::<_, i64>("version_no")? as u64,
        conn_id,
        db: db as u8,
        key: row.get("key")?,
        key_type: wire_word(row, "key_type")?,
        ttl_ms: row.get("ttl_ms")?,
        size: size as u64,
        kind: row.get("kind")?,
        detail: row.get("detail")?,
        note: row.get("note")?,
        created_at: row.get("created_at")?,
    })
}

fn row_to_stored_key_version(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredKeyVersion> {
    Ok(StoredKeyVersion {
        record: row_to_key_version(row)?,
        payload: row.get("payload")?,
    })
}

fn row_to_profile(row: &rusqlite::Row<'_>) -> rusqlite::Result<ConnectionProfile> {
    let id: String = row.get("id")?;
    let id = Uuid::parse_str(&id).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })?;
    let tls_json: String = row.get("tls_json")?;
    let tls = serde_json::from_str(&tls_json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })?;
    let ssh_json: String = row.get("ssh_json")?;
    let ssh = serde_json::from_str(&ssh_json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })?;
    let mode: String = row.get("mode")?;
    let mode = serde_json::from_value(serde_json::Value::String(mode)).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })?;
    // A row written before sockets existed carries the column default, so an
    // unreadable value falls back to the same `tcp` rather than failing.
    let endpoint_str: String = row.get("endpoint")?;
    let endpoint =
        serde_json::from_value(serde_json::Value::String(endpoint_str)).unwrap_or_default();
    // Aliases and view are best-effort: a malformed row falls back to the
    // defaults rather than failing the whole list load.
    let db_aliases_json: String = row.get("db_aliases_json")?;
    let db_aliases = serde_json::from_str(&db_aliases_json).unwrap_or_default();
    let view_str: String = row.get("default_key_view")?;
    let default_key_view =
        serde_json::from_value(serde_json::Value::String(view_str)).unwrap_or_default();
    let filter_mode_str: String = row.get("db_filter_mode")?;
    let db_filter_mode =
        serde_json::from_value(serde_json::Value::String(filter_mode_str)).unwrap_or_default();
    let filter_list_json: String = row.get("db_filter_list_json")?;
    let db_filter_list = serde_json::from_str(&filter_list_json).unwrap_or_default();
    let nav_mode_str: String = row.get("db_nav_mode")?;
    let db_nav_mode =
        serde_json::from_value(serde_json::Value::String(nav_mode_str)).unwrap_or_default();
    // A rule row that cannot be parsed is dropped rather than failing the load:
    // the gate is the safety feature, and an unreadable list must not take the
    // whole connection list down with it.
    let redact_rules_json: String = row.get("redact_rules_json")?;
    let redact_rules = serde_json::from_str(&redact_rules_json).unwrap_or_default();

    Ok(ConnectionProfile {
        id,
        name: row.get("name")?,
        group: row.get("grp")?,
        host: row.get("host")?,
        port: row.get("port")?,
        endpoint,
        socket_path: row.get("socket_path")?,
        username: row.get("username")?,
        db: row.get("db")?,
        mode,
        sentinel_master: row.get("sentinel_master")?,
        tls,
        ssh,
        read_only: row.get("read_only")?,
        key_delimiter: row.get("key_delimiter")?,
        color: row.get("color")?,
        connect_timeout_ms: row.get::<_, i64>("connect_timeout_ms")?.max(0) as u64,
        exec_timeout_ms: row.get::<_, i64>("exec_timeout_ms")?.max(0) as u64,
        default_key_pattern: row.get("default_key_pattern")?,
        scan_batch_size: row.get::<_, i64>("scan_batch_size")?.max(1) as u64,
        has_password: row.get("has_password")?,
        remember_password: row.get("remember_password")?,
        db_aliases,
        default_key_view,
        db_filter_mode,
        db_filter_list,
        db_nav_mode,
        redact_rules,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

/// Rows the history grid reads. `key` is quoted because it collides with a
/// SQLite keyword.
const OPERATION_SELECT: &str =
    "SELECT id, conn_id, conn_name, db, kind, \"key\", detail, status, created_at FROM operations";

/// The only columns a history query may sort by, keyed by the name the UI
/// sends. Anything outside this list falls back to the timestamp, so the string
/// crossing IPC can never name a column we do not offer.
const OPERATION_SORTS: &[(&str, &str)] = &[
    ("createdAt", "created_at"),
    ("connName", "conn_name"),
    ("db", "db"),
    ("kind", "kind"),
    ("key", "\"key\""),
    ("status", "status"),
];

/// WHERE fragment for a history query plus the values bound into it, in order.
/// An absent field contributes no condition, so an empty query keeps every row.
fn operation_filters(query: &OperationQuery) -> (String, Vec<Box<dyn rusqlite::ToSql>>) {
    let mut conditions: Vec<String> = Vec::new();
    let mut binds: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();

    if let Some(conn_id) = query.conn_id {
        conditions.push("conn_id = ?".to_owned());
        binds.push(Box::new(conn_id.to_string()));
    }
    if !query.kinds.is_empty() {
        let marks = vec!["?"; query.kinds.len()].join(", ");
        conditions.push(format!("kind IN ({marks})"));
        for kind in &query.kinds {
            binds.push(Box::new(kind.clone()));
        }
    }
    if let Some(status) = query.status.as_deref() {
        conditions.push("status = ?".to_owned());
        binds.push(Box::new(status.to_owned()));
    }
    if let Some(from) = query.from {
        conditions.push("created_at >= ?".to_owned());
        binds.push(Box::new(from));
    }
    if let Some(to) = query.to {
        conditions.push("created_at < ?".to_owned());
        binds.push(Box::new(to));
    }
    if let Some(needle) = query
        .search
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        conditions.push("(\"key\" LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR conn_name LIKE ? ESCAPE '\\')".to_owned());
        for _ in 0..3 {
            binds.push(Box::new(like_pattern(needle)));
        }
    }

    let clause = if conditions.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", conditions.join(" AND "))
    };
    (clause, binds)
}

/// ORDER BY for a history query. Ties break on `rowid` so pages stay stable
/// when two operations land in the same millisecond.
fn operation_order(query: &OperationQuery) -> String {
    let column = query
        .sort_by
        .as_deref()
        .and_then(|wanted| {
            OPERATION_SORTS
                .iter()
                .find(|(name, _)| *name == wanted)
                .map(|(_, column)| *column)
        })
        .unwrap_or("created_at");
    let direction = if query.sort_desc.unwrap_or(true) {
        "DESC"
    } else {
        "ASC"
    };
    format!("ORDER BY {column} {direction}, rowid {direction}")
}

/// Wrap a search term for a `LIKE` match, escaping the wildcards so a key
/// containing `%` or `_` still finds itself.
fn like_pattern(needle: &str) -> String {
    let escaped = needle
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

fn row_to_operation(row: &rusqlite::Row<'_>) -> rusqlite::Result<OperationRecord> {
    Ok(OperationRecord {
        id: row.get("id")?,
        conn_id: row.get("conn_id")?,
        conn_name: row.get("conn_name")?,
        db: row.get("db")?,
        kind: row.get("kind")?,
        key: row.get("key")?,
        detail: row.get("detail")?,
        status: row.get("status")?,
        created_at: row.get("created_at")?,
    })
}

/// The columns a task is read back from, in the order [`row_to_task`] expects.
/// `limit` is quoted because it collides with a SQLite keyword.
const TASK_COLUMNS: &str = "id, name, source_id, source_name, source_db, target_id, target_name,
     target_db, pattern, conflict, mode, keep_ttl, keys_per_second, verify, \"limit\", all_dbs,
     created_at, updated_at";

/// The columns a run is read back from, in the order [`row_to_run`] expects.
const RUN_COLUMNS: &str = "id, task_id, status, started_at, finished_at, total, scanned, moved,
     skipped, failed, bytes, cursor, resumed_from, error, conflicts_json, failures_json,
     failures_truncated";

/// The columns a job is read back from, in the order [`row_to_job`] expects.
const JOB_COLUMNS: &str = "id, kind, title, conn, db, target_conn, target_db, status, total, done,
     affected, failed, bytes, started_at, updated_at, finished_at, error, detail, conflicts_json,
     failures_json, failures_truncated, resumable";

fn row_to_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<MigrateTask> {
    Ok(MigrateTask {
        id: column_uuid(row, "id")?,
        name: row.get("name")?,
        source_id: column_uuid(row, "source_id")?,
        source_name: row.get("source_name")?,
        source_db: column_u8(row, "source_db")?,
        target_id: column_uuid(row, "target_id")?,
        target_name: row.get("target_name")?,
        target_db: column_u8(row, "target_db")?,
        pattern: row.get("pattern")?,
        conflict: wire_word(row, "conflict")?,
        mode: wire_word(row, "mode")?,
        keep_ttl: row.get("keep_ttl")?,
        keys_per_second: column_u64(row, "keys_per_second")?.min(u64::from(u32::MAX)) as u32,
        verify: row.get("verify")?,
        limit: row
            .get::<_, Option<i64>>("limit")?
            .map(|limit| limit.max(0) as u64),
        all_dbs: row.get("all_dbs")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn row_to_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<MigrateRun> {
    Ok(MigrateRun {
        id: column_uuid(row, "id")?,
        task_id: column_uuid(row, "task_id")?,
        status: wire_word(row, "status")?,
        started_at: row.get("started_at")?,
        finished_at: row.get("finished_at")?,
        total: column_u64(row, "total")?,
        scanned: column_u64(row, "scanned")?,
        moved: column_u64(row, "moved")?,
        skipped: column_u64(row, "skipped")?,
        failed: column_u64(row, "failed")?,
        bytes: column_u64(row, "bytes")?,
        cursor: column_u64(row, "cursor")?,
        resumed_from: match row.get::<_, Option<String>>("resumed_from")? {
            Some(raw) => Some(parse_uuid(raw)?),
            None => None,
        },
        error: row.get("error")?,
        conflicts: json_column(row, "conflicts_json")?,
        failures: json_column(row, "failures_json")?,
        failures_truncated: row.get("failures_truncated")?,
    })
}

fn row_to_job(row: &rusqlite::Row<'_>) -> rusqlite::Result<JobRecord> {
    Ok(JobRecord {
        id: column_uuid(row, "id")?,
        kind: wire_word(row, "kind")?,
        title: row.get("title")?,
        conn: column_uuid(row, "conn")?,
        db: column_u8(row, "db")?,
        target_conn: match row.get::<_, Option<String>>("target_conn")? {
            Some(raw) => Some(parse_uuid(raw)?),
            None => None,
        },
        target_db: row
            .get::<_, Option<i64>>("target_db")?
            .map(|db| db.clamp(0, i64::from(u8::MAX)) as u8),
        status: wire_word(row, "status")?,
        total: column_u64(row, "total")?,
        done: column_u64(row, "done")?,
        affected: column_u64(row, "affected")?,
        failed: column_u64(row, "failed")?,
        bytes: column_u64(row, "bytes")?,
        started_at: row.get("started_at")?,
        updated_at: row.get("updated_at")?,
        finished_at: row.get("finished_at")?,
        error: row.get("error")?,
        detail: row.get("detail")?,
        conflicts: json_column(row, "conflicts_json")?,
        failures: json_column(row, "failures_json")?,
        failures_truncated: row.get("failures_truncated")?,
        resumable: row.get("resumable")?,
    })
}

/// The newest run a task has made, or nothing if it has never run.
fn latest_run(connection: &Connection, task_id: Uuid) -> Result<Option<MigrateRun>, StorageError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {RUN_COLUMNS} FROM migrate_runs WHERE task_id = ?1
         ORDER BY started_at DESC, rowid DESC LIMIT 1"
    ))?;
    let run = statement
        .query_row(params![task_id.to_string()], row_to_run)
        .optional()?;
    Ok(run)
}

/// A wire word written into a column: `skip`, `payload`, `stopped`. The row
/// reads as the interface reads, which is the point of not writing `Debug`.
fn wire<T: Serialize>(value: &T) -> Result<String, StorageError> {
    Ok(match serde_json::to_value(value)? {
        serde_json::Value::String(word) => word,
        other => other.to_string(),
    })
}

/// A wire word read back as its own type. A token this build does not know is a
/// row it cannot honestly interpret, so it fails rather than guessing.
fn wire_word<T: serde::de::DeserializeOwned>(
    row: &rusqlite::Row<'_>,
    column: &str,
) -> rusqlite::Result<T> {
    let raw: String = row.get(column)?;
    serde_json::from_value(serde_json::Value::String(raw)).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

fn json_column<T: serde::de::DeserializeOwned>(
    row: &rusqlite::Row<'_>,
    column: &str,
) -> rusqlite::Result<T> {
    let raw: String = row.get(column)?;
    serde_json::from_str(&raw).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

fn column_uuid(row: &rusqlite::Row<'_>, column: &str) -> rusqlite::Result<Uuid> {
    parse_uuid(row.get::<_, String>(column)?)
}

fn parse_uuid(raw: String) -> rusqlite::Result<Uuid> {
    Uuid::parse_str(&raw).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

fn column_u8(row: &rusqlite::Row<'_>, column: &str) -> rusqlite::Result<u8> {
    Ok(row.get::<_, i64>(column)?.clamp(0, i64::from(u8::MAX)) as u8)
}

/// A count that may lawfully be large: negative never is, so it reads as zero.
fn column_u64(row: &rusqlite::Row<'_>, column: &str) -> rusqlite::Result<u64> {
    Ok(row.get::<_, i64>(column)?.max(0) as u64)
}

fn map_decoder(row: &rusqlite::Row<'_>) -> rusqlite::Result<CustomDecoder> {
    Ok(CustomDecoder {
        id: row.get("id")?,
        name: row.get("name")?,
        decode_path: row.get("decode_path")?,
        decode_args: parse_args(&row.get::<_, String>("decode_args")?),
        encode_path: row.get("encode_path")?,
        encode_args: parse_args(&row.get::<_, String>("encode_args")?),
        auto_decode: row.get("auto_decode")?,
        sort: row.get("sort")?,
    })
}

/// `column IN (?, ?, …)`, one placeholder per value, for a list-narrowed query.
/// The list is never empty at the call site: no ticks means no condition at all.
fn in_list(column: &str, count: usize) -> String {
    let marks = vec!["?"; count].join(", ");
    format!("{column} IN ({marks})")
}

/// Read an argument list back out of the `*_args` TEXT column. New rows hold a
/// JSON array; the earliest rows held a single whitespace-separated command line,
/// so anything that is not a JSON array falls back to splitting on whitespace
/// rather than dropping the decoder's arguments.
fn parse_args(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if let Ok(list) = serde_json::from_str::<Vec<String>>(trimmed) {
        return list;
    }
    trimmed.split_whitespace().map(String::from).collect()
}

/// Persist an argument list as a JSON array for the `*_args` TEXT column.
fn write_args(args: &[String]) -> String {
    serde_json::to_string(args).unwrap_or_else(|_| "[]".to_string())
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default()
}

/// Adds the secret columns to a database written before they existed. SQLite
/// has no `ADD COLUMN IF NOT EXISTS`, so each column is probed first; running
/// this on every open is cheap and idempotent.
fn ensure_secret_columns(connection: &Connection) -> Result<(), StorageError> {
    let added = add_column(
        connection,
        "password",
        "ALTER TABLE connections ADD COLUMN password TEXT",
    )?;
    add_column(
        connection,
        "remember_password",
        "ALTER TABLE connections ADD COLUMN remember_password INTEGER NOT NULL DEFAULT 1",
    )?;
    if added {
        // The old markers pointed at keychain entries that were not imported,
        // so every row starts out with genuinely no stored secret.
        connection
            .execute("UPDATE connections SET has_password = 0", [])
            .map_err(StorageError::Migration)?;
    }
    Ok(())
}

/// Adds `ddl` unless the column already exists; true when it was created now.
fn add_column(connection: &Connection, column: &str, ddl: &str) -> Result<bool, StorageError> {
    add_column_to(connection, "connections", column, ddl)
}

/// The same idempotent add, for a table other than `connections`.
fn add_column_to(
    connection: &Connection,
    table: &str,
    column: &str,
    ddl: &str,
) -> Result<bool, StorageError> {
    let present: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info(?1) WHERE name = ?2",
            params![table, column],
            |row| row.get(0),
        )
        .map_err(StorageError::Migration)?;
    if present > 0 {
        return Ok(false);
    }
    connection
        .execute(ddl, [])
        .map_err(StorageError::Migration)?;
    Ok(true)
}

/// One-time upgrade from free-text group names to the `groups` tree.
/// Every distinct legacy `grp` value becomes a root group, and matching
/// connections are rewritten to reference the new id. Values that already
/// name an existing group (i.e. ids from a prior run) are left untouched, so
/// this is safe to call on every open.
fn migrate_legacy_groups(connection: &Connection) -> Result<(), StorageError> {
    let names: Vec<String> = {
        let mut statement = connection.prepare(
            "SELECT DISTINCT grp FROM connections
             WHERE grp IS NOT NULL AND TRIM(grp) <> ''",
        )?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    for name in names {
        let already_id: Option<String> = connection
            .query_row(
                "SELECT id FROM groups WHERE id = ?1",
                params![name],
                |row| row.get(0),
            )
            .optional()?;
        if already_id.is_some() {
            continue;
        }
        let id = Uuid::new_v4().to_string();
        let now = now_millis();
        connection.execute(
            "INSERT INTO groups (id, name, parent_id, sort, created_at, updated_at)
             VALUES (?1, ?2, NULL, ?3, ?4, ?4)",
            params![id, name, now, now],
        )?;
        connection.execute(
            "UPDATE connections SET grp = ?1 WHERE grp = ?2",
            params![id, name],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rediscat_sdk::{
        JobKind, MAX_KEY_VERSION_NOTE_CHARS, MigrationConflict, MigrationFailure, MigrationMode,
        MigrationResult,
    };

    fn sample(name: &str) -> ConnectionProfile {
        ConnectionProfile {
            name: name.into(),
            host: "127.0.0.1".into(),
            ..ConnectionProfile::default()
        }
    }

    #[test]
    fn stores_and_lists_profiles() {
        let store = ProfileStore::open_in_memory().expect("store");
        let saved = store.upsert(sample("Local")).expect("save");
        assert!(!saved.id.is_nil());
        assert!(saved.created_at > 0);

        let profiles = store.list().expect("list");
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].id, saved.id);
        assert_eq!(profiles[0].name, "Local");
        assert_eq!(profiles[0].key_delimiter, ":");
        assert_eq!(profiles[0].mode, rediscat_sdk::ConnectionMode::Standalone);
    }

    #[test]
    fn updating_keeps_identity_and_created_at() {
        let store = ProfileStore::open_in_memory().expect("store");
        let saved = store.upsert(sample("Local")).expect("save");
        let mut edited = saved.clone();
        edited.name = "Local copy".into();
        edited.port = 6380;
        let updated = store.upsert(edited).expect("update");

        assert_eq!(updated.id, saved.id);
        assert_eq!(updated.created_at, saved.created_at);
        assert_eq!(updated.port, 6380);
        assert_eq!(store.list().expect("list").len(), 1);
    }

    #[test]
    fn round_trips_nested_tls_and_ssh() {
        let store = ProfileStore::open_in_memory().expect("store");
        let mut profile = sample("Secure");
        profile.tls.enabled = true;
        profile.tls.insecure = true;
        profile.ssh.enabled = true;
        profile.ssh.host = "jump.example.com".into();
        profile.ssh.port = 2222;
        store.upsert(profile).expect("save");

        let stored = store.list().expect("list").remove(0);
        assert!(stored.tls.enabled);
        assert!(stored.tls.insecure);
        assert!(stored.ssh.enabled);
        assert_eq!(stored.ssh.port, 2222);
    }

    #[test]
    fn round_trips_db_aliases_and_default_view() {
        let store = ProfileStore::open_in_memory().expect("store");
        let mut profile = sample("Aliased");
        profile.db_aliases.insert("0".into(), "users".into());
        profile.db_aliases.insert("7".into(), "analytics".into());
        profile.default_key_view = rediscat_sdk::KeyViewMode::Flat;
        profile.db_filter_mode = rediscat_sdk::DbFilterMode::Exclude;
        profile.db_filter_list = vec![1, 5, 9];
        store.upsert(profile).expect("save");

        let stored = store.get(store.list().unwrap()[0].id).unwrap().unwrap();
        assert_eq!(stored.db_aliases.len(), 2);
        assert_eq!(stored.db_aliases.get("0"), Some(&"users".to_string()));
        assert_eq!(stored.db_aliases.get("7"), Some(&"analytics".to_string()));
        assert_eq!(stored.default_key_view, rediscat_sdk::KeyViewMode::Flat);
        assert_eq!(stored.db_filter_mode, rediscat_sdk::DbFilterMode::Exclude);
        assert_eq!(stored.db_filter_list, vec![1, 5, 9]);
    }

    #[test]
    fn defaults_view_and_aliases_when_absent() {
        let store = ProfileStore::open_in_memory().expect("store");
        store.upsert(sample("Plain")).expect("save");
        let stored = store.list().expect("list").remove(0);
        assert!(stored.db_aliases.is_empty());
        assert_eq!(stored.default_key_view, rediscat_sdk::KeyViewMode::Tree);
        assert_eq!(stored.db_filter_mode, rediscat_sdk::DbFilterMode::All);
        assert!(stored.db_filter_list.is_empty());
    }

    #[test]
    fn round_trips_redact_rules() {
        let store = ProfileStore::open_in_memory().expect("store");
        let mut profile = sample("Guarded");
        profile.redact_rules = vec![
            rediscat_sdk::RedactRule {
                id: "rule-1".into(),
                pattern: "session:*".into(),
                enabled: true,
            },
            rediscat_sdk::RedactRule {
                id: "rule-2".into(),
                pattern: "*token*".into(),
                enabled: false,
            },
        ];
        store.upsert(profile).expect("save");

        let stored = store.get(store.list().unwrap()[0].id).unwrap().unwrap();
        assert_eq!(stored.redact_rules.len(), 2);
        assert_eq!(stored.redact_rules[0].pattern, "session:*");
        assert!(stored.redact_rules[0].enabled);
        assert!(!stored.redact_rules[1].enabled);
    }

    #[test]
    fn defaults_redact_rules_to_empty() {
        let store = ProfileStore::open_in_memory().expect("store");
        store.upsert(sample("Plain rules")).expect("save");
        let stored = store.list().expect("list").remove(0);
        assert!(stored.redact_rules.is_empty());
    }

    #[test]
    fn round_trips_a_unix_socket_endpoint() {
        let store = ProfileStore::open_in_memory().expect("store");
        let mut profile = sample("Socket");
        profile.endpoint = rediscat_sdk::EndpointKind::Unix;
        profile.socket_path = Some("/var/run/redis/redis.sock".into());
        store.upsert(profile).expect("save");

        let stored = store.get(store.list().unwrap()[0].id).unwrap().unwrap();
        assert_eq!(stored.endpoint, rediscat_sdk::EndpointKind::Unix);
        assert_eq!(
            stored.socket_path.as_deref(),
            Some("/var/run/redis/redis.sock")
        );
        // The TCP address is still on the row, so switching back finds it.
        assert_eq!(stored.host, "127.0.0.1");
        assert_eq!(stored.port, 6379);
    }

    #[test]
    fn defaults_a_profile_to_tcp() {
        let store = ProfileStore::open_in_memory().expect("store");
        store.upsert(sample("Plain endpoint")).expect("save");
        let stored = store.list().expect("list").remove(0);
        assert_eq!(stored.endpoint, rediscat_sdk::EndpointKind::Tcp);
        assert!(stored.socket_path.is_none());
    }

    #[test]
    fn a_blank_socket_path_is_stored_as_absent() {
        let store = ProfileStore::open_in_memory().expect("store");
        let mut profile = sample("Blank socket");
        profile.endpoint = rediscat_sdk::EndpointKind::Unix;
        profile.socket_path = Some("   ".into());
        store.upsert(profile).expect("save");

        let stored = store.list().expect("list").remove(0);
        assert!(stored.socket_path.is_none());
    }

    #[test]
    fn deletes_profiles() {
        let store = ProfileStore::open_in_memory().expect("store");
        let saved = store.upsert(sample("Local")).expect("save");
        assert!(store.delete(saved.id).expect("delete"));
        assert!(store.list().expect("list").is_empty());
    }

    #[test]
    fn stores_and_clears_the_encrypted_password_blob() {
        let store = ProfileStore::open_in_memory().expect("store");
        let saved = store.upsert(sample("Local")).expect("save");
        assert_eq!(store.password_blob(saved.id).expect("read"), None);

        store
            .set_password_blob(saved.id, Some("nonce+ct+tag"))
            .expect("write");
        assert_eq!(
            store.password_blob(saved.id).expect("read").as_deref(),
            Some("nonce+ct+tag")
        );
        // The marker follows the blob so the UI never lies about a stored secret.
        assert!(store.get(saved.id).expect("get").unwrap().has_password);

        store.set_password_blob(saved.id, None).expect("clear");
        assert_eq!(store.password_blob(saved.id).expect("read"), None);
        assert!(!store.get(saved.id).expect("get").unwrap().has_password);
        // A missing profile has no secret to leak.
        assert!(matches!(
            store.set_password_blob(Uuid::new_v4(), Some("x")),
            Err(StorageError::NotFound(_))
        ));
    }

    #[test]
    fn upsert_never_touches_a_stored_password() {
        let store = ProfileStore::open_in_memory().expect("store");
        let mut profile = sample("Local");
        profile.remember_password = false;
        let saved = store.upsert(profile).expect("save");
        store
            .set_password_blob(saved.id, Some("blob"))
            .expect("write");

        let mut edited = store.get(saved.id).expect("get").unwrap();
        edited.name = "Local renamed".into();
        store.upsert(edited).expect("rename");

        assert_eq!(
            store.password_blob(saved.id).expect("read").as_deref(),
            Some("blob")
        );
        let after = store.get(saved.id).expect("get").unwrap();
        assert!(!after.remember_password);
        assert!(after.has_password);
    }

    #[test]
    fn upgrades_a_legacy_database_without_the_secret_columns() {
        let connection = Connection::open_in_memory().expect("memory");
        connection
            .execute_batch(MIGRATION_V1)
            .expect("legacy schema");
        connection
            .execute(
                "INSERT INTO connections (
                    id, name, host, port, db, mode, tls_json, ssh_json,
                    read_only, key_delimiter, connect_timeout_ms, has_password,
                    created_at, updated_at
                 ) VALUES ('00000000-0000-0000-0000-000000000001', 'old', 'h',
                           6379, 0, 'standalone', '{}', '{}', 0, ':', 5000, 1, 1, 1)",
                [],
            )
            .expect("legacy row");

        let store = ProfileStore::from_connection(connection).expect("migrate");
        let legacy = Uuid::parse_str("00000000-0000-0000-0000-000000000001").expect("uuid");
        let profile = store.get(legacy).expect("get").unwrap();
        // Old rows had no say in the matter, so they default to remembering.
        assert!(profile.remember_password);
        // Their keychain secrets were not imported, so the marker is reset.
        assert!(!profile.has_password);
        assert_eq!(store.password_blob(legacy).expect("read"), None);
        // And the migration is safe to run again.
        let store = ProfileStore::from_connection(Connection::open_in_memory().expect("memory"));
        assert!(store.is_ok());
    }

    #[test]
    fn stores_and_clears_the_encrypted_ssh_secret() {
        let store = ProfileStore::open_in_memory().expect("store");
        let mut profile = sample("Bastioned");
        profile.ssh.enabled = true;
        profile.ssh.has_password = true;
        let saved = store.upsert(profile).expect("save");
        assert_eq!(store.ssh_password_blob(saved.id).expect("read"), None);

        store
            .set_ssh_password_blob(saved.id, Some("nonce+ct+tag"))
            .expect("write");
        assert_eq!(
            store.ssh_password_blob(saved.id).expect("read").as_deref(),
            Some("nonce+ct+tag")
        );
        // The two secrets are separate: writing one leaves the other alone.
        assert_eq!(store.password_blob(saved.id).expect("read"), None);

        store.set_ssh_password_blob(saved.id, None).expect("clear");
        assert_eq!(store.ssh_password_blob(saved.id).expect("read"), None);
        assert!(matches!(
            store.set_ssh_password_blob(Uuid::new_v4(), Some("x")),
            Err(StorageError::NotFound(_))
        ));
    }

    #[test]
    fn creates_and_renames_nested_groups() {
        let store = ProfileStore::open_in_memory().expect("store");
        let root = store.create_group("Prod", None).expect("root");
        let child = store
            .create_group("Cache", Some(root.id.clone()))
            .expect("child");
        assert_eq!(store.list_groups().expect("list").len(), 2);
        assert_eq!(child.parent_id.as_deref(), Some(root.id.as_str()));

        store.rename_group(&child.id, "Redis").expect("rename");
        let groups = store.list_groups().expect("list");
        assert_eq!(
            groups.iter().find(|g| g.id == child.id).unwrap().name,
            "Redis"
        );
    }

    #[test]
    fn move_group_rejects_cycles() {
        let store = ProfileStore::open_in_memory().expect("store");
        let root = store.create_group("A", None).unwrap();
        let child = store.create_group("B", Some(root.id.clone())).unwrap();
        assert!(store.move_group(&root.id, Some(child.id.clone())).is_err());
        assert!(store.move_group(&root.id, None).is_ok());
    }

    #[test]
    fn delete_group_promotes_children_and_ungroups_connections() {
        let store = ProfileStore::open_in_memory().expect("store");
        let root = store.create_group("Root", None).unwrap();
        let child = store.create_group("Child", Some(root.id.clone())).unwrap();
        let profile = ConnectionProfile {
            name: "svc".into(),
            host: "h".into(),
            group: Some(root.id.clone()),
            ..ConnectionProfile::default()
        };
        let saved = store.upsert(profile).unwrap();

        store.delete_group(&root.id).expect("delete root");
        // Child promoted to the deleted group's (absent) parent.
        let groups = store.list_groups().expect("list");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].id, child.id);
        assert!(groups[0].parent_id.is_none());
        // Connections are kept but ungrouped.
        assert_eq!(store.get(saved.id).unwrap().unwrap().group, None);
    }

    #[test]
    fn assigns_and_clears_connection_group() {
        let store = ProfileStore::open_in_memory().expect("store");
        let group = store.create_group("Team", None).unwrap();
        let profile = ConnectionProfile {
            name: "svc".into(),
            host: "h".into(),
            ..ConnectionProfile::default()
        };
        let saved = store.upsert(profile).unwrap();

        store
            .set_connection_group(saved.id, Some(group.id.clone()))
            .expect("assign");
        assert_eq!(
            store.get(saved.id).unwrap().unwrap().group.as_deref(),
            Some(group.id.as_str())
        );

        store
            .set_connection_group(saved.id, None)
            .expect("unassign");
        assert_eq!(store.get(saved.id).unwrap().unwrap().group, None);
    }

    #[test]
    fn queries_pages_and_prunes_operations() {
        fn filtered(patch: impl FnOnce(&mut OperationQuery)) -> OperationQuery {
            let mut query = OperationQuery {
                offset: 0,
                limit: 50,
                ..Default::default()
            };
            patch(&mut query);
            query
        }

        let store = ProfileStore::open_in_memory().expect("store");
        let conn = Uuid::new_v4();
        let other = Uuid::new_v4();
        let start = now_millis();
        store
            .record_operation(conn, "Local", 0, "setString", Some("a:1"), None, "ok")
            .expect("record 1");
        store
            .record_operation(
                other,
                "Other",
                2,
                "keyDelete",
                Some("user%name"),
                Some("removed 2 keys"),
                "error",
            )
            .expect("record 2");

        // Unfiltered: everything, newest first.
        let all = store.query_operations(&filtered(|_| {})).expect("all");
        assert_eq!((all.total, all.rows.len()), (2, 2));
        assert_eq!(all.rows[0].conn_id, other.to_string());

        // Connection, kind and status narrow the same table.
        let scoped = store
            .query_operations(&filtered(|query| query.conn_id = Some(conn)))
            .expect("scoped");
        assert_eq!(scoped.total, 1);
        assert_eq!(scoped.rows[0].kind, "setString");
        assert_eq!(scoped.rows[0].key.as_deref(), Some("a:1"));
        let failed = store
            .query_operations(&filtered(|query| {
                query.kinds = vec!["keyDelete".to_owned(), "hashSet".to_owned()];
                query.status = Some("error".to_owned());
            }))
            .expect("failed");
        assert_eq!(failed.total, 1);
        assert_eq!(failed.rows[0].detail.as_deref(), Some("removed 2 keys"));

        // Search covers key, detail and connection name; `%` stays literal.
        for (needle, want) in [("Other", 1), ("removed 2", 1), ("user%name", 1), ("a:2", 0)] {
            let found = store
                .query_operations(&filtered(|query| {
                    query.search = Some(needle.to_owned());
                }))
                .expect("search");
            assert_eq!((needle, found.total), (needle, want));
        }

        // The window includes `from` and excludes `to`.
        assert_eq!(
            store
                .query_operations(&filtered(|query| query.from = Some(start - 1)))
                .expect("from")
                .total,
            2
        );
        assert_eq!(
            store
                .query_operations(&filtered(|query| query.to = Some(start - 1)))
                .expect("to")
                .total,
            0
        );

        // Sorting walks a chosen column; paging slices the sorted set while
        // still reporting the full total.
        let by_db = store
            .query_operations(&filtered(|query| {
                query.sort_by = Some("db".to_owned());
                query.sort_desc = Some(false);
            }))
            .expect("by_db");
        assert_eq!(by_db.rows[0].db, 0);
        let asc_by_key = |offset| {
            store
                .query_operations(&filtered(|query| {
                    query.sort_by = Some("key".to_owned());
                    query.sort_desc = Some(false);
                    query.limit = 1;
                    query.offset = offset;
                }))
                .expect("paged")
        };
        let first = asc_by_key(0);
        assert_eq!((first.total, first.rows.len()), (2, 1));
        assert_eq!(first.rows[0].key.as_deref(), Some("a:1"));
        assert_eq!(asc_by_key(1).rows[0].key.as_deref(), Some("user%name"));
        assert!(asc_by_key(9).rows.is_empty());

        // Deleting by id removes exactly the selected rows.
        let doomed = vec![all.rows[0].id.clone()];
        assert_eq!(store.delete_operations(&doomed).expect("delete"), 1);
        assert_eq!(store.delete_operations(&[]).expect("no ids"), 0);
        let left = store.query_operations(&filtered(|_| {})).expect("left");
        assert_eq!(
            (left.total, left.rows[0].conn_id.as_str()),
            (1, conn.to_string().as_str())
        );

        // Clear can still target one connection, or the whole log.
        assert_eq!(
            store.clear_operations(Some(other)).expect("gone already"),
            0
        );
        assert_eq!(store.clear_operations(Some(conn)).expect("clear one"), 1);
        assert_eq!(
            store
                .query_operations(&filtered(|_| {}))
                .expect("empty")
                .total,
            0
        );
        store
            .record_operation(conn, "Local", 0, "setString", Some("a:3"), None, "ok")
            .expect("record 3");
        assert_eq!(store.clear_operations(None).expect("clear all"), 1);
        assert!(
            store
                .query_operations(&filtered(|_| {}))
                .expect("after clear")
                .rows
                .is_empty()
        );
    }

    #[test]
    fn creates_updates_and_deletes_custom_decoders() {
        let store = ProfileStore::open_in_memory().expect("store");
        let draft = CustomDecoder {
            id: String::new(),
            name: "My gzip".into(),
            decode_path: "/usr/bin/gzip".into(),
            decode_args: vec!["-dc".into(), "{VALUE}".into()],
            encode_path: String::new(),
            encode_args: Vec::new(),
            auto_decode: true,
            sort: 0,
        };
        let saved = store.upsert_decoder(&draft).expect("insert");
        assert!(!saved.id.is_empty());
        assert_eq!(store.list_decoders().expect("list").len(), 1);
        assert!(store.get_decoder(&saved.id).expect("get").is_some());

        let mut edited = saved.clone();
        edited.name = "Renamed".into();
        edited.encode_path = "/usr/bin/gzip".into();
        let again = store.upsert_decoder(&edited).expect("update");
        assert_eq!(again.id, saved.id);
        assert_eq!(store.list_decoders().expect("list").len(), 1);
        assert_eq!(
            store.get_decoder(&saved.id).expect("get").unwrap().name,
            "Renamed"
        );

        store.delete_decoder(&saved.id).expect("delete");
        assert!(store.get_decoder(&saved.id).expect("get").is_none());
    }

    #[test]
    fn decoder_args_round_trip_and_legacy_fallback() {
        assert!(parse_args("").is_empty());
        assert_eq!(
            parse_args(r#"["-dc","{VALUE}"]"#),
            vec!["-dc".to_string(), "{VALUE}".to_string()]
        );
        // The earliest rows stored one whitespace-separated command line; those
        // still read back as separate arguments instead of being dropped.
        assert_eq!(
            parse_args("-dc {VALUE}"),
            vec!["-dc".to_string(), "{VALUE}".to_string()]
        );
        // An argument carrying its own space survives a write/read round trip,
        // which splitting on whitespace could never represent.
        let args = vec!["-c".to_string(), "echo hi".to_string()];
        assert_eq!(parse_args(&write_args(&args)), args);
    }

    #[test]
    fn upsert_rejects_blank_name_or_path() {
        let store = ProfileStore::open_in_memory().expect("store");
        let base = CustomDecoder {
            id: String::new(),
            name: "d".into(),
            decode_path: "/bin/x".into(),
            decode_args: Vec::new(),
            encode_path: String::new(),
            encode_args: Vec::new(),
            auto_decode: false,
            sort: 0,
        };
        let no_name = CustomDecoder {
            name: "   ".into(),
            ..base.clone()
        };
        let no_path = CustomDecoder {
            decode_path: "  ".into(),
            ..base.clone()
        };
        assert!(store.upsert_decoder(&no_name).is_err());
        assert!(store.upsert_decoder(&no_path).is_err());
        assert!(store.upsert_decoder(&base).is_ok());
    }

    fn sample_task(name: &str) -> MigrateTask {
        MigrateTask {
            id: Uuid::nil(),
            name: name.into(),
            source_id: Uuid::parse_str("11111111-1111-1111-1111-111111111111").unwrap_or_default(),
            source_name: "cache-a".into(),
            source_db: 2,
            target_id: Uuid::parse_str("22222222-2222-2222-2222-222222222222").unwrap_or_default(),
            target_name: "cache-b".into(),
            target_db: 5,
            pattern: Some("user:*".into()),
            conflict: MigrationConflict::Suffix,
            mode: MigrationMode::Rebuild,
            keep_ttl: false,
            keys_per_second: 750,
            verify: true,
            limit: Some(900),
            all_dbs: true,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn sample_run(task_id: Uuid, at: i64) -> MigrateRun {
        MigrateRun::starting(Uuid::new_v4(), task_id, 300, None, at)
    }

    #[test]
    fn saves_edits_and_deletes_a_migration_task() {
        let store = ProfileStore::open_in_memory().expect("store");
        let saved = store
            .save_migrate_task(&sample_task("nightly"))
            .expect("insert");
        assert!(!saved.id.is_nil());
        assert!(
            saved.created_at > 0,
            "the store stamps the moment it was made"
        );

        let read = store
            .get_migrate_task(saved.id)
            .expect("get")
            .expect("a saved task");
        assert_eq!(read.name, "nightly");
        assert_eq!(read.source_name, "cache-a");
        assert_eq!(read.source_db, 2);
        assert_eq!(read.target_db, 5);
        assert_eq!(read.pattern.as_deref(), Some("user:*"));
        assert_eq!(read.conflict, MigrationConflict::Suffix);
        assert_eq!(read.mode, MigrationMode::Rebuild);
        assert!(!read.keep_ttl);
        assert_eq!(read.keys_per_second, 750);
        assert_eq!(read.limit, Some(900));
        assert!(read.all_dbs, "every database is a saved rule of its own");
        assert!(read.verify, "a boolean survives as itself, not as a number");

        let edited = store
            .save_migrate_task(&MigrateTask {
                name: "  renamed  ".into(),
                limit: None,
                ..saved.clone()
            })
            .expect("update");
        assert_eq!(edited.id, saved.id);
        assert_eq!(edited.name, "renamed", "a pasted name is trimmed");
        assert_eq!(edited.created_at, saved.created_at, "the first stamp stays");
        assert_eq!(store.migrate_tasks().expect("list").len(), 1);

        store.delete_migrate_task(saved.id).expect("delete");
        assert!(store.get_migrate_task(saved.id).expect("get").is_none());
        assert!(matches!(
            store.delete_migrate_task(saved.id),
            Err(StorageError::NotFound(_))
        ));
    }

    #[test]
    fn a_shape_without_a_name_is_refused() {
        let store = ProfileStore::open_in_memory().expect("store");
        assert!(matches!(
            store.save_migrate_task(&sample_task("   ")),
            Err(StorageError::InvalidRow(_))
        ));
        assert!(store.migrate_tasks().expect("list").is_empty());
    }

    #[test]
    fn a_task_lists_with_the_run_it_made_last() {
        let store = ProfileStore::open_in_memory().expect("store");
        let task = store
            .save_migrate_task(&sample_task("nightly"))
            .expect("insert");
        let views = store.migrate_tasks().expect("list");
        assert_eq!(views.len(), 1);
        assert!(views[0].last_run.is_none(), "it has not run yet");
        assert_eq!(views[0].run_count, 0);

        let older = sample_run(task.id, 1_000);
        store.start_migrate_run(&older).expect("first run");
        let newer = sample_run(task.id, 2_000);
        store.start_migrate_run(&newer).expect("second run");

        let views = store.migrate_tasks().expect("list");
        assert_eq!(views[0].run_count, 2);
        let last = views[0].last_run.as_ref().expect("a last run");
        assert_eq!(last.id, newer.id, "the newest start is the state shown");
        assert_eq!(last.status, RunStatus::Running);
        assert_eq!(last.total, 300);

        let runs = store.migrate_runs(task.id).expect("runs");
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].id, newer.id, "newest first");
    }

    #[test]
    fn a_settled_run_replaces_the_row_it_began_as() {
        let store = ProfileStore::open_in_memory().expect("store");
        let task = store
            .save_migrate_task(&sample_task("nightly"))
            .expect("insert");
        let mut run = sample_run(task.id, 1_000);
        store.start_migrate_run(&run).expect("begin");
        run.settled_by(
            &MigrationResult {
                job: run.id,
                total: 300,
                scanned: 300,
                moved: 298,
                skipped: 2,
                bytes: 4_096,
                conflicts: vec!["user:7".into()],
                failures: vec![MigrationFailure {
                    key: "user:9".into(),
                    reason: "the destination refused the payload".into(),
                }],
                done: true,
                ..MigrationResult::default()
            },
            2_000,
        );
        store.finish_migrate_run(&run).expect("settle");

        let listed = store.migrate_runs(task.id).expect("runs");
        assert_eq!(listed.len(), 1, "a run is written over, not appended to");
        let settled = &listed[0];
        assert_eq!(settled.status, RunStatus::Partial);
        assert_eq!(settled.finished_at, Some(2_000));
        assert_eq!(settled.moved, 298);
        assert_eq!(settled.skipped, 2);
        assert_eq!(settled.bytes, 4_096);
        assert_eq!(settled.conflicts, vec!["user:7".to_string()]);
        assert_eq!(settled.failures.len(), 1);
        assert_eq!(settled.failures[0].key, "user:9");
        assert!(matches!(
            store.finish_migrate_run(&sample_run(task.id, 3_000)),
            Err(StorageError::NotFound(_))
        ));
    }

    #[test]
    fn a_resumed_run_remembers_where_it_picked_up() {
        let store = ProfileStore::open_in_memory().expect("store");
        let task = store
            .save_migrate_task(&sample_task("nightly"))
            .expect("insert");
        let first = sample_run(task.id, 1_000);
        store.start_migrate_run(&first).expect("begin");
        let resumed = MigrateRun::starting(Uuid::new_v4(), task.id, 300, Some(first.id), 1_500);
        store.start_migrate_run(&resumed).expect("resume");

        let runs = store.migrate_runs(task.id).expect("runs");
        assert_eq!(runs[0].resumed_from, Some(first.id));
        assert_eq!(runs[1].resumed_from, None);
    }

    #[test]
    fn deleting_a_task_takes_its_runs_with_it() {
        let store = ProfileStore::open_in_memory().expect("store");
        let task = store
            .save_migrate_task(&sample_task("nightly"))
            .expect("insert");
        store
            .start_migrate_run(&sample_run(task.id, 1_000))
            .expect("begin");
        store.delete_migrate_task(task.id).expect("delete");
        assert!(store.migrate_runs(task.id).expect("runs").is_empty());
    }

    #[test]
    fn a_run_the_last_session_left_walking_is_closed_out() {
        let store = ProfileStore::open_in_memory().expect("store");
        let task = store
            .save_migrate_task(&sample_task("nightly"))
            .expect("insert");
        let orphan = sample_run(task.id, 1_000);
        store.start_migrate_run(&orphan).expect("begin");
        assert_eq!(store.settle_orphan_runs().expect("close"), 1);

        let runs = store.migrate_runs(task.id).expect("runs");
        assert_eq!(runs[0].status, RunStatus::Error);
        assert!(runs[0].finished_at.is_some());
        assert!(runs[0].error.is_some(), "the row says why it ended");
        assert_eq!(store.settle_orphan_runs().expect("nothing left"), 0);
    }

    fn sample_job(kind: JobKind, at: i64) -> JobRecord {
        JobRecord::starting(Uuid::new_v4(), kind, Uuid::new_v4(), 3, 120, at)
            .with_title("nightly")
            .towards(Uuid::new_v4(), 7)
    }

    #[test]
    fn a_job_is_listed_while_it_runs_and_settles_over_its_row() {
        let store = ProfileStore::open_in_memory().expect("store");
        let job = sample_job(JobKind::Migrate, 1_000);
        store.start_job(&job).expect("begin");

        let listed = store.jobs(&JobsQuery::default()).expect("list");
        assert_eq!(
            listed.len(),
            1,
            "a job is listed before it has done anything"
        );
        assert_eq!(listed[0].status, JobStatus::Running);
        assert_eq!(listed[0].title, "nightly");
        assert_eq!(listed[0].db, 3);
        assert_eq!(listed[0].target_db, Some(7));
        assert_eq!(listed[0].total, 120);

        let mut settled = job.clone();
        settled.status = JobStatus::Failed;
        settled.done = 120;
        settled.affected = 118;
        settled.failed = 2;
        settled.bytes = 4_096;
        settled.updated_at = 2_000;
        settled.finished_at = Some(2_000);
        settled.error = Some("the destination refused a payload".into());
        settled.detail = Some("user:*".into());
        settled.conflicts = vec!["user:7".into()];
        settled.failures = vec![MigrationFailure {
            key: "user:9".into(),
            reason: "WRONGTYPE".into(),
        }];
        settled.resumable = true;
        store.finish_job(&settled).expect("settle");

        let read = store.job(job.id).expect("get").expect("the same row");
        assert_eq!(read.status, JobStatus::Failed);
        assert_eq!(read.finished_at, Some(2_000));
        assert_eq!(read.affected, 118);
        assert_eq!(read.failed, 2);
        assert_eq!(read.bytes, 4_096);
        assert_eq!(read.detail.as_deref(), Some("user:*"));
        assert_eq!(read.conflicts, vec!["user:7".to_string()]);
        assert_eq!(read.failures[0].key, "user:9");
        assert!(read.resumable);
        assert_eq!(
            read.started_at, job.started_at,
            "the moment it began is not rewritten",
        );
        assert!(matches!(
            store.finish_job(&sample_job(JobKind::Delete, 3_000)),
            Err(StorageError::NotFound(_)),
        ));
    }

    #[test]
    fn a_running_job_row_carries_how_far_it_has_got() {
        let store = ProfileStore::open_in_memory().expect("store");
        let job = sample_job(JobKind::Copy, 1_000);
        store.start_job(&job).expect("begin");

        store.progress_job(job.id, 40, 39, 120).expect("paint");
        let read = store.job(job.id).expect("get").expect("the row");
        assert_eq!(read.done, 40);
        assert_eq!(read.affected, 39);
        assert_eq!(read.status, JobStatus::Running);

        // A sweep can meet more keys than the window counted, but a total never
        // shrinks back to a figure a later event happened to carry.
        store.progress_job(job.id, 130, 130, 130).expect("grown");
        assert_eq!(store.job(job.id).expect("get").expect("row").total, 130);
        store
            .progress_job(job.id, 131, 131, 120)
            .expect("smaller total");
        assert_eq!(store.job(job.id).expect("get").expect("row").total, 130);

        // A settled row is closed: a late event must not move its figures.
        let mut settled = job.clone();
        settled.status = JobStatus::Succeeded;
        settled.done = 40;
        settled.affected = 40;
        settled.finished_at = Some(2_000);
        settled.updated_at = 2_000;
        store.finish_job(&settled).expect("settle");
        store.progress_job(job.id, 1, 1, 1).expect("late paint");
        assert_eq!(store.job(job.id).expect("get").expect("row").done, 40);
    }

    #[test]
    fn the_list_filters_by_kind_and_pages_newest_first() {
        let store = ProfileStore::open_in_memory().expect("store");
        let old = sample_job(JobKind::Delete, 1_000);
        let new = sample_job(JobKind::Export, 2_000);
        store.start_job(&old).expect("old");
        store.start_job(&new).expect("new");

        let listed = store.jobs(&JobsQuery::default()).expect("list");
        assert_eq!(listed[0].id, new.id, "newest first");
        assert_eq!(listed[1].id, old.id);

        let only_exports = store
            .jobs(&JobsQuery {
                kinds: vec![JobKind::Export],
                ..JobsQuery::default()
            })
            .expect("kind filter");
        assert_eq!(only_exports.len(), 1);
        assert_eq!(only_exports[0].id, new.id);

        // Ticks are a set: two kinds come back together, in the list's own order.
        let both = store
            .jobs(&JobsQuery {
                kinds: vec![JobKind::Delete, JobKind::Export],
                ..JobsQuery::default()
            })
            .expect("two kinds");
        assert_eq!(both.len(), 2);

        let none_failed = store
            .jobs(&JobsQuery {
                statuses: vec![JobStatus::Failed],
                ..JobsQuery::default()
            })
            .expect("state filter");
        assert!(none_failed.is_empty(), "nothing has failed yet");

        let second = store
            .jobs(&JobsQuery {
                limit: 1,
                offset: 1,
                ..JobsQuery::default()
            })
            .expect("second page");
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].id, old.id);
    }

    #[test]
    fn the_counts_say_what_is_running_and_what_ended_badly() {
        let store = ProfileStore::open_in_memory().expect("store");
        let running = sample_job(JobKind::Delete, 1_000);
        store.start_job(&running).expect("running");
        let failed = sample_job(JobKind::Export, 2_000);
        store.start_job(&failed).expect("failed");
        let mut settled = failed;
        settled.status = JobStatus::Failed;
        settled.finished_at = Some(2_500);
        store.finish_job(&settled).expect("settle");

        let counts = store.job_counts().expect("counts");
        assert_eq!(counts.running, 1);
        assert_eq!(counts.failed, 1);
        assert_eq!(counts.queued, 0);
    }

    #[test]
    fn only_a_settled_job_can_be_dropped_from_the_list() {
        let store = ProfileStore::open_in_memory().expect("store");
        let job = sample_job(JobKind::Import, 1_000);
        store.start_job(&job).expect("begin");
        assert!(!store.dismiss_job(job.id).expect("still running"));
        assert!(store.job(job.id).expect("get").is_some());

        let mut settled = job.clone();
        settled.status = JobStatus::Succeeded;
        settled.finished_at = Some(2_000);
        store.finish_job(&settled).expect("settle");
        assert!(store.dismiss_job(job.id).expect("drop"));
        assert!(store.job(job.id).expect("get").is_none());
        assert!(!store.dismiss_job(job.id).expect("nothing left"));
    }

    #[test]
    fn a_partial_job_is_settled_counted_and_can_be_dropped() {
        let store = ProfileStore::open_in_memory().expect("store");
        let job = sample_job(JobKind::Copy, 1_000);
        store.start_job(&job).expect("begin");

        let mut settled = job.clone();
        settled.status = JobStatus::Partial;
        settled.failed = 2;
        settled.affected = 8;
        settled.finished_at = Some(2_000);
        store.finish_job(&settled).expect("settle");

        let read = store.job(job.id).expect("get").expect("row");
        assert_eq!(read.status, JobStatus::Partial);
        assert_eq!(store.job_counts().expect("counts").failed, 1);
        assert!(store.dismiss_job(job.id).expect("drop"));
    }

    #[test]
    fn favorites_are_scoped_to_a_connection_and_editable() {
        let store = ProfileStore::open_in_memory().expect("store");
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let added = store
            .favorite_add(first, "  Demo key  ", "GET demo")
            .expect("add");
        assert_eq!(added.title, "Demo key");
        assert_eq!(added.command, "GET demo");
        assert_eq!(added.conn_id, first.to_string());
        store
            .favorite_add(first, "Hash", "HSET demo a b")
            .expect("second");
        store
            .favorite_add(second, "Ping", "PING")
            .expect("other conn");

        let list = store.favorite_list(first).expect("list");
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|item| item.conn_id == first.to_string()));

        let changed = store
            .favorite_update(first, &added.id, "  Demo key 2  ", "GET demo:2")
            .expect("update")
            .expect("row");
        assert_eq!(changed.title, "Demo key 2");
        assert_eq!(changed.command, "GET demo:2");
        assert!(
            store
                .favorite_update(second, &added.id, "Ping", "PING")
                .expect("update guard")
                .is_none()
        );
        assert!(
            !store
                .favorite_trash(second, &added.id)
                .expect("trash guard")
        );
        assert!(store.favorite_trash(first, &added.id).expect("trash"));
        assert_eq!(store.favorite_list(first).expect("list").len(), 1);
        let trashed = store.favorite_trash_list(first).expect("trash list");
        assert_eq!(trashed.len(), 1);
        assert!(trashed[0].deleted_at.is_some());
        assert!(
            store
                .favorite_update(first, &added.id, "x", "y")
                .expect("edit guard")
                .is_none()
        );
        assert!(!store.favorite_trash(first, &added.id).expect("trash twice"));
        assert!(
            !store
                .favorite_restore(second, &added.id)
                .expect("restore guard")
        );
        assert!(store.favorite_restore(first, &added.id).expect("restore"));
        assert_eq!(store.favorite_list(first).expect("list").len(), 2);
        assert!(
            store
                .favorite_trash_list(first)
                .expect("trash list")
                .is_empty()
        );

        assert!(store.favorite_trash(first, &added.id).expect("trash again"));
        assert!(
            !store
                .favorite_purge(second, &added.id)
                .expect("purge guard")
        );
        assert!(store.favorite_purge(first, &added.id).expect("purge"));
        assert!(
            store
                .favorite_trash_list(first)
                .expect("trash list")
                .is_empty()
        );

        assert!(
            store
                .favorite_trash(first, &list[0].id)
                .expect("trash the other row")
        );
        assert_eq!(store.favorite_trash_clear(second).expect("clear guard"), 0);
        assert_eq!(store.favorite_trash_clear(first).expect("clear"), 1);
        assert!(store.favorite_list(first).expect("list").is_empty());
    }

    #[test]
    fn shared_favorites_are_independent_and_have_their_own_trash() {
        let store = ProfileStore::open_in_memory().expect("store");
        let conn = Uuid::new_v4();
        let original = store
            .favorite_add(conn, "Demo", "GET demo")
            .expect("connection bookmark");

        // Copying starts a separate row; editing the copy leaves the original.
        let copied = store
            .shared_favorite_add(&original.title, &original.command)
            .expect("copy");
        assert_eq!(copied.conn_id, "");
        let edited = store
            .shared_favorite_update(&copied.id, "Shared demo", "GET shared")
            .expect("edit")
            .expect("row");
        assert_eq!(edited.title, "Shared demo");
        assert_eq!(edited.command, "GET shared");
        assert_eq!(
            store.favorite_list(conn).expect("list")[0].command,
            "GET demo"
        );

        store.shared_favorite_add("Ping", "PING").expect("second");
        assert_eq!(store.shared_favorite_list().expect("list").len(), 2);

        assert!(store.shared_favorite_trash(&copied.id).expect("trash"));
        assert_eq!(store.shared_favorite_list().expect("list").len(), 1);
        assert_eq!(store.shared_favorite_trash_list().expect("trash").len(), 1);
        assert!(
            store
                .shared_favorite_update(&copied.id, "x", "y")
                .expect("edit guard")
                .is_none()
        );
        assert!(store.shared_favorite_restore(&copied.id).expect("restore"));
        assert_eq!(store.shared_favorite_list().expect("list").len(), 2);

        assert!(
            store
                .shared_favorite_trash(&copied.id)
                .expect("trash again")
        );
        assert!(store.shared_favorite_purge(&copied.id).expect("purge"));
        assert!(
            store
                .shared_favorite_trash_list()
                .expect("trash")
                .is_empty()
        );

        let second = store.shared_favorite_list().expect("list")[0].id.clone();
        assert!(store.shared_favorite_trash(&second).expect("trash last"));
        assert_eq!(store.shared_favorite_trash_clear().expect("clear"), 1);
        assert!(store.shared_favorite_list().expect("list").is_empty());
    }

    #[test]
    fn disabling_version_history_stops_recording() {
        let store = ProfileStore::open_in_memory().expect("store");
        let conn = Uuid::new_v4();
        store
            .record_key_version(conn, 0, "a", KeyType::String, 0, b"one", "setString", None)
            .expect("first snapshot");
        assert_eq!(store.key_versions(conn, 0, "a", 10).expect("list").len(), 1);

        let settings = store.key_version_settings().expect("settings");
        assert!(settings.enabled);
        store
            .set_key_version_settings(KeyVersionSettings {
                enabled: false,
                ..settings
            })
            .expect("disable");
        store
            .record_key_version(conn, 0, "a", KeyType::String, 0, b"two", "setString", None)
            .expect("ignored snapshot");
        assert_eq!(store.key_versions(conn, 0, "a", 10).expect("list").len(), 1);

        let settings = store.key_version_settings().expect("settings");
        store
            .set_key_version_settings(KeyVersionSettings {
                enabled: true,
                ..settings
            })
            .expect("enable");
        store
            .record_key_version(
                conn,
                0,
                "a",
                KeyType::String,
                0,
                b"three",
                "setString",
                None,
            )
            .expect("third snapshot");
        assert_eq!(store.key_versions(conn, 0, "a", 10).expect("list").len(), 2);
    }

    #[test]
    fn version_notes_are_saved_read_and_clamped() {
        let store = ProfileStore::open_in_memory().expect("store");
        let conn = Uuid::new_v4();
        store
            .record_key_version(
                conn,
                0,
                "note:1",
                KeyType::String,
                0,
                b"v",
                "setString",
                None,
            )
            .expect("snapshot");
        let list = store.key_versions(conn, 0, "note:1", 10).expect("list");
        let id = list[0].id.clone();
        assert_eq!(list[0].note, "");

        let long = "备注".repeat(MAX_KEY_VERSION_NOTE_CHARS + 10);
        let updated = store
            .set_key_version_note(conn, &id, &format!("  {}  ", long))
            .expect("update")
            .expect("row");
        assert_eq!(updated.note.chars().count(), MAX_KEY_VERSION_NOTE_CHARS);
        assert_eq!(
            store.key_versions(conn, 0, "note:1", 10).expect("list")[0].note,
            updated.note
        );
        assert!(
            store
                .set_key_version_note(Uuid::new_v4(), &id, "x")
                .expect("other connection")
                .is_none()
        );
    }

    #[test]
    fn stores_lists_restores_and_clears_key_versions() {
        let store = ProfileStore::open_in_memory().expect("store");
        let conn = Uuid::new_v4();
        store
            .record_key_version(
                conn,
                2,
                "demo:1",
                KeyType::String,
                1_500,
                b"snapshot",
                "setString",
                Some("before save"),
            )
            .expect("snapshot");

        let list = store.key_versions(conn, 2, "demo:1", 50).expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].key, "demo:1");
        assert_eq!(list[0].key_type, KeyType::String);
        assert_eq!(list[0].ttl_ms, 1_500);
        assert_eq!(list[0].size, 8);
        assert_eq!(list[0].db, 2);

        let saved = store
            .key_version(&list[0].id)
            .expect("fetch")
            .expect("the row");
        assert_eq!(saved.payload, b"snapshot");
        assert!(
            store
                .key_versions(conn, 3, "demo:1", 50)
                .expect("other db")
                .is_empty()
        );

        assert_eq!(
            store
                .clear_key_versions(conn, Some(2), Some("demo:1"))
                .expect("clear"),
            1
        );
        assert!(store.key_version(&list[0].id).expect("after").is_none());
    }

    #[test]
    fn version_retention_prunes_to_the_configured_count() {
        let store = ProfileStore::open_in_memory().expect("store");
        let conn = Uuid::new_v4();
        assert_eq!(
            store.key_version_settings().expect("default settings"),
            KeyVersionSettings::default()
        );

        for index in 0..3_u8 {
            store
                .record_key_version(
                    conn,
                    0,
                    "demo:1",
                    KeyType::String,
                    0,
                    &[index],
                    "setString",
                    None,
                )
                .expect("snapshot");
        }
        assert_eq!(
            store
                .key_versions(conn, 0, "demo:1", 50)
                .expect("three")
                .len(),
            3
        );

        let saved = store
            .set_key_version_settings(KeyVersionSettings {
                enabled: true,
                max_versions: 2,
                unlimited: false,
            })
            .expect("save settings");
        assert_eq!(saved.max_versions, 2);
        let list = store.key_versions(conn, 0, "demo:1", 50).expect("pruned");
        assert_eq!(list.len(), 2);
        assert_eq!(
            store
                .key_version(&list[0].id)
                .expect("fetch")
                .expect("row")
                .payload,
            vec![2]
        );

        store
            .set_key_version_settings(KeyVersionSettings {
                enabled: true,
                max_versions: 2,
                unlimited: true,
            })
            .expect("unlimited");
        for index in 3..5_u8 {
            store
                .record_key_version(
                    conn,
                    0,
                    "demo:1",
                    KeyType::String,
                    0,
                    &[index],
                    "setString",
                    None,
                )
                .expect("unlimited snapshot");
        }
        assert_eq!(
            store
                .key_versions(conn, 0, "demo:1", 50)
                .expect("all")
                .len(),
            4
        );

        let clamped = store
            .set_key_version_settings(KeyVersionSettings {
                enabled: true,
                max_versions: usize::MAX,
                unlimited: false,
            })
            .expect("clamp");
        assert_eq!(clamped.max_versions, 100);
        assert_eq!(
            store
                .key_versions(conn, 0, "demo:1", 50)
                .expect("capped")
                .len(),
            4
        );
        store
            .set_key_version_settings(KeyVersionSettings {
                enabled: true,
                max_versions: 1,
                unlimited: false,
            })
            .expect("one version");
        assert_eq!(
            store
                .key_versions(conn, 0, "demo:1", 50)
                .expect("single")
                .len(),
            1
        );
    }

    #[test]
    fn opening_an_existing_database_twice_is_safe() {
        let path = std::env::temp_dir().join(format!("rediscat-{}.db", Uuid::new_v4()));
        let first = ProfileStore::open(&path).expect("first open");
        drop(first);
        let second = ProfileStore::open(&path).expect("second open");
        assert_eq!(
            second.key_version_settings().expect("settings"),
            KeyVersionSettings::default()
        );
        drop(second);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    #[test]
    fn pruning_keeps_the_original_version_numbers() {
        let store = ProfileStore::open_in_memory().expect("store");
        let conn = Uuid::new_v4();
        for _ in 0..11 {
            store
                .record_key_version(
                    conn,
                    0,
                    "demo:1",
                    KeyType::String,
                    0,
                    b"snapshot",
                    "setString",
                    None,
                )
                .expect("snapshot");
        }

        let list = store.key_versions(conn, 0, "demo:1", 50).expect("list");
        assert_eq!(list.len(), 10);
        let numbers: Vec<u64> = list.iter().map(|row| row.version_no).collect();
        assert_eq!(numbers, (2..=11).rev().collect::<Vec<u64>>());
        assert!(!numbers.contains(&1));
    }

    #[test]
    fn a_job_the_last_session_left_working_is_closed_out() {
        let store = ProfileStore::open_in_memory().expect("store");
        let job = sample_job(JobKind::Copy, 1_000);
        store.start_job(&job).expect("begin");
        assert_eq!(store.settle_orphan_jobs().expect("close"), 1);

        let read = store.job(job.id).expect("get").expect("the row");
        assert_eq!(read.status, JobStatus::Interrupted);
        assert!(read.finished_at.is_some());
        assert!(read.error.is_some(), "the row says why it ended");
        assert_eq!(store.settle_orphan_jobs().expect("nothing left"), 0);
    }
}
