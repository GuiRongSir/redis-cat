//! Turning an `INFO` reading into one point on the live charts.
//!
//! Nothing here talks to Redis: it takes an already parsed snapshot so the
//! arithmetic can be tested against recorded `INFO` output, and so a server that
//! answers a partial INFO still produces a sample rather than an error.

use rediscat_sdk::MetricSample;

use crate::info::InfoSnapshot;

/// `INFO` prints its section headers capitalised. The accessors on
/// [`InfoSnapshot`] also accept a lower-case spelling, on the off chance a
/// proxy rewrites them, and a metric read here does too. A field that is
/// missing, or is not the plain integer expected — a managed instance printing
/// `used_memory:N/A` — counts as zero rather than failing the whole sample: a
/// chart with a flat stretch is honest, a chart that refuses to draw is not.
fn stat(info: &InfoSnapshot, capitalized: &str, lower: &str, key: &str) -> u64 {
    info.get(capitalized, key)
        .or_else(|| info.get(lower, key))
        .unwrap_or_default()
        .parse()
        .unwrap_or_default()
}

pub fn metric_sample(info: &InfoSnapshot, at_ms: i64) -> MetricSample {
    MetricSample {
        at_ms,
        ops_per_sec: stat(info, "Stats", "stat", "instantaneous_ops_per_sec") as u32,
        used_memory_bytes: stat(info, "Memory", "memory", "used_memory"),
        connected_clients: stat(info, "Clients", "clients", "connected_clients"),
        keyspace_hits: stat(info, "Stats", "stat", "keyspace_hits"),
        keyspace_misses: stat(info, "Stats", "stat", "keyspace_misses"),
        net_input_bytes: stat(info, "Stats", "stat", "total_net_input_bytes"),
        net_output_bytes: stat(info, "Stats", "stat", "total_net_output_bytes"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
# Server
redis_version:7.2.4

# Clients
connected_clients:7
maxclients:10000

# Memory
used_memory:1048576
used_memory_human:1.00M
used_memory_peak:2097152

# Stats
instantaneous_ops_per_sec:4821
total_commands_processed:99100
keyspace_hits:800
keyspace_misses:200
persistent_connections:3
total_net_input_bytes:4096
total_net_output_bytes:8192
rejected_connections:N/A
";

    fn parsed(raw: &str) -> InfoSnapshot {
        InfoSnapshot::parse(raw)
    }

    #[test]
    fn reads_every_field_the_charts_need() {
        let sample = metric_sample(&parsed(SAMPLE), 1_700_000_000_000);
        assert_eq!(
            sample,
            MetricSample {
                at_ms: 1_700_000_000_000,
                ops_per_sec: 4821,
                used_memory_bytes: 1_048_576,
                connected_clients: 7,
                keyspace_hits: 800,
                keyspace_misses: 200,
                net_input_bytes: 4_096,
                net_output_bytes: 8_192,
            }
        );
    }

    #[test]
    fn an_unreadable_number_reads_as_zero_instead_of_failing_the_sample() {
        // A managed instance is entitled to answer `used_memory:N/A`, and a
        // section may be missing outright when INFO was asked for one part only.
        let info = parsed("# Memory\nused_memory:N/A\n\n# Stats\nkeyspace_hits:5\n");
        let sample = metric_sample(&info, 0);
        assert_eq!(sample.used_memory_bytes, 0);
        assert_eq!(sample.keyspace_hits, 5);
        assert_eq!(sample.connected_clients, 0);
        assert_eq!(sample.ops_per_sec, 0);
    }

    #[test]
    fn a_stat_that_is_not_an_integer_reads_as_zero() {
        // Redis prints integers, but a proxy emulating INFO has been seen to
        // print `instantaneous_ops_per_sec:12.5`, which is not a number of
        // anything the chart can plot.
        let info = parsed("# Stats\ninstantaneous_ops_per_sec:12.5\n");
        assert_eq!(metric_sample(&info, 0).ops_per_sec, 0);
    }

    #[test]
    fn section_names_are_matched_case_insensitively() {
        let info = parsed("# memory\nused_memory:42\n# clients\nconnected_clients:3\n");
        let sample = metric_sample(&info, 0);
        assert_eq!(sample.used_memory_bytes, 42);
        assert_eq!(sample.connected_clients, 3);
    }

    #[test]
    fn carriage_returns_from_the_redis_protocol_are_not_a_problem() {
        let info = parsed(
            "# Stats\r\ninstantaneous_ops_per_sec:9\r\n\r\n# Clients\r\nconnected_clients:2\r\n",
        );
        let sample = metric_sample(&info, 0);
        assert_eq!(sample.ops_per_sec, 9);
        assert_eq!(sample.connected_clients, 2);
    }
}
