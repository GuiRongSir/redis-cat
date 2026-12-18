//! Keyspace indexing, filtering and lazy tree helpers.
//!
//! The index stores key names only. Type, TTL and memory are fetched for the
//! visible page by the caller, which keeps million-key databases affordable.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};
use std::ops::Range;

use rediscat_sdk::KeyQuery;
use regex::{Regex, RegexBuilder};

/// From this many names on, a batch removal sweeps the table once instead of
/// binary-searching and shifting it per name.
const BULK_REMOVE_MIN: usize = 16;

#[derive(Debug, Clone, Default)]
pub struct KeyspaceIndex {
    keys: Vec<String>,
    /// Length of the sorted, de-duplicated head `keys[..sorted_len]`. Anything
    /// from `sorted_len` on is an unsorted tail accumulated since the last
    /// [`seal`][Self::seal]. Sealing merges the tail into the head instead of
    /// re-sorting the whole table, so a large index never pays a full
    /// `sort_unstable` on every scan batch (the periodic CPU spike that froze
    /// million-key browsing).
    sorted_len: usize,
}

impl KeyspaceIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_keys(mut keys: Vec<String>) -> Self {
        keys.sort_unstable();
        keys.dedup();
        let sorted_len = keys.len();
        Self { keys, sorted_len }
    }

    pub fn insert(&mut self, key: impl Into<String>) {
        self.keys.push(key.into());
    }

    pub fn extend(&mut self, keys: impl IntoIterator<Item = String>) {
        self.keys.extend(keys);
    }

    /// Merge the unsorted tail into the sorted head after a scan batch.
    /// Both halves end up sorted and de-duplicated across the whole vector.
    pub fn seal(&mut self) {
        if self.sorted_len >= self.keys.len() {
            self.sorted_len = self.keys.len();
            return;
        }
        let mut tail = self.keys.split_off(self.sorted_len);
        tail.sort_unstable();
        tail.dedup();
        let head = std::mem::take(&mut self.keys);
        let mut merged: Vec<String> = Vec::with_capacity(head.len() + tail.len());
        let mut head_iter = head.into_iter().peekable();
        let mut tail_iter = tail.into_iter().peekable();
        loop {
            let order = match (head_iter.peek(), tail_iter.peek()) {
                (Some(h), Some(t)) => Some(h.cmp(t)),
                _ => None,
            };
            match order {
                Some(Ordering::Less) => merged.push(head_iter.next().unwrap()),
                Some(Ordering::Greater) => merged.push(tail_iter.next().unwrap()),
                Some(Ordering::Equal) => {
                    head_iter.next();
                    merged.push(tail_iter.next().unwrap());
                }
                None => break,
            }
        }
        merged.extend(head_iter);
        merged.extend(tail_iter);
        self.keys = merged;
        self.sorted_len = self.keys.len();
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    pub fn keys(&self) -> &[String] {
        &self.keys
    }

    /// Every key that starts with `prefix`, capped at `cap` entries. The
    /// `bool` reports whether the subtree was truncated, so a folder with
    /// millions of descendants never materializes its whole key list into one
    /// IPC payload.
    ///
    /// Assumes the index is sealed (callers `seal()` first, like tree
    /// expansion), since [`prefix_range`] binary-searches a sorted slice.
    pub fn prefix_keys(&self, prefix: &str, cap: usize) -> (Vec<&str>, bool) {
        let range = prefix_range(&self.keys, prefix);
        let take = range.len().min(cap);
        let keys = self.keys[range.start..range.start + take]
            .iter()
            .map(String::as_str)
            .collect();
        (keys, take < range.len())
    }

    /// Filter and page key names.
    ///
    /// Type filtering is intentionally not applied here: the index does not
    /// store types. Callers should combine this with server-side `SCAN TYPE`
    /// or a metadata cache (the `keyspace_list` command filters by type after
    /// this text stage, via [`KeyspaceIndex::matching_keys`]).
    pub fn query(&self, query: &KeyQuery) -> Vec<&str> {
        let matcher = TextMatcher::new(
            query.search.as_deref(),
            query.case_insensitive,
            false,
            query.exact,
        );
        let mut matched: Vec<&str> = self
            .keys
            .iter()
            .filter(|key| matcher.matches(key))
            .map(String::as_str)
            .collect();
        if query.descending {
            matched.reverse();
        }
        matched
            .into_iter()
            .skip(query.offset)
            .take(query.limit.max(1))
            .collect()
    }

    /// Number of keys `matcher` keeps. One walk of the table, for a filtered
    /// tree level's figures and for the header count a filter stands for.
    pub fn count_matched(&self, matcher: &TextMatcher) -> usize {
        self.keys.iter().filter(|key| matcher.matches(key)).count()
    }

    /// Every text-matched key in display order, capped at `cap` entries. Lets
    /// callers apply filters the index cannot answer (key types live
    /// server-side) before slicing the page window, without materializing an
    /// unbounded match set. The `bool` reports whether matches were dropped.
    pub fn matching_keys(&self, query: &KeyQuery, cap: usize) -> (Vec<&str>, bool) {
        let matcher = TextMatcher::new(
            query.search.as_deref(),
            query.case_insensitive,
            false,
            query.exact,
        );
        let want = cap.saturating_add(1);
        let mut matched: Vec<&str> = if query.descending {
            self.keys
                .iter()
                .rev()
                .filter(|key| matcher.matches(key))
                .take(want)
                .map(String::as_str)
                .collect()
        } else {
            self.keys
                .iter()
                .filter(|key| matcher.matches(key))
                .take(want)
                .map(String::as_str)
                .collect()
        };
        let truncated = matched.len() > cap;
        matched.truncate(cap);
        (matched, truncated)
    }

    /// Whether the index already lists `key`. The sealed head binary-searches;
    /// the unsorted tail is scanned, which stays short between seals.
    pub fn contains(&self, key: &str) -> bool {
        let head = &self.keys[..self.sorted_len];
        head.binary_search_by(|probe| probe.as_str().cmp(key))
            .is_ok()
            || self.keys[self.sorted_len..]
                .iter()
                .any(|candidate| candidate == key)
    }

    /// Remove one key (used after DEL/RENAME keeps a live index in sync).
    pub fn remove(&mut self, key: &str) {
        if self.sorted_len == self.keys.len() {
            // A sealed (fully sorted, de-duplicated) index stays sorted after a
            // single binary-searched removal.
            if let Ok(position) = self.keys.binary_search_by(|probe| probe.as_str().cmp(key)) {
                self.keys.remove(position);
            }
            self.sorted_len = self.keys.len();
        } else {
            // With an unsorted tail we cannot binary-search safely; drop every
            // match and let the next `seal` rebuild the sorted head.
            self.keys.retain(|candidate| candidate != key);
            self.sorted_len = 0;
        }
    }

    /// Remove a whole batch of names in one pass.
    ///
    /// [`Self::remove`] is a `Vec::remove`: every name behind the hit shifts
    /// down, so deleting `k` names out of `n` moves O(n·k) strings. A bulk
    /// delete of a million keys would move hundreds of gigabytes and sit on the
    /// registry's write lock while it did.
    ///
    /// A finished scan leaves the table sealed, and that is the case a bulk
    /// delete meets: each name is then found by binary search and the survivors
    /// are compacted in place, so the work is O(k·log n + n) over whole `String`s
    /// instead of a hash of every name. A table with an open tail — a scan still
    /// running — cannot be searched that way and falls back to one sweep with a
    /// lookup set, keeping the surviving names in place so the sorted head stays
    /// sorted, which is all `prefix_keys` binary-searches over.
    pub fn remove_all(&mut self, keys: &[String]) {
        if keys.is_empty() {
            return;
        }
        // A short batch is cheaper one at a time: those binary searches
        // allocate nothing, while the sweep rebuilds the table.
        if keys.len() < BULK_REMOVE_MIN {
            for key in keys {
                self.remove(key);
            }
            return;
        }
        if self.sorted_len == self.keys.len() {
            self.remove_sealed(keys);
            return;
        }
        let gone: HashSet<&str> = keys.iter().map(String::as_str).collect();
        let head_len = self.sorted_len;
        let mut head_removed = 0;
        let mut kept: Vec<String> = Vec::with_capacity(self.keys.len());
        for (position, key) in std::mem::take(&mut self.keys).into_iter().enumerate() {
            if gone.contains(key.as_str()) {
                if position < head_len {
                    head_removed += 1;
                }
            } else {
                kept.push(key);
            }
        }
        self.keys = kept;
        // The survivors of the head are still ascending: the head only shrank.
        self.sorted_len = head_len - head_removed;
    }

    /// Drop `keys` from a sealed table: find every hit by binary search, then
    /// compact the survivors in place. A duplicate inside `keys` is one hit, and
    /// a name the table never held costs one search and nothing else.
    fn remove_sealed(&mut self, keys: &[String]) {
        let mut hits: Vec<usize> = keys
            .iter()
            .filter_map(|key| {
                self.keys
                    .binary_search_by(|probe| probe.as_str().cmp(key.as_str()))
                    .ok()
            })
            .collect();
        if hits.is_empty() {
            return;
        }
        hits.sort_unstable();
        hits.dedup();
        let mut kept = 0usize;
        let mut next = 0usize;
        for position in 0..self.keys.len() {
            while next < hits.len() && hits[next] < position {
                next += 1;
            }
            if next < hits.len() && hits[next] == position {
                continue;
            }
            // The survivors move down at most once each, and they keep the
            // order they were found in, so the table stays sealed.
            self.keys.swap(kept, position);
            kept += 1;
        }
        self.keys.truncate(kept);
        self.sorted_len = kept;
    }

    pub fn count_matching(&self, query: &KeyQuery) -> usize {
        let matcher = TextMatcher::new(
            query.search.as_deref(),
            query.case_insensitive,
            false,
            query.exact,
        );
        self.keys.iter().filter(|key| matcher.matches(key)).count()
    }
}

/// Substring, whole-name or glob matcher over key names.
#[derive(Debug)]
pub struct TextMatcher {
    needle: Option<String>,
    regex: Option<Regex>,
    glob: Option<GlobMatcher>,
    case_insensitive: bool,
    exact: bool,
}

impl TextMatcher {
    pub fn new(
        search: Option<&str>,
        case_insensitive: bool,
        regex_mode: bool,
        exact: bool,
    ) -> Self {
        let needle = search
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| {
                if case_insensitive {
                    value.to_lowercase()
                } else {
                    value.to_string()
                }
            });
        let regex = if regex_mode {
            search
                .filter(|value| !value.is_empty())
                .and_then(|pattern| {
                    let pattern = if case_insensitive {
                        format!("(?i){pattern}")
                    } else {
                        pattern.to_string()
                    };
                    RegexBuilder::new(&pattern)
                        .size_limit(2 * 1024 * 1024)
                        .build()
                        .ok()
                })
        } else {
            None
        };
        Self {
            needle,
            regex,
            glob: None,
            case_insensitive,
            exact,
        }
    }

    /// A complete Redis glob (`SCAN MATCH` syntax). A blank pattern matches
    /// every key, the same way `*` does, so it never builds a matcher.
    pub fn glob(pattern: &str, case_insensitive: bool) -> Self {
        let pattern = pattern.trim();
        let glob = if pattern.is_empty() {
            None
        } else {
            GlobMatcher::new(pattern, case_insensitive)
        };
        Self {
            needle: None,
            regex: None,
            glob,
            case_insensitive,
            exact: false,
        }
    }

    /// Whether this matcher keeps every key: no term, no pattern.
    pub fn is_unfiltered(&self) -> bool {
        self.needle.is_none() && self.regex.is_none() && self.glob.is_none()
    }

    pub fn matches(&self, value: &str) -> bool {
        if let Some(glob) = &self.glob {
            return value.starts_with(&glob.prefix) && glob.regex.is_match(value);
        }
        if let Some(regex) = &self.regex {
            return regex.is_match(value);
        }
        let Some(needle) = &self.needle else {
            return true;
        };
        if self.exact {
            // Whole-name match instead of substring. `needle` is already
            // lower-cased when the match is case-insensitive, so compare the
            // value through the same normalisation.
            return if self.case_insensitive {
                value.to_lowercase() == *needle
            } else {
                value == needle
            };
        }
        if self.case_insensitive {
            value.to_lowercase().contains(needle)
        } else {
            value.contains(needle)
        }
    }
}

/// A glob compiled to a regex, with the literal run before its first wildcard
/// kept as a cheap `starts_with` gate: a pattern like `api_cache:*` never runs
/// the regex over keys outside that prefix.
#[derive(Debug)]
struct GlobMatcher {
    regex: Regex,
    prefix: String,
}

impl GlobMatcher {
    fn new(pattern: &str, case_insensitive: bool) -> Option<Self> {
        let (body, prefix) = glob_to_regex(pattern);
        let pattern = if case_insensitive {
            format!("(?i)^{body}$")
        } else {
            format!("^{body}$")
        };
        RegexBuilder::new(&pattern)
            .size_limit(2 * 1024 * 1024)
            .build()
            .ok()
            .map(|regex| Self { regex, prefix })
    }
}

/// Regex body for one Redis glob: `*`, `?`, `[...]` (`[^...]` negates) and
/// `\` escapes; every other character is literal. The second half is that
/// literal run up to the first wildcard, empty when the pattern opens with one.
fn glob_to_regex(glob: &str) -> (String, String) {
    let mut body = String::new();
    let mut literal = String::new();
    let mut open = true;
    let mut chars = glob.chars();
    while let Some(c) = chars.next() {
        match c {
            '*' => {
                body.push_str(".*");
                open = false;
            }
            '?' => {
                body.push('.');
                open = false;
            }
            '[' => {
                open = false;
                body.push('[');
                let mut first = true;
                for member in chars.by_ref() {
                    if member == ']' && !first {
                        break;
                    }
                    if first && (member == '^' || member == '!') {
                        body.push('^');
                    } else if member == '\\' || member == ']' {
                        body.push('\\');
                        body.push(member);
                    } else {
                        body.push(member);
                    }
                    first = false;
                }
                body.push(']');
            }
            '\\' => {
                if let Some(next) = chars.next() {
                    push_literal(&mut body, next);
                    if open {
                        literal.push(next);
                    }
                }
            }
            other => {
                push_literal(&mut body, other);
                if open {
                    literal.push(other);
                }
            }
        }
    }
    (body, literal)
}

/// Escapes one literal character for a regex body.
fn push_literal(body: &mut String, c: char) {
    if "\\^$.|?*+()[]{}".contains(c) {
        body.push('\\');
    }
    body.push(c);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeNode {
    /// Display segment, for example `user` or `42`.
    pub segment: String,
    /// Prefix that identifies this subtree in [`children`]. Append the
    /// delimiter before expanding the node.
    pub prefix: String,
    /// Number of keys in this subtree.
    pub key_count: usize,
    /// True when the prefix itself is a complete key.
    pub is_key: bool,
}

/// Binary-search the contiguous range of keys that start with `prefix`.
pub fn prefix_range(keys: &[String], prefix: &str) -> Range<usize> {
    let start = keys.partition_point(|key| key.as_str() < prefix);
    let end = start + keys[start..].partition_point(|key| key.starts_with(prefix));
    start..end
}

/// Build the direct children of `prefix` without materializing the whole tree.
///
/// `prefix` should end with the delimiter for folder expansion; pass an empty
/// string for the root.
///
/// The result is paged: at most `limit` nodes are returned starting at
/// `offset`, and the `bool` reports whether more siblings remain beyond the
/// window. A folder holding millions of direct children therefore never
/// serializes (or renders) its whole level in one shot — the UI loads the next
/// window on demand.
pub fn children(
    keys: &[String],
    prefix: &str,
    delimiter: &str,
    offset: usize,
    limit: usize,
) -> (Vec<TreeNode>, bool) {
    // A prefix is a contiguous slice of the sorted table, so an unfiltered
    // level never walks the rest of the keyspace.
    let range = prefix_range(keys, prefix);
    children_from(keys[range].iter(), prefix, delimiter, offset, limit)
}

/// Direct children of `prefix` among the keys `matcher` keeps, paged exactly
/// like [`children`]. A filtered level cannot binary-search its subtree — its
/// matches are scattered across the table — so this walks every key once.
pub fn children_matched(
    keys: &[String],
    prefix: &str,
    delimiter: &str,
    offset: usize,
    limit: usize,
    matcher: &TextMatcher,
) -> (Vec<TreeNode>, bool) {
    children_from(
        keys.iter().filter(|key| matcher.matches(key)),
        prefix,
        delimiter,
        offset,
        limit,
    )
}

fn children_from<'a>(
    keys: impl Iterator<Item = &'a String>,
    prefix: &str,
    delimiter: &str,
    offset: usize,
    limit: usize,
) -> (Vec<TreeNode>, bool) {
    if delimiter.is_empty() {
        let all = keys
            .filter(|key| key.starts_with(prefix))
            .map(|key| TreeNode {
                segment: key.clone(),
                prefix: key.clone(),
                key_count: 1,
                is_key: true,
            })
            .collect();
        return page_nodes(all, offset, limit);
    }

    let mut grouped: BTreeMap<String, (usize, bool)> = BTreeMap::new();

    for key in keys {
        let Some(remainder) = key.strip_prefix(prefix) else {
            continue;
        };
        if remainder.is_empty() {
            continue;
        }
        let mut split = remainder.split(delimiter);
        let segment = split.next().unwrap_or_default().to_string();
        let has_more = split.next().is_some();
        let entry = grouped.entry(segment).or_insert((0, false));
        entry.0 += 1;
        if !has_more {
            entry.1 = true;
        }
    }

    let all = grouped
        .into_iter()
        .map(|(segment, (key_count, is_key))| TreeNode {
            prefix: format!("{prefix}{segment}"),
            segment,
            key_count,
            is_key,
        })
        .collect();
    page_nodes(order_level(all), offset, limit)
}

/// List a level's folders first and the plain keys it also holds last.
///
/// A node that can be opened is anything holding more than itself — a folder,
/// or a name that is both a key and a prefix. Everything else is a leaf key,
/// and a level that interleaves the two reads as neither a tree nor a list.
/// The grouping is the only thing this changes: both runs keep the byte order
/// the `BTreeMap` already produced, because the sort is stable.
fn order_level(nodes: Vec<TreeNode>) -> Vec<TreeNode> {
    let mut nodes = nodes;
    nodes.sort_by_key(|node| node.is_key && node.key_count == 1);
    nodes
}

/// Slice a fully-built sibling list into one window and report whether a tail
/// remains. `limit` is treated as at least 1 so callers can never request a
/// zero-width page.
fn page_nodes(nodes: Vec<TreeNode>, offset: usize, limit: usize) -> (Vec<TreeNode>, bool) {
    let total = nodes.len();
    let page: Vec<TreeNode> = nodes.into_iter().skip(offset).take(limit.max(1)).collect();
    let has_more = offset + page.len() < total;
    (page, has_more)
}

/// Convenience helper for tests and small datasets.
pub fn build_tree(keys: &[String], delimiter: &str) -> Vec<TreeNode> {
    children(keys, "", delimiter, 0, usize::MAX).0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_descending_reverses_window() {
        let index = KeyspaceIndex::from_keys(vec!["alpha".into(), "beta".into(), "gamma".into()]);
        let query = KeyQuery {
            limit: 2,
            descending: true,
            ..KeyQuery::default()
        };
        assert_eq!(index.query(&query), vec!["gamma", "beta"]);
    }

    #[test]
    fn remove_keeps_order_and_dedups_noop() {
        let mut index =
            KeyspaceIndex::from_keys(vec!["a".into(), "b".into(), "c".into(), "d".into()]);
        index.remove("b");
        assert_eq!(index.len(), 3);
        let query = KeyQuery {
            limit: 10,
            ..KeyQuery::default()
        };
        assert_eq!(index.query(&query), vec!["a", "c", "d"]);
        index.remove("zzz");
        assert_eq!(index.len(), 3);
    }

    #[test]
    fn remove_all_keeps_the_sorted_head_intact() {
        let mut index =
            KeyspaceIndex::from_keys((0..40).map(|n| format!("k{n:02}")).collect::<Vec<_>>());
        let gone: Vec<String> = (0..40).step_by(2).map(|n| format!("k{n:02}")).collect();

        index.remove_all(&gone);

        assert_eq!(index.len(), 20);
        // A prefix walk binary-searches the head, so a `sorted_len` that did
        // not follow the shrink would read past the table.
        assert_eq!(
            index.prefix_keys("k0", 100).0,
            vec!["k01", "k03", "k05", "k07", "k09"]
        );
        assert!(index.contains("k01"));
        assert!(!index.contains("k00"));
    }

    #[test]
    fn remove_all_carries_the_unsorted_tail_along() {
        let mut index =
            KeyspaceIndex::from_keys((0..18).map(|n| format!("k{n:02}")).collect::<Vec<_>>());
        index.insert("tail:a");
        index.insert("tail:b");
        let gone: Vec<String> = (0..18)
            .map(|n| format!("k{n:02}"))
            .chain(["tail:a".to_string()])
            .collect();

        index.remove_all(&gone);

        assert_eq!(index.len(), 1);
        assert!(index.contains("tail:b"));
        assert!(index.prefix_keys("k", 10).0.is_empty());
    }

    #[test]
    fn remove_all_on_a_sealed_table_drops_every_hit_once() {
        let mut index =
            KeyspaceIndex::from_keys((0..40).map(|n| format!("k{n:02}")).collect::<Vec<_>>());
        // Long enough to take the sealed path, with one name twice and one the
        // index never held: the table must drop each hit once and stay in order.
        let mut gone: Vec<String> = (0..20).map(|n| format!("k{n:02}")).collect();
        gone.push("k05".to_string());
        gone.push("ghost".to_string());

        index.remove_all(&gone);

        assert_eq!(index.len(), 20);
        assert_eq!(index.sorted_len, 20);
        assert!(!index.contains("k05"));
        assert!(!index.contains("k19"));
        assert!(index.contains("k20"));
        assert!(index.contains("k39"));
        assert_eq!(index.prefix_keys("k3", 100).0.len(), 10);
    }

    #[test]
    fn remove_all_ignores_names_the_index_never_held() {
        let mut index =
            KeyspaceIndex::from_keys((0..20).map(|n| format!("k{n:02}")).collect::<Vec<_>>());
        let gone: Vec<String> = (0..20)
            .map(|n| format!("k{n:02}"))
            .chain(["ghost".to_string()])
            .collect();

        index.remove_all(&gone);

        assert!(index.is_empty());
        assert_eq!(index.sorted_len, 0);
    }

    #[test]
    fn contains_reads_both_the_sealed_head_and_the_open_tail() {
        // Writers ask this before inserting, so a save to an already-listed key
        // is not mistaken for a new name.
        let mut index = KeyspaceIndex::from_keys(vec!["alpha".into(), "gamma".into()]);
        index.insert("beta");
        assert!(index.contains("alpha"));
        assert!(index.contains("beta"));
        assert!(!index.contains("bet"));
        index.seal();
        assert!(index.contains("beta"));
        assert!(!index.contains("bet"));
        index.remove("beta");
        assert!(!index.contains("beta"));
    }

    #[test]
    fn query_exact_matches_whole_name_only() {
        // The filter row's "A" toggle: off keeps substring matching, on means
        // the search must equal the whole (normalised) key name.
        let index = index();
        let fuzzy = KeyQuery {
            search: Some("user".into()),
            limit: 10,
            ..KeyQuery::default()
        };
        assert_eq!(index.query(&fuzzy).len(), 3);
        let exact_none = KeyQuery {
            exact: true,
            ..fuzzy.clone()
        };
        assert!(index.query(&exact_none).is_empty());
        let exact_hit = KeyQuery {
            search: Some("USER:7:NAME".into()),
            exact: true,
            ..fuzzy
        };
        assert_eq!(index.query(&exact_hit), vec!["user:7:name"]);
    }

    #[test]
    fn seal_merges_unsorted_batches_sorted_and_deduped() {
        // Simulates a segmented scan: each batch appends an unsorted tail of
        // raw keys, then `seal()` incrementally merges it into the sorted head
        // rather than re-sorting the whole vector every time.
        let mut idx = KeyspaceIndex::from_keys(Vec::new());
        idx.extend(vec![
            "user:b".to_string(),
            "user:a".to_string(),
            "cache:z".to_string(),
        ]);
        idx.seal();
        // A second batch overlapping the first on "user:a" and adding new keys.
        idx.extend(vec![
            "user:a".to_string(),
            "api:1".to_string(),
            "user:c".to_string(),
        ]);
        idx.seal();

        let merged: Vec<&str> = idx.keys().iter().map(String::as_str).collect();
        assert_eq!(
            merged,
            vec!["api:1", "cache:z", "user:a", "user:b", "user:c"]
        );

        // Incremental sealing must match one-shot materialization of the same keys.
        let reference = KeyspaceIndex::from_keys(vec![
            "user:b".to_string(),
            "user:a".to_string(),
            "cache:z".to_string(),
            "user:a".to_string(),
            "api:1".to_string(),
            "user:c".to_string(),
        ]);
        assert_eq!(idx.keys(), reference.keys());
    }

    #[test]
    fn seal_without_a_new_tail_is_idempotent() {
        let mut idx = KeyspaceIndex::from_keys(vec!["a".to_string(), "b".to_string()]);
        let before: Vec<String> = idx.keys().to_vec();
        idx.seal();
        idx.seal();
        assert_eq!(idx.keys(), before.as_slice());
        assert_eq!(idx.len(), 2);
    }

    #[test]
    fn prefix_keys_caps_and_flags_truncation() {
        // keys_under materializes a folder subtree through this; the cap must
        // bound the payload and `truncated` flag a partial result.
        let idx = index();
        let (all, truncated) = idx.prefix_keys("user:", usize::MAX);
        assert_eq!(all, vec!["user:42:email", "user:42:name", "user:7:name"]);
        assert!(!truncated);

        let (capped, truncated) = idx.prefix_keys("user:", 2);
        assert_eq!(capped, vec!["user:42:email", "user:42:name"]);
        assert!(truncated);
    }

    fn index() -> KeyspaceIndex {
        KeyspaceIndex::from_keys(vec![
            "user:42:name".into(),
            "user:42:email".into(),
            "user:7:name".into(),
            "cache:home".into(),
            "plain".into(),
        ])
    }

    #[test]
    fn query_filters_and_pages() {
        let index = index();
        let query = KeyQuery {
            search: Some("USER".into()),
            limit: 2,
            ..KeyQuery::default()
        };
        assert_eq!(index.query(&query), vec!["user:42:email", "user:42:name"]);
        assert_eq!(index.count_matching(&query), 3);
    }

    #[test]
    fn matching_keys_returns_unpaged_order() {
        let index = index();
        let query = KeyQuery {
            search: Some("user".into()),
            ..KeyQuery::default()
        };
        assert_eq!(
            index.matching_keys(&query, usize::MAX).0,
            vec!["user:42:email", "user:42:name", "user:7:name"]
        );
        let descending = KeyQuery {
            descending: true,
            ..query.clone()
        };
        assert_eq!(
            index.matching_keys(&descending, usize::MAX).0,
            vec!["user:7:name", "user:42:name", "user:42:email"]
        );
    }

    #[test]
    fn matching_keys_caps_and_flags_truncation() {
        let index = index();
        let query = KeyQuery {
            search: Some("user".into()),
            ..KeyQuery::default()
        };
        let (few, truncated) = index.matching_keys(&query, 2);
        assert_eq!(few, vec!["user:42:email", "user:42:name"]);
        assert!(truncated);
    }

    #[test]
    fn matcher_honours_case_sensitivity() {
        let index = index();
        let insensitive = KeyQuery {
            search: Some("USER".into()),
            case_insensitive: true,
            limit: 10,
            ..KeyQuery::default()
        };
        assert_eq!(index.query(&insensitive).len(), 3);
        let sensitive = KeyQuery {
            case_insensitive: false,
            ..insensitive
        };
        assert!(index.query(&sensitive).is_empty());
        assert_eq!(index.count_matching(&sensitive), 0);
    }

    #[test]
    fn prefix_range_finds_all_children() {
        let index = index();
        let range = prefix_range(index.keys(), "user:42:");
        assert_eq!(&index.keys()[range], ["user:42:email", "user:42:name"]);
    }

    #[test]
    fn root_children_count_subtrees() {
        let index = index();
        let nodes = build_tree(index.keys(), ":");
        let user = nodes.iter().find(|node| node.segment == "user").unwrap();
        assert_eq!(user.key_count, 3);
        assert!(!user.is_key);
        let plain = nodes.iter().find(|node| node.segment == "plain").unwrap();
        assert!(plain.is_key);
        assert_eq!(plain.key_count, 1);
    }

    #[test]
    fn nested_children_only_materialize_one_level() {
        let index = index();
        let (nodes, has_more) = children(index.keys(), "user:", ":", 0, usize::MAX);
        assert!(!has_more);
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].segment, "42");
        assert_eq!(nodes[0].prefix, "user:42");
        assert_eq!(nodes[0].key_count, 2);

        let (leaves, _) = children(index.keys(), "user:42:", ":", 0, usize::MAX);
        assert_eq!(leaves.len(), 2);
        assert!(leaves.iter().all(|node| node.is_key));
    }

    #[test]
    fn children_pages_and_reports_more() {
        let index = index();
        // "cache", "plain", "user" are the three root segments; a limit of one
        // hands back only the first and flags the rest as pending.
        let (first, has_more) = children(index.keys(), "", ":", 0, 1);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].segment, "cache");
        assert!(has_more);
        let (rest, has_more) = children(index.keys(), "", ":", 1, usize::MAX);
        assert_eq!(rest.len(), 2);
        assert!(!has_more);
    }

    #[test]
    fn children_list_folders_before_plain_keys() {
        let keys = vec![
            "aardvark".to_string(),
            "alpha".to_string(),
            // `beta` is both a key and the parent of one, so it still opens.
            "beta".to_string(),
            "beta:one".to_string(),
            "zulu:one".to_string(),
        ];
        let segments: Vec<String> = build_tree(&keys, ":")
            .into_iter()
            .map(|node| node.segment)
            .collect();
        // Folders first in byte order, then the bare keys in byte order.
        assert_eq!(segments, ["beta", "zulu", "aardvark", "alpha"]);
    }

    #[test]
    fn folders_first_holds_at_every_level() {
        let keys = vec![
            "user:able".to_string(),
            "user:42:name".to_string(),
            "user:42:email".to_string(),
        ];
        let segments: Vec<String> = children(keys.as_slice(), "user:", ":", 0, usize::MAX)
            .0
            .into_iter()
            .map(|node| node.segment)
            .collect();
        assert_eq!(segments, ["42", "able"]);
    }

    #[test]
    fn matcher_supports_regex() {
        let matcher = TextMatcher::new(Some("^user:\\d+:"), true, true, false);
        assert!(matcher.matches("user:42:name"));
        assert!(!matcher.matches("cache:home"));
    }

    #[test]
    fn empty_search_matches_everything() {
        let matcher = TextMatcher::new(Some("  "), true, false, false);
        assert!(matcher.matches("anything"));
    }

    #[test]
    fn glob_matcher_follows_scan_match_syntax() {
        let prefix = TextMatcher::glob("user:*", true);
        assert!(prefix.matches("user:42:name"));
        assert!(!prefix.matches("cache:user:1"));

        let contains = TextMatcher::glob("*cache*", true);
        assert!(contains.matches("api_cache:function:list"));
        assert!(contains.matches("cache:home"));
        assert!(!contains.matches("user:42"));

        let class = TextMatcher::glob("user:[47]:*", true);
        assert!(class.matches("user:4:name"));
        assert!(class.matches("user:7:name"));
        assert!(!class.matches("user:5:name"));
    }

    #[test]
    fn filtered_children_count_only_matching_keys() {
        let keys = vec![
            "api_cache:function:list".to_string(),
            "api_cache:function:detail".to_string(),
            "api_cache:function:list:page".to_string(),
            "api_cache:shop:list".to_string(),
            "other:function:list".to_string(),
        ];
        let matcher = TextMatcher::new(Some("api_cache"), true, false, false);
        assert_eq!(
            KeyspaceIndex::from_keys(keys.clone()).count_matched(&matcher),
            4
        );
        let (nodes, has_more) = children_matched(&keys, "", ":", 0, usize::MAX, &matcher);
        assert!(!has_more);
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].segment, "api_cache");
        assert_eq!(nodes[0].key_count, 4);
        assert!(!nodes[0].is_key);

        let (inner, _) = children_matched(&keys, "api_cache:function:", ":", 0, 10, &matcher);
        assert_eq!(inner.len(), 2);
        // A prefix that also holds keys opens, so it leads the plain key beside it.
        assert_eq!(inner[0].segment, "list");
        assert_eq!(inner[0].key_count, 2);
        assert_eq!(inner[1].segment, "detail");
    }

    #[test]
    fn filtered_children_do_not_count_keys_the_pattern_rejects() {
        let keys = vec![
            "api_cache:function:list".to_string(),
            "api_cache:shop:list".to_string(),
            "api_cache:shop:detail".to_string(),
            "api_cache:other".to_string(),
        ];
        let matcher = TextMatcher::glob("api_cache:shop:*", true);
        let (nodes, _) = children_matched(&keys, "api_cache:", ":", 0, 10, &matcher);
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].segment, "shop");
        assert_eq!(nodes[0].key_count, 2);
        let (leaves, _) = children_matched(&keys, "api_cache:shop:", ":", 0, 10, &matcher);
        assert_eq!(leaves.len(), 2);
        assert!(leaves.iter().all(|node| node.is_key));
    }
}
