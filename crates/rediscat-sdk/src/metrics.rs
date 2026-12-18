use serde::{Deserialize, Serialize};

/// One `INFO` reading, taken at a moment, for the live charts.
///
/// The four headline figures are gauges — they are what the server says they
/// are right now. The counters are exactly what `INFO` reports, cumulative
/// since the server started, because a rate drawn from two samples of a
/// counter survives a dropped poll while a rate measured on the server does
/// not, and because a counter lets the interface recompute the hit ratio over
/// any stretch it is showing rather than only over the last second.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricSample {
    /// When the reading was taken, in milliseconds since the epoch, on this
    /// machine's clock — `INFO` itself carries no timestamp. Rates derived from
    /// it use the gap between two samples rather than assuming a fixed one, so
    /// a poll that was late does not bend the curve it lands on.
    pub at_ms: i64,
    /// `instantaneous_ops_per_sec`, the server's own one-second command rate.
    pub ops_per_sec: u32,
    pub used_memory_bytes: u64,
    pub connected_clients: u64,
    /// Commands answered from the keyspace since the server started.
    pub keyspace_hits: u64,
    /// Commands that found no key since the server started.
    pub keyspace_misses: u64,
    /// Bytes the server has read from its clients.
    pub net_input_bytes: u64,
    /// Bytes the server has written to its clients.
    pub net_output_bytes: u64,
}
