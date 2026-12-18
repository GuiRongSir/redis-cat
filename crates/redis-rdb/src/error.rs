//! Why a file could not be read, said in terms the panel can show.

use std::path::Path;

#[derive(Debug, thiserror::Error)]
pub enum RdbError {
    #[error("could not read {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("{path} does not look like an RDB file: it does not start with REDIS")]
    NotRdb { path: String },
    #[error("{path} was written by a newer Redis: RDB version {version} is not understood")]
    Version { path: String, version: u32 },
    #[error(
        "{path} holds {bytes} bytes; this reader holds dumps of at most {limit} bytes in memory"
    )]
    TooLarge {
        path: String,
        bytes: u64,
        limit: u64,
    },
    #[error("the file ends unexpectedly at byte {offset}")]
    Eof { offset: u64 },
    #[error("{what} at byte {offset} is not a valid part of an RDB file")]
    Malformed { offset: u64, what: &'static str },
    #[error("{what} at byte {offset} is not read by this client")]
    Unsupported { offset: u64, what: String },
    #[error("byte {offset} is not the start of a key this analysis indexed")]
    UnknownKey { offset: u64 },
}

impl RdbError {
    pub(crate) fn io(path: &Path, source: std::io::Error) -> Self {
        Self::Io {
            path: path.display().to_string(),
            source,
        }
    }

    pub(crate) fn malformed(offset: u64, what: &'static str) -> Self {
        Self::Malformed { offset, what }
    }

    pub(crate) fn unsupported(offset: u64, what: impl Into<String>) -> Self {
        Self::Unsupported {
            offset,
            what: what.into(),
        }
    }

    /// The offset the failure is about, when it is about one.
    pub fn offset(&self) -> Option<u64> {
        match self {
            Self::Eof { offset }
            | Self::Malformed { offset, .. }
            | Self::Unsupported { offset, .. }
            | Self::UnknownKey { offset } => Some(*offset),
            Self::Io { .. }
            | Self::NotRdb { .. }
            | Self::Version { .. }
            | Self::TooLarge { .. } => None,
        }
    }
}
