//! Offline RDB parsing.
//!
//! A dump is read into memory once and walked by hand: the format is stable,
//! documented by Redis' own `rdb.c`, and reading it here keeps the client free
//! of a dependency that lags behind new encodings. Values are decoded into the
//! same `ValuePage` shapes the live inspector draws, so an offline hash and a
//! live one are rendered by the same idea even though no server is involved.
//!
//! Nothing here writes to the file, and nothing connects to Redis.

mod analyze;
mod error;
mod export;
mod intset;
mod listpack;
mod reader;
mod restore;
mod snapshot;
mod stream;
mod value;
mod ziplist;
mod zipmap;

pub use analyze::{
    DumpEntry, DumpWalk, MAX_KEYS, RdbIndex, RdbProgress, ValueEntry, value_from_dump,
};
pub use error::RdbError;
pub use export::ExportFormat;
pub use snapshot::{rdb_from_dump, rdb_from_dump_in_db};
pub use value::{encoding_of, key_type_of, rebuildable};
