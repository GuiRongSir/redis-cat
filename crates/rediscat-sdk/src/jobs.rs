//! One record per piece of work the window started, whatever it did.
//!
//! Every bulk action, export, import, restore and migration writes one of
//! these: it is what the task centre lists, what a report is made from, and
//! what survives a restart. A record is written when the work begins, kept
//! current while it runs, and closed out once it can do no more — so a window
//! that closes mid-flight still leaves a row saying what was under way.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::migrate::MigrationFailure;

/// What a job does, which is what a list row names it by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobKind {
    Delete,
    Ttl,
    Copy,
    Move,
    Rename,
    Export,
    Import,
    Restore,
    Migrate,
}

impl JobKind {
    /// A stable word for this kind, for filters and reports.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Delete => "delete",
            Self::Ttl => "ttl",
            Self::Copy => "copy",
            Self::Move => "move",
            Self::Rename => "rename",
            Self::Export => "export",
            Self::Import => "import",
            Self::Restore => "restore",
            Self::Migrate => "migrate",
        }
    }
}

/// How far a job has got, which is the badge its row wears.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    /// Accepted, waiting for a place to run.
    Queued,
    /// Working now.
    Running,
    /// Stopped on purpose, holding what it needs to carry on.
    Paused,
    /// Every key it set out to reach was reached.
    Succeeded,
    /// It finished, but some keys could not be finished.
    Partial,
    /// It ended on an error of its own.
    Failed,
    /// Somebody stopped it and it will not be taken up again.
    Cancelled,
    /// The app closed while it was working, or before it could start.
    Interrupted,
}

impl JobStatus {
    /// Whether the job can do no more, which is when it is written down for
    /// good rather than kept current.
    pub fn settled(self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Partial | Self::Failed | Self::Cancelled | Self::Interrupted
        )
    }
}

/// One job as a list or a detail page reads it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecord {
    /// Progress and settlement name this id.
    pub id: Uuid,
    pub kind: JobKind,
    /// A name the caller gave it — a saved migration's task name. Empty when
    /// the job is described well enough by its kind and its count.
    pub title: String,
    pub conn: Uuid,
    pub db: u8,
    /// Where the keys went, for the kinds that move them.
    pub target_conn: Option<Uuid>,
    pub target_db: Option<u8>,
    pub status: JobStatus,
    pub total: u64,
    pub done: u64,
    /// Keys the server actually changed, which a delete of a missing key is not.
    pub affected: u64,
    /// Keys the job could not finish. A count rather than a list: the list below
    /// is capped, so it cannot be counted on to hold every failure.
    pub failed: u64,
    /// Payload bytes carried through this process. A server-side copy carries
    /// none, so zero here means "not on the wire" rather than "nothing moved".
    pub bytes: u64,
    pub started_at: i64,
    pub updated_at: i64,
    /// `None` while the job can still do more.
    pub finished_at: Option<i64>,
    pub error: Option<String>,
    /// What the job was aimed at in the caller's own terms — a file it read or
    /// wrote, the glob it swept. `None` when the count says everything.
    pub detail: Option<String>,
    /// Names the destination was left holding.
    pub conflicts: Vec<String>,
    /// Keys the job could not finish, with the server's own reason.
    pub failures: Vec<MigrationFailure>,
    pub failures_truncated: bool,
    /// Whether a stopped job can be taken up where it left off.
    pub resumable: bool,
}

impl JobRecord {
    /// A job about to begin.
    pub fn starting(id: Uuid, kind: JobKind, conn: Uuid, db: u8, total: u64, at: i64) -> Self {
        Self {
            id,
            kind,
            title: String::new(),
            conn,
            db,
            target_conn: None,
            target_db: None,
            status: JobStatus::Running,
            total,
            done: 0,
            affected: 0,
            failed: 0,
            bytes: 0,
            started_at: at,
            updated_at: at,
            finished_at: None,
            error: None,
            detail: None,
            conflicts: Vec::new(),
            failures: Vec::new(),
            failures_truncated: false,
            resumable: false,
        }
    }

    /// The name a row shows: the caller's own when it has one.
    pub fn with_title(mut self, title: impl Into<String>) -> Self {
        self.title = title.into();
        self
    }

    /// Where the keys land, when they land somewhere other than where they are.
    pub fn towards(mut self, conn: Uuid, db: u8) -> Self {
        self.target_conn = Some(conn);
        self.target_db = Some(db);
        self
    }

    /// What the job is aimed at, in the caller's own terms.
    pub fn about(mut self, detail: impl Into<String>) -> Self {
        let detail = detail.into();
        self.detail = (!detail.is_empty()).then_some(detail);
        self
    }
}

/// What a list asks for. An empty list is no filter on that dimension; `limit`
/// of zero is the reader's default rather than an empty page.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JobsQuery {
    pub kinds: Vec<JobKind>,
    pub statuses: Vec<JobStatus>,
    pub conns: Vec<Uuid>,
    pub limit: u32,
    pub offset: u32,
}

/// How many jobs the rail badge and the empty states need to know about.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobCounts {
    pub running: u64,
    pub queued: u64,
    /// Jobs that ended badly, including the ones a restart interrupted.
    pub failed: u64,
}

/// A run the window drives itself, listed from its first key.
///
/// A folder delete or a batch rename is chunked over single-key writes rather
/// than kept in a registry here, so nothing polls it on this side. Opening it
/// puts a row in the list before the first key goes out — a run that only
/// appeared once it was over would be work nobody could watch — and the id it
/// answers is what its progress and its account are written under.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStart {
    pub kind: JobKind,
    /// The caller's own name for the run, as the list will show it.
    pub title: String,
    pub conn: Uuid,
    pub db: u8,
    pub total: u64,
    pub started_at: i64,
    /// What it is about to sweep, in the caller's terms.
    pub detail: Option<String>,
}

impl JobStart {
    /// The row a run begins as: named, aimed, and not yet anywhere.
    pub fn record(self, id: Uuid) -> JobRecord {
        let mut row = JobRecord::starting(
            id,
            self.kind,
            self.conn,
            self.db,
            self.total,
            self.started_at,
        );
        row.title = self.title;
        row.detail = self.detail;
        row
    }
}

/// A run the window drove itself, handed in once it can do no more.
///
/// A run opened through [`JobStart`] names that row in `id`, and the account is
/// written over it; a run noted only at its end leaves a fresh row behind. It is
/// written in its last state, because a settled record is all the list shows.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobNote {
    /// The row this run opened, when it was listed as it began.
    pub id: Option<Uuid>,
    pub kind: JobKind,
    /// The caller's own name for the run, as the list will show it.
    pub title: String,
    pub conn: Uuid,
    pub db: u8,
    pub total: u64,
    pub done: u64,
    pub affected: u64,
    pub status: JobStatus,
    pub started_at: i64,
    pub finished_at: i64,
    pub error: Option<String>,
    /// What it swept, in the caller's terms.
    pub detail: Option<String>,
}

impl JobNote {
    /// The settled row this account leaves behind.
    pub fn record(self, id: Uuid) -> JobRecord {
        let at = self.started_at;
        let mut row = JobRecord::starting(id, self.kind, self.conn, self.db, self.total, at);
        row.title = self.title;
        row.detail = self.detail;
        row.status = self.status;
        row.done = self.done;
        row.affected = self.affected;
        row.updated_at = self.finished_at;
        row.finished_at = Some(self.finished_at);
        row.error = self.error;
        row
    }
}
