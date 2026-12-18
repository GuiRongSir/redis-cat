//! A short ring of `INFO` readings per connection, for the live charts.
//!
//! The readings arrive when the interface asks for one, so a chart is only ever
//! being fed while someone is looking at it. What stays here is the last two
//! minutes of them and nothing else: no averages, no derived rates, because the
//! ratios a person can hover over have to be recomputable from the raw points
//! when the window they cover changes.

use std::collections::{HashMap, VecDeque};

use parking_lot::RwLock;
use rediscat_sdk::MetricSample;
use uuid::Uuid;

/// How many readings one connection keeps. The interface asks for one a second,
/// so this is about two minutes of history — long enough to see a backlog build
/// up, short enough to fit on a chart without a scrollbar.
pub const SAMPLE_WINDOW: usize = 120;

#[derive(Default)]
pub struct MetricsCollector {
    windows: RwLock<HashMap<Uuid, VecDeque<MetricSample>>>,
}

impl MetricsCollector {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds one reading and hands back the window it landed in, oldest first, so
    /// the caller draws from what it just stored rather than looking it up again
    /// and letting a second reading slip in between.
    pub fn push(&self, id: Uuid, sample: MetricSample) -> Vec<MetricSample> {
        let mut windows = self.windows.write();
        let window = windows.entry(id).or_default();
        window.push_back(sample);
        while window.len() > SAMPLE_WINDOW {
            window.pop_front();
        }
        window.iter().cloned().collect()
    }

    /// Drops a connection's history. Readings taken from a server this app is no
    /// longer talking to are not a chart of it — they are a claim about the
    /// present that nothing can correct any more.
    pub fn forget(&self, id: Uuid) {
        self.windows.write().remove(&id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(at_ms: i64, ops_per_sec: u32) -> MetricSample {
        MetricSample {
            at_ms,
            ops_per_sec,
            used_memory_bytes: 1024,
            connected_clients: 1,
            keyspace_hits: 0,
            keyspace_misses: 0,
            net_input_bytes: 0,
            net_output_bytes: 0,
        }
    }

    #[test]
    fn the_first_reading_is_the_whole_window() {
        let collector = MetricsCollector::new();
        let id = Uuid::new_v4();
        assert_eq!(collector.push(id, sample(1, 10)), vec![sample(1, 10)]);
    }

    #[test]
    fn readings_arrive_in_the_order_they_were_taken() {
        let collector = MetricsCollector::new();
        let id = Uuid::new_v4();
        collector.push(id, sample(1, 10));
        collector.push(id, sample(2, 20));
        let window = collector.push(id, sample(3, 30));
        assert_eq!(
            window.iter().map(|s| s.at_ms).collect::<Vec<_>>(),
            vec![1, 2, 3],
            "a chart reads left to right in the order the server was asked",
        );
    }

    #[test]
    fn the_window_holds_the_newest_readings_and_loses_the_oldest() {
        let collector = MetricsCollector::new();
        let id = Uuid::new_v4();
        let mut window = Vec::new();
        for taken in 0..(SAMPLE_WINDOW as i64 + 25) {
            window = collector.push(id, sample(taken, taken as u32));
        }
        assert_eq!(window.len(), SAMPLE_WINDOW);
        assert_eq!(
            window.first().expect("not empty").at_ms,
            25,
            "the {SAMPLE_WINDOW} readings kept are the newest ones",
        );
        assert_eq!(window.last().expect("not empty").at_ms, 24 + 120);
    }

    #[test]
    fn one_connection_never_writes_into_another_window() {
        let collector = MetricsCollector::new();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        collector.push(first, sample(1, 10));
        assert_eq!(collector.push(second, sample(2, 20)).len(), 1);
        collector.forget(first);
        assert_eq!(
            collector.push(first, sample(3, 30)).len(),
            1,
            "a forgotten window starts empty, it does not resume",
        );
        assert_eq!(collector.push(second, sample(4, 40)).len(), 2);
    }
}
