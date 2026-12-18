use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use parking_lot::RwLock;
use redis_index::{KeyspaceIndex, TextMatcher, TreeNode, children, children_matched};
use rediscat_sdk::{IndexProgress, KeyPage, KeyQuery, KeySummary, KeyspaceStatus, TreeFilter};
use uuid::Uuid;

/// Snapshots are sealed and published every N batches while scanning.
const SEAL_EVERY_BATCHES: u64 = 10;

/// One node's share of a keyspace scan.
///
/// A cluster keyspace is not one iteration: `SCAN` carries no key, so the server
/// answers it from whichever node receives it and walks only that node's slots.
/// Every master therefore gets its own cursor, and the index is whole only once
/// all of them have come back around.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeCursor {
    /// `host:port` of the master being walked. Empty for a standalone
    /// connection, which has exactly one unnamed place to scan.
    pub node: String,
    pub cursor: u64,
    /// Whether this node's cursor has returned to zero.
    pub done: bool,
}

#[derive(Debug)]
struct ScanEntry {
    db: u8,
    generation: u64,
    status: KeyspaceStatus,
    index: KeyspaceIndex,
    scanned: u64,
    total: Option<u64>,
    started: Instant,
    elapsed: Duration,
    batches_since_seal: u64,
    /// One cursor per node this scan walks.
    cursors: Vec<NodeCursor>,
    /// Nodes that have not come back around. A node whose scan never answered —
    /// a master that is down, a handshake that failed — keeps this above zero so
    /// a partial index is never reported as the whole keyspace.
    open_nodes: usize,
    complete: bool,
    /// Set when a "load remaining" run hit its hard cap and stopped early.
    truncated: bool,
    cancel: Arc<AtomicBool>,
}

impl ScanEntry {
    fn progress(&self) -> IndexProgress {
        // Once the SCAN cursor came back around without hitting a cap, the index
        // *is* the key set, so report its live size rather than the numbers
        // collected while scanning: `DEL`/`RENAME`/imports keep that index in
        // sync, while `scanned`/`total` are frozen at whatever the server said
        // mid-scan. Publishing the stale seed is what made the bulk "select all"
        // unable to settle into its checked state after a batch delete — the UI
        // compares the (live) selection against `total`.
        let authoritative = self.complete && !self.truncated;
        let indexed = self.index.len() as u64;
        IndexProgress {
            scanned: if authoritative { indexed } else { self.scanned },
            total: if authoritative {
                Some(indexed)
            } else {
                self.total
            },
            elapsed_ms: self.elapsed.as_millis() as u64,
            status: self.status,
            complete: self.complete,
            truncated: self.truncated,
        }
    }
}

/// Per-connection, per-database keyspace index built by background SCAN
/// tasks.
///
/// Each `(connection, database)` owns its own index and scan generation, so
/// several databases can be expanded and browsed at once without one scan
/// clobbering another. A scan task owns one generation of state; stale tasks
/// (cancelled or replaced by a rescan of the same database) are ignored via
/// the generation counter, so no lock is ever held across Redis I/O.
#[derive(Default)]
pub struct KeyspaceRegistry {
    entries: RwLock<HashMap<(Uuid, u8), ScanEntry>>,
    generation: AtomicU64,
}

impl KeyspaceRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts a fresh scan for one `(id, db)`, cancelling any previous scan of
    /// the *same* database. Other databases of this connection are untouched.
    /// `nodes` are the masters whose keyspaces make up this one; an empty list
    /// means the single database of a standalone connection.
    /// Returns the cancel token and the generation for the running task.
    pub fn begin(&self, id: Uuid, db: u8, nodes: &[String]) -> (u64, Arc<AtomicBool>) {
        let generation = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
        let cancel = Arc::new(AtomicBool::new(false));
        let cursors: Vec<NodeCursor> = if nodes.is_empty() {
            vec![NodeCursor {
                node: String::new(),
                cursor: 0,
                done: false,
            }]
        } else {
            nodes
                .iter()
                .map(|node| NodeCursor {
                    node: node.clone(),
                    cursor: 0,
                    done: false,
                })
                .collect()
        };
        let open_nodes = cursors.len();
        let mut entries = self.entries.write();
        if let Some(previous) = entries.get(&(id, db)) {
            previous.cancel.store(true, Ordering::Relaxed);
        }
        entries.insert(
            (id, db),
            ScanEntry {
                db,
                generation,
                status: KeyspaceStatus::Scanning,
                index: KeyspaceIndex::new(),
                scanned: 0,
                total: None,
                started: Instant::now(),
                elapsed: Duration::ZERO,
                batches_since_seal: 0,
                cursors,
                open_nodes,
                complete: false,
                truncated: false,
                cancel: Arc::clone(&cancel),
            },
        );
        (generation, cancel)
    }

    /// Records one SCAN batch. Returns a progress snapshot when the caller
    /// should publish an event, or `None` when the task is stale.
    pub fn push_batch(
        &self,
        id: Uuid,
        db: u8,
        generation: u64,
        keys: Vec<String>,
    ) -> Option<IndexProgress> {
        let mut entries = self.entries.write();
        let entry = entries
            .get_mut(&(id, db))
            .filter(|entry| entry.generation == generation)?;
        entry.batches_since_seal += 1;
        entry.scanned += keys.len() as u64;
        entry.index.extend(keys);
        entry.elapsed = entry.started.elapsed();
        if entry.batches_since_seal >= SEAL_EVERY_BATCHES {
            entry.batches_since_seal = 0;
            entry.index.seal();
        }
        Some(entry.progress())
    }

    /// Seeds the expected key count (best effort, from `DBSIZE`).
    pub fn set_total(&self, id: Uuid, db: u8, generation: u64, total: Option<u64>) {
        let mut entries = self.entries.write();
        if let Some(entry) = entries
            .get_mut(&(id, db))
            .filter(|entry| entry.generation == generation)
        {
            entry.total = total;
        }
    }

    /// Remembers one node's SCAN cursor after a batch so a segmented scan can
    /// resume exactly where that node stopped. A cursor back at zero retires its
    /// node, and the scan is complete only when every node has retired.
    pub fn save_cursor(&self, id: Uuid, db: u8, generation: u64, node: &str, cursor: u64) {
        let mut entries = self.entries.write();
        if let Some(entry) = entries
            .get_mut(&(id, db))
            .filter(|entry| entry.generation == generation)
        {
            let done = cursor == 0;
            match entry
                .cursors
                .iter_mut()
                .find(|saved| saved.node == node && !saved.done)
            {
                Some(saved) => {
                    saved.cursor = cursor;
                    if done {
                        saved.done = true;
                        entry.open_nodes = entry.open_nodes.saturating_sub(1);
                    }
                }
                // A node nobody announced is still recorded, so a continuation
                // can pick its cursor up; it was never counted as outstanding.
                None => entry.cursors.push(NodeCursor {
                    node: node.to_string(),
                    cursor,
                    done,
                }),
            }
            entry.complete = entry.open_nodes == 0;
        }
    }

    /// Where each node's cursor stands, whether the scan finished, and the live
    /// generation a continuation must target (so a newer rescan's batches are
    /// not merged into a stale index).
    pub fn cursors(&self, id: Uuid, db: u8) -> Option<(Vec<NodeCursor>, bool, u64)> {
        self.entries
            .read()
            .get(&(id, db))
            .map(|entry| (entry.cursors.clone(), entry.complete, entry.generation))
    }

    /// Ends one segmented batch: seals the index and settles the status to
    /// `Ready` (whole keyspace indexed) or `Paused` (more remain). `truncated`
    /// is set when a capped "load remaining" run stopped before the cursor.
    pub fn finish_segment(
        &self,
        id: Uuid,
        db: u8,
        generation: u64,
        truncated: bool,
    ) -> Option<IndexProgress> {
        let mut entries = self.entries.write();
        let entry = entries
            .get_mut(&(id, db))
            .filter(|entry| entry.generation == generation)?;
        entry.index.seal();
        entry.truncated = truncated;
        entry.status = if entry.complete {
            KeyspaceStatus::Ready
        } else {
            KeyspaceStatus::Paused
        };
        Some(entry.progress())
    }

    /// Completes a scan with `Ready`, `Cancelled` or `Error`.
    pub fn finish(
        &self,
        id: Uuid,
        db: u8,
        generation: u64,
        status: KeyspaceStatus,
    ) -> Option<IndexProgress> {
        let mut entries = self.entries.write();
        let entry = entries
            .get_mut(&(id, db))
            .filter(|entry| entry.generation == generation)?;
        entry.index.seal();
        entry.status = status;
        Some(entry.progress())
    }

    /// Direct children of `prefix` with the level's filter applied, paged to
    /// `offset..offset + limit`.
    ///
    /// A filtered level is a *view of the whole index*, not of the pages the
    /// client has happened to fetch: a folder's count is how many matching keys
    /// sit below it, so it only holds when every key is considered. Returns the
    /// nodes, whether more siblings remain, and how many keys the filter keeps
    /// across the entire index — the figure the header shows.
    #[allow(clippy::too_many_arguments)]
    pub fn children_filtered(
        &self,
        id: Uuid,
        db: u8,
        prefix: &str,
        delimiter: &str,
        offset: usize,
        limit: usize,
        filter: &TreeFilter,
    ) -> Option<(Vec<TreeNode>, bool, u64)> {
        let mut entries = self.entries.write();
        let entry = entries.get_mut(&(id, db))?;
        entry.index.seal();
        match tree_matcher(filter) {
            None => {
                let (nodes, has_more) =
                    children(entry.index.keys(), prefix, delimiter, offset, limit);
                Some((nodes, has_more, entry.index.len() as u64))
            }
            Some(matcher) => {
                let total = entry.index.count_matched(&matcher) as u64;
                let (nodes, has_more) = children_matched(
                    entry.index.keys(),
                    prefix,
                    delimiter,
                    offset,
                    limit,
                    &matcher,
                );
                Some((nodes, has_more, total))
            }
        }
    }

    /// Keys under `prefix` (the whole subtree), capped at `cap`, for
    /// folder-level batch selection. Seals first so it stays correct mid-scan,
    /// like the tree levels. The `bool` reports whether the subtree was truncated.
    ///
    /// A filter narrows the subtree the way it narrows the tree: only the keys
    /// the term keeps are returned, so acting on a folder never reaches keys the
    /// reader cannot see.
    pub fn keys_under(
        &self,
        id: Uuid,
        db: u8,
        prefix: &str,
        cap: usize,
        filter: &TreeFilter,
    ) -> Option<(Vec<String>, bool)> {
        let mut entries = self.entries.write();
        let entry = entries.get_mut(&(id, db))?;
        entry.index.seal();
        match tree_matcher(filter) {
            None => {
                let (keys, truncated) = entry.index.prefix_keys(prefix, cap);
                Some((keys.into_iter().map(str::to_string).collect(), truncated))
            }
            // A filtered subtree is a subset of the index, not a contiguous
            // slice of it, so every key has to be tested instead of ranged.
            Some(matcher) => {
                let mut keys = Vec::new();
                let mut truncated = false;
                for key in entry.index.keys() {
                    if !key.starts_with(prefix) || !matcher.matches(key) {
                        continue;
                    }
                    if keys.len() == cap {
                        truncated = true;
                        break;
                    }
                    keys.push(key.clone());
                }
                Some((keys, truncated))
            }
        }
    }

    /// Keeps the live index in sync after a write that can create a key. No-op
    /// when the connection has no index yet (the next scan picks it up anyway).
    /// Returns whether the write added a name the index did not list: only that
    /// changes what another window's tree has to show, while a save over an
    /// already-listed key leaves every list alone.
    pub fn add_key(&self, id: Uuid, db: u8, key: &str) -> bool {
        let mut entries = self.entries.write();
        let Some(entry) = entries.get_mut(&(id, db)) else {
            return false;
        };
        if entry.index.contains(key) {
            return false;
        }
        entry.index.insert(key);
        true
    }

    /// Keeps the live index in sync after DEL/RENAME moved a key out.
    pub fn remove_key(&self, id: Uuid, db: u8, key: &str) {
        let mut entries = self.entries.write();
        if let Some(entry) = entries.get_mut(&(id, db)) {
            entry.index.remove(key);
        }
    }

    /// The same drop for a whole slice of a bulk delete, in one pass: a removal
    /// per name shifts the rest of the table each time, which a million-key
    /// delete cannot afford.
    pub fn remove_keys(&self, id: Uuid, db: u8, keys: &[String]) {
        let mut entries = self.entries.write();
        let Some(entry) = entries.get_mut(&(id, db)) else {
            return;
        };
        entry.index.remove_all(keys);
    }

    /// The additive twin of [`Self::remove_keys`], for a bulk rename that
    /// brings in as many names as it drops.
    ///
    /// The names land in the unsealed tail — an import replays every name in
    /// its file, including the ones the database already held, which it
    /// overwrites rather than adds. Sealing here would sort the whole index
    /// once per chunk; the read paths (`page`, `progress`, the tree levels)
    /// seal instead, so a name listed twice is counted once.
    pub fn add_keys(&self, id: Uuid, db: u8, keys: &[String]) {
        let mut entries = self.entries.write();
        let Some(entry) = entries.get_mut(&(id, db)) else {
            return;
        };
        for key in keys {
            entry.index.insert(key);
        }
    }

    /// Drops one database's index and cancels its scan. Used after `FLUSHDB`
    /// so the browser never serves key names that no longer exist.
    pub fn reset_db(&self, id: Uuid, db: u8) {
        let mut entries = self.entries.write();
        if let Some(entry) = entries.remove(&(id, db)) {
            entry.cancel.store(true, Ordering::Relaxed);
        }
    }

    pub fn progress(&self, id: Uuid, db: u8) -> Option<IndexProgress> {
        let mut entries = self.entries.write();
        let entry = entries.get_mut(&(id, db))?;
        // A write that brought names in (an import) leaves them in the unsealed
        // tail; `len()` is only the server's key count once they are merged.
        entry.index.seal();
        Some(entry.progress())
    }

    /// Serves one filtered page from the current index snapshot. A `key_type`
    /// filter is *not* answered here (names-only index); the `keyspace_list`
    /// command re-pages [`KeyspaceRegistry::matching_keys`] through a TYPE scan.
    pub fn page(&self, id: Uuid, db: u8, query: &KeyQuery) -> Option<KeyPage> {
        let mut entries = self.entries.write();
        let entry = entries.get_mut(&(id, db))?;
        // Names an import overwrote sit in the tail beside the ones they
        // replaced; sealing keeps the page and its total from counting them
        // twice. An already sealed index pays only a length compare.
        entry.index.seal();
        let keys = entry.index.query(query);
        let total = entry.index.count_matching(query) as u64;
        Some(KeyPage {
            items: keys
                .into_iter()
                .map(|key| KeySummary {
                    key: key.to_string(),
                    key_type: None,
                    ttl_ms: None,
                    memory_bytes: None,
                })
                .collect(),
            total: Some(total),
            db: entry.db,
            progress: entry.progress(),
        })
    }

    /// Text-matched keys (up to `cap`), so the `keyspace_list` command can
    /// apply the type filter before slicing the window. Seals first, so it
    /// stays correct mid-scan, like [`children`]. The `bool` reports truncation.
    pub fn matching_keys(
        &self,
        id: Uuid,
        db: u8,
        query: &KeyQuery,
        cap: usize,
    ) -> (Vec<String>, bool) {
        let mut entries = self.entries.write();
        match entries.get_mut(&(id, db)) {
            Some(entry) => {
                entry.index.seal();
                let (keys, truncated) = entry.index.matching_keys(query, cap);
                (keys.into_iter().map(str::to_string).collect(), truncated)
            }
            None => (Vec::new(), false),
        }
    }

    /// Drops every database index for a session and cancels running scans.
    pub fn clear(&self, id: Uuid) {
        let mut entries = self.entries.write();
        entries.retain(|(conn, _), entry| {
            if *conn == id {
                entry.cancel.store(true, Ordering::Relaxed);
                false
            } else {
                true
            }
        });
    }

    /// Signals a running scan to stop after its current batch.
    pub fn request_cancel(&self, id: Uuid, db: u8) -> bool {
        match self.entries.read().get(&(id, db)) {
            Some(entry) => {
                entry.cancel.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }
}

/// Turns a tree-level filter into an index matcher, or `None` when the level
/// shows everything.
///
/// The filter speaks the same language as `SCAN MATCH`: a glob when the user
/// typed one, otherwise a case-insensitive substring. Matching against the index
/// instead of the server is what lets a folder count its real descendants while
/// a scan is still running or the key set is far larger than one sampling pass.
fn tree_matcher(filter: &TreeFilter) -> Option<TextMatcher> {
    let search = filter.search.trim();
    if filter.glob {
        let matcher = TextMatcher::glob(search, true);
        return (!matcher.is_unfiltered()).then_some(matcher);
    }
    if search.is_empty() {
        return None;
    }
    Some(TextMatcher::new(Some(search), true, false, filter.exact))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn begin_cancels_previous_scan_of_same_database_only() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (first_gen, first_cancel) = registry.begin(id, 0, &[]);
        // Rescanning the same database supersedes and cancels the earlier task.
        let (second_gen, _second_cancel) = registry.begin(id, 0, &[]);
        assert!(first_cancel.load(Ordering::Relaxed));
        assert_eq!(first_gen, 1);
        assert_eq!(second_gen, 2);
    }

    #[test]
    fn scanning_another_database_leaves_the_first_live() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (gen_a, cancel_a) = registry.begin(id, 0, &[]);
        registry.push_batch(id, 0, gen_a, vec!["a".into()]);
        registry.finish(id, 0, gen_a, KeyspaceStatus::Ready);

        let (_gen_b, cancel_b) = registry.begin(id, 1, &[]);
        // Database 0 must survive: not cancelled, index intact.
        assert!(!cancel_a.load(Ordering::Relaxed));
        assert!(!cancel_b.load(Ordering::Relaxed));
        let page = registry
            .page(id, 0, &KeyQuery::default())
            .expect("db0 page");
        assert_eq!(page.items[0].key, "a");
        assert_eq!(page.progress.status, KeyspaceStatus::Ready);
    }

    #[test]
    fn stale_generation_is_ignored() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (first_gen, _cancel) = registry.begin(id, 0, &[]);
        let (second_gen, _cancel) = registry.begin(id, 0, &[]);
        assert_ne!(first_gen, second_gen);

        assert!(
            registry
                .push_batch(id, 0, first_gen, vec!["ghost".into()])
                .is_none()
        );
        let progress = registry.push_batch(id, 0, second_gen, vec!["real".into()]);
        assert_eq!(progress.expect("progress").scanned, 1);
    }

    #[test]
    fn finish_seals_and_pages_sorted_keys() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 3, &[]);
        registry.push_batch(id, 3, generation, vec!["b".into(), "a".into()]);
        registry.set_total(id, 3, generation, Some(2));

        let progress = registry
            .finish(id, 3, generation, KeyspaceStatus::Ready)
            .expect("finish");
        assert_eq!(progress.status, KeyspaceStatus::Ready);
        assert_eq!(progress.total, Some(2));

        let page = registry.page(id, 3, &KeyQuery::default()).expect("page");
        assert_eq!(page.db, 3);
        assert_eq!(page.total, Some(2));
        assert_eq!(page.progress.status, KeyspaceStatus::Ready);
        let names: Vec<&str> = page.items.iter().map(|item| item.key.as_str()).collect();
        assert_eq!(names, ["a", "b"]);
    }

    #[test]
    fn settled_progress_follows_the_live_index() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 0, &[]);
        registry.push_batch(
            id,
            0,
            generation,
            vec!["a".into(), "b".into(), "c".into(), "d".into()],
        );
        // A `DBSIZE` seed from before the scan must not outlive the index it
        // describes: the UI compares its selection counts against these numbers.
        registry.set_total(id, 0, generation, Some(9));
        registry.save_cursor(id, 0, generation, "", 0);
        registry.finish(id, 0, generation, KeyspaceStatus::Ready);

        let progress = registry.progress(id, 0).expect("progress");
        assert_eq!((progress.scanned, progress.total), (4, Some(4)));

        registry.remove_key(id, 0, "c");
        registry.remove_key(id, 0, "d");
        let progress = registry.progress(id, 0).expect("progress after delete");
        assert_eq!((progress.scanned, progress.total), (2, Some(2)));

        registry.add_key(id, 0, "e");
        assert_eq!(registry.progress(id, 0).expect("progress").total, Some(3));
    }

    #[test]
    fn a_bulk_sweep_drops_and_adds_whole_slices() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 0, &[]);
        registry.push_batch(id, 0, generation, vec!["a".into(), "b".into(), "c".into()]);
        registry.save_cursor(id, 0, generation, "", 0);
        registry.finish(id, 0, generation, KeyspaceStatus::Ready);

        // A bulk delete hands over its whole slice at once.
        registry.remove_keys(id, 0, &["a".to_string(), "c".to_string()]);
        let progress = registry.progress(id, 0).expect("progress after sweep");
        assert_eq!((progress.scanned, progress.total), (1, Some(1)));

        // A bulk rename brings its new names in the same way.
        registry.add_keys(id, 0, &["d".to_string(), "e".to_string()]);
        assert_eq!(registry.progress(id, 0).expect("progress").total, Some(3));

        // A database with no index has nothing to sweep: the call is a no-op.
        registry.remove_keys(Uuid::new_v4(), 0, &["x".to_string()]);
    }

    #[test]
    fn adding_a_name_the_index_already_holds_does_not_count_it_twice() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 0, &[]);
        registry.push_batch(id, 0, generation, vec!["a".into(), "b".into()]);
        registry.save_cursor(id, 0, generation, "", 0);
        registry.finish(id, 0, generation, KeyspaceStatus::Ready);

        // An import hands over every name in its file, including the ones the
        // database already held: those were overwritten, not added.
        registry.add_keys(id, 0, &["a".into(), "b".into(), "c".into(), "d".into()]);
        let progress = registry.progress(id, 0).expect("progress after import");
        assert_eq!((progress.scanned, progress.total), (4, Some(4)));
    }

    #[test]
    fn partial_scan_keeps_the_seeded_total() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 0, &[]);
        registry.push_batch(id, 0, generation, vec!["a".into(), "b".into()]);
        registry.set_total(id, 0, generation, Some(9));
        // Cursor still open: the index is a slice, so `9` stays the total.
        registry.save_cursor(id, 0, generation, "", 17);
        registry.finish_segment(id, 0, generation, false);

        let progress = registry.progress(id, 0).expect("paused progress");
        assert_eq!((progress.scanned, progress.total), (2, Some(9)));

        // A capped "load everything" run is equally non-authoritative.
        registry.save_cursor(id, 0, generation, "", 0);
        registry.finish_segment(id, 0, generation, true);
        let progress = registry.progress(id, 0).expect("truncated progress");
        assert_eq!((progress.scanned, progress.total), (2, Some(9)));
    }

    #[test]
    fn page_applies_search_and_pagination() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 0, &[]);
        registry.push_batch(
            id,
            0,
            generation,
            vec!["user:1".into(), "cache:1".into(), "user:2".into()],
        );
        registry.finish(id, 0, generation, KeyspaceStatus::Ready);

        let query = KeyQuery {
            search: Some("USER".into()),
            offset: 1,
            limit: 1,
            ..KeyQuery::default()
        };
        let page = registry.page(id, 0, &query).expect("page");
        assert_eq!(page.total, Some(2));
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].key, "user:2");
    }

    #[test]
    fn matching_keys_returns_unpaged_candidates() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 0, &[]);
        registry.push_batch(
            id,
            0,
            generation,
            vec!["user:1".into(), "cache:1".into(), "user:2".into()],
        );
        registry.finish(id, 0, generation, KeyspaceStatus::Ready);

        let query = KeyQuery {
            search: Some("user".into()),
            ..KeyQuery::default()
        };
        assert_eq!(
            registry.matching_keys(id, 0, &query, usize::MAX).0,
            ["user:1", "user:2"]
        );
        // Unknown databases simply have no candidates.
        assert!(
            registry
                .matching_keys(id, 7, &query, usize::MAX)
                .0
                .is_empty()
        );
    }

    #[test]
    fn clear_removes_all_databases_and_flags_cancel() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, cancel) = registry.begin(id, 0, &[]);
        let (_gen_b, cancel_b) = registry.begin(id, 1, &[]);
        registry.clear(id);
        assert!(cancel.load(Ordering::Relaxed));
        assert!(cancel_b.load(Ordering::Relaxed));
        assert!(registry.progress(id, 0).is_none());
        assert!(registry.progress(id, 1).is_none());
        assert!(registry.page(id, 0, &KeyQuery::default()).is_none());
        assert!(
            registry
                .push_batch(id, 0, generation, vec!["x".into()])
                .is_none()
        );
    }

    #[test]
    fn children_expands_prefixes_even_mid_scan() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 0, &[]);
        registry.push_batch(
            id,
            0,
            generation,
            vec!["user:42:name".into(), "user:7:name".into(), "plain".into()],
        );
        let nodes = registry
            .children_filtered(id, 0, "", ":", 0, usize::MAX, &TreeFilter::default())
            .expect("children")
            .0;
        let user = nodes
            .iter()
            .find(|node| node.segment == "user")
            .expect("user node");
        assert_eq!(user.key_count, 2);
        assert!(!user.is_key);
        let leaves = registry
            .children_filtered(id, 0, "user:", ":", 0, usize::MAX, &TreeFilter::default())
            .expect("leaves")
            .0;
        assert_eq!(leaves.len(), 2);
        assert!(
            registry
                .children_filtered(
                    Uuid::new_v4(),
                    0,
                    "",
                    ":",
                    0,
                    usize::MAX,
                    &TreeFilter::default()
                )
                .is_none()
        );
    }

    #[test]
    fn a_filtered_level_counts_every_matching_key_below_it() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 0, &[]);
        registry.push_batch(
            id,
            0,
            generation,
            vec![
                "api_cache:function:list:1".into(),
                "api_cache:function:list:2".into(),
                "api_cache:function:detail:9".into(),
                "unrelated:key".into(),
            ],
        );
        let filter = TreeFilter {
            search: "api_cache".into(),
            ..TreeFilter::default()
        };
        let (nodes, _more, total) = registry
            .children_filtered(id, 0, "", ":", 0, usize::MAX, &filter)
            .expect("filtered root");
        // The header shows how many keys the filter keeps in the whole index,
        // and the folder above them counts its real descendants, not the pages
        // the client happened to fetch.
        assert_eq!(total, 3);
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].segment, "api_cache");
        assert_eq!(nodes[0].key_count, 3);

        let inner = TreeFilter {
            search: "list".into(),
            ..TreeFilter::default()
        };
        let (nodes, _more, total) = registry
            .children_filtered(id, 0, "api_cache:function:", ":", 0, usize::MAX, &inner)
            .expect("filtered level");
        assert_eq!(total, 2);
        assert_eq!(nodes[0].segment, "list");
        assert_eq!(nodes[0].key_count, 2);
    }

    #[test]
    fn a_filtered_subtree_holds_only_the_matching_keys() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, _cancel) = registry.begin(id, 0, &[]);
        registry.push_batch(
            id,
            0,
            generation,
            vec![
                "api_cache:function:list:1".into(),
                "api_cache:shop:list:2".into(),
                "api_cache:function:detail:9".into(),
            ],
        );
        let filter = TreeFilter {
            search: "list".into(),
            ..TreeFilter::default()
        };
        let (keys, truncated) = registry
            .keys_under(id, 0, "api_cache:", usize::MAX, &filter)
            .expect("filtered subtree");
        // Acting on a folder while a filter is on must only touch the keys the
        // tree showed under it.
        assert_eq!(keys.len(), 2);
        assert!(!truncated);
    }

    #[test]
    fn reset_db_drops_only_that_database_and_flags_cancel() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (generation, cancel) = registry.begin(id, 0, &[]);
        let (gen_b, cancel_b) = registry.begin(id, 1, &[]);
        registry.push_batch(id, 1, gen_b, vec!["kept".into()]);

        registry.reset_db(id, 0);

        assert!(cancel.load(Ordering::Relaxed));
        assert!(registry.progress(id, 0).is_none());
        assert!(!cancel_b.load(Ordering::Relaxed));
        assert!(
            registry
                .push_batch(id, 0, generation, vec!["ghost".into()])
                .is_none()
        );
        let page = registry
            .page(id, 1, &KeyQuery::default())
            .expect("db1 page");
        assert_eq!(page.items[0].key, "kept");
    }

    #[test]
    fn request_cancel_flags_running_scan() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let (_generation, cancel) = registry.begin(id, 0, &[]);
        assert!(registry.request_cancel(id, 0));
        assert!(cancel.load(Ordering::Relaxed));
        assert!(!registry.request_cancel(Uuid::new_v4(), 0));
    }

    #[test]
    fn a_cluster_scan_is_whole_only_when_every_master_drains() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let nodes = ["127.0.0.1:7000".to_string(), "127.0.0.1:7001".to_string()];
        let (generation, _cancel) = registry.begin(id, 0, &nodes);
        registry.push_batch(id, 0, generation, vec!["a".into()]);
        // One master has come back around, the other is mid-iteration.
        registry.save_cursor(id, 0, generation, "127.0.0.1:7000", 0);
        registry.save_cursor(id, 0, generation, "127.0.0.1:7001", 42);
        let (cursors, complete, _) = registry.cursors(id, 0).expect("cursors");
        assert!(!complete);
        assert_eq!(
            cursors[0],
            NodeCursor {
                node: "127.0.0.1:7000".into(),
                cursor: 0,
                done: true,
            }
        );
        assert_eq!(cursors[1].cursor, 42);
        // The finished master is not asked again by a continuation.
        assert_eq!(cursors.iter().filter(|c| !c.done).count(), 1);

        registry.save_cursor(id, 0, generation, "127.0.0.1:7001", 0);
        let progress = registry
            .finish_segment(id, 0, generation, false)
            .expect("progress");
        assert!(progress.complete);
        assert_eq!(progress.status, KeyspaceStatus::Ready);
    }

    #[test]
    fn a_master_that_never_answers_leaves_the_index_paused() {
        let id = Uuid::new_v4();
        let registry = KeyspaceRegistry::new();
        let nodes = ["up:7000".to_string(), "down:7001".to_string()];
        let (generation, _cancel) = registry.begin(id, 0, &nodes);
        registry.push_batch(id, 0, generation, vec!["a".into()]);
        // Only the reachable master reports its cursor drained, so claiming the
        // keyspace is fully indexed would silently drop the other's keys.
        registry.save_cursor(id, 0, generation, "up:7000", 0);
        let progress = registry
            .finish_segment(id, 0, generation, false)
            .expect("progress");
        assert!(!progress.complete);
        assert_eq!(progress.status, KeyspaceStatus::Paused);
        let (cursors, complete, _) = registry.cursors(id, 0).expect("cursors");
        assert!(!complete);
        let outstanding: Vec<&str> = cursors
            .iter()
            .filter(|cursor| !cursor.done)
            .map(|cursor| cursor.node.as_str())
            .collect();
        assert_eq!(outstanding, ["down:7001"]);
    }
}
