import type { RedactRule } from './redact';

export type ConnectionMode = 'standalone' | 'cluster' | 'sentinel';

/**
 * What the address names: a TCP host and port, or a Unix domain socket on this
 * machine. A socket speaks the same protocol and carries no host or port of
 * its own.
 */
export type EndpointKind = 'tcp' | 'unix';

/** How an expanded database renders: the prefix tree or a flat key list. */
export type KeyViewMode = 'tree' | 'flat';

/** Which databases the keyspace sidebar lists: all, only those selected, or
 *  every one except those selected. */
export type DbFilterMode = 'all' | 'include' | 'exclude';

/** How the keyspace sidebar presents the databases it lists: every one as a row
 *  of its own, or one database at a time behind a picker. */
export type DbNavMode = 'list' | 'picker';
export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'degraded' | 'error';

export interface TlsConfig {
  enabled: boolean;
  caCertPath: string | null;
  clientCertPath: string | null;
  clientKeyPath: string | null;
  insecure: boolean;
}

export interface SshConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  privateKeyPath: string | null;
  hasPassword: boolean;
}

/** The key an SSH server presents, in the form `ssh-keygen -l` prints it. */
export interface SshHostKey {
  algorithm: string;
  fingerprint: string;
}

export interface SshProbeInput {
  ssh: SshConfig;
  timeoutMs?: number;
}

export interface SshTrustInput extends SshProbeInput {
  /** The fingerprint the user saw and accepted. */
  confirmed: SshHostKey;
}

/**
 * A saved connection. Mirrors `rediscat_sdk::ConnectionProfile`; the password
 * itself stays in the local database as an encrypted blob and never crosses
 * the IPC boundary — only `hasPassword` and `rememberPassword` are visible.
 */
export interface ConnectionProfile {
  id: string;
  name: string;
  /** Id of the owning node in the group tree (see `ConnectionGroup`); null = ungrouped. */
  group: string | null;
  host: string;
  port: number;
  /** Whether `host` and `port` are reached, or `socketPath` is opened instead. */
  endpoint: EndpointKind;
  /** The socket file a Unix endpoint opens; kept while the endpoint is TCP, so
   *  switching back finds it again. */
  socketPath: string | null;
  username: string | null;
  db: number;
  mode: ConnectionMode;
  sentinelMaster: string | null;
  tls: TlsConfig;
  ssh: SshConfig;
  readOnly: boolean;
  keyDelimiter: string;
  color: string | null;
  connectTimeoutMs: number;
  /**
   * Ceiling for one command round trip, in milliseconds. `0` waits for the
   * server as long as it takes; any other value abandons the wait and reports
   * it once the deadline passes.
   */
  execTimeoutMs: number;
  /**
   * The `SCAN MATCH` pattern a database opens with, and the one a cleared filter
   * falls back to. `*` (the default) means "no filter".
   */
  defaultKeyPattern: string;
  /** Keys pulled by one segmented-scan batch (Tiny RDM-style load threshold). */
  scanBatchSize: number;
  hasPassword: boolean;
  /** Whether the password is kept for later sessions, or asked for on connect. */
  rememberPassword: boolean;
  /** Per-database display names, keyed by the db index as a string. */
  dbAliases: Record<string, string>;
  /** Whether an expanded database opens on the prefix tree or a flat list. */
  defaultKeyView: KeyViewMode;
  /** Which databases the sidebar lists (see `DbFilterMode`). */
  dbFilterMode: DbFilterMode;
  /** The database indexes `dbFilterMode` acts on. */
  dbFilterList: number[];
  /** Whether the sidebar lists every database or one at a time behind a picker. */
  dbNavMode: DbNavMode;
  /** Key shapes whose values stay behind a gate on this connection only. */
  redactRules: RedactRule[];
  createdAt: number;
  updatedAt: number;
}

export interface SaveConnectionInput {
  profile: ConnectionProfile;
  /** New password; omit it to keep the stored one. */
  password?: string;
  clearPassword?: boolean;
  /** New SSH login password or key passphrase; omit it to keep the stored one. */
  sshSecret?: string;
  clearSshSecret?: boolean;
}

export interface TestConnectionInput {
  profile: ConnectionProfile;
  password?: string;
  sshSecret?: string;
}

/** One connection's secrets as an export file carries them: sealed, not plain. */
export interface SecretBundle {
  password?: string;
  sshSecret?: string;
}

/** A file's sealed secrets opened for writing, with what could not be read. */
export interface UnsealedSecretBundle extends SecretBundle {
  unreadable: number;
}

export interface PingResult {
  latencyMs: number;
  serverVersion: string | null;
  role: string | null;
  databases: number;
}

/** Mirrors `ServerStatus`: rolled-up `INFO` facts for the status sub-page. */
export interface ServerStatus {
  redisVersion: string | null;
  mode: string | null;
  role: string | null;
  uptimeSeconds: number;
  connectedClients: number;
  keys: number;
  usedMemoryBytes: number;
}

/** Mirrors `rediscat_sdk::SlowlogEntry` (`SLOWLOG GET`). */
export interface SlowlogEntry {
  id: number;
  timeUnix: number;
  durationUs: number;
  args: string[];
  /** `ip:port` that issued the command; null when the server does not report it. */
  clientAddr: string | null;
}

/** Mirrors `rediscat_sdk::ClientInfo` (one `CLIENT LIST` row). */
export interface ClientInfo {
  id: string;
  addr: string;
  name: string;
  age: string;
  idle: string;
  flags: string;
  db: string;
  cmd: string;
  /** The account the connection authenticated as. */
  user: string;
}

/** Mirrors `rediscat_sdk::AclUser`: one account as `ACL LIST` describes it. */
export interface AclUser {
  name: string;
  enabled: boolean;
  nopass: boolean;
  /** Hashes exactly as the server printed them; the plaintext never comes back. */
  passwordHashes: string[];
  /** Key patterns without the `~` marker, so `*` is every key. */
  keyPatterns: string[];
  /** Pub/Sub patterns without the `&` marker. */
  channelPatterns: string[];
  commandRules: string[];
  /** Flags with no field of their own (`sanitize-payload`, ...). */
  flags: string[];
}

/** Mirrors `rediscat_sdk::AclUserDraft`: the whole state one edit writes. */
export interface AclUserDraft {
  name: string;
  enabled: boolean;
  nopass: boolean;
  /** A new password; `null` leaves the ones the account has alone. */
  password: string | null;
  keyPatterns: string[];
  channelPatterns: string[];
  commandRules: string[];
}

/** Mirrors `rediscat_sdk::StreamGroupInfo` (one `XINFO GROUPS` row). */
export interface StreamGroupInfo {
  name: string;
  consumers: number;
  pending: number;
  lastDeliveredId: string;
  entriesRead: number | null;
  lag: number | null;
}

/** Mirrors `rediscat_sdk::StreamConsumerInfo` (one `XINFO CONSUMERS` row). */
export interface StreamConsumerInfo {
  name: string;
  pending: number;
  idleMs: number;
  inactiveMs: number | null;
}

/** Mirrors `rediscat_sdk::StreamPendingEntry` (one extended `XPENDING` row). */
export interface StreamPendingEntry {
  id: string;
  consumer: string;
  deliveryTimeMs: number;
  deliveryCount: number;
}

/** Mirrors `rediscat_sdk::PubSubSubscription` (one held subscription). */
export interface PubSubSubscription {
  name: string;
  /** True for a glob (`PSUBSCRIBE`), false for an exact channel. */
  pattern: boolean;
}

/** Mirrors `rediscat_sdk::PubSubMessage`. */
export interface PubSubMessage {
  channel: string;
  payload: string;
  /** True when a pattern subscription matched it. */
  fromPattern: boolean;
}

/** Mirrors `rediscat_sdk::PubSubChannelStat` (one `PUBSUB NUMSUB` row). */
export interface PubSubChannelStat {
  channel: string;
  subscribers: number;
}

/** Mirrors `rediscat_sdk::PubSubOverview`. */
export interface PubSubOverview {
  channels: PubSubChannelStat[];
  patterns: number;
}

/** Payload of the `pubsub://messages` event: one push of the live feed. */
export interface PubSubMessagesEvent {
  id: string;
  /** Oldest first: a push is a run of one socket's stream, appended as it stands. */
  messages: PubSubMessage[];
}

/** Payload of the `pubsub://dropped` event: a subscriber socket went silent. */
export interface PubSubDroppedEvent {
  id: string;
  subscriptions: PubSubSubscription[];
  reason: string;
}

/** Mirrors `rediscat_sdk::MonitorLine` (one command the server reported). */
export interface MonitorLine {
  /** Server clock in microseconds since the epoch. */
  atUs: number;
  /** Database the command ran against, not the one being browsed. */
  db: number;
  /** `address:port`, or the name the server uses when there is no peer address. */
  client: string;
  command: string;
  /** Unquoted operands, joined for filtering and export. */
  argsPreview: string;
  /** The same operands quoted the way the server printed them, for the grid. */
  argsQuoted: string;
  argCount: number;
}

/** Mirrors `rediscat_sdk::MonitorBatch`: one push of the live command feed. */
export interface MonitorBatch {
  lines: MonitorLine[];
  /** Lines the reader let go since it started, counted cumulatively. */
  dropped: number;
}

/** Payload of the `monitor://dropped` event: the monitor socket went silent. */
export interface MonitorDroppedEvent {
  id: string;
  reason: string;
  dropped: number;
}

/**
 * Mirrors `rediscat_sdk::MetricSample`: one `INFO` reading.
 *
 * The last four fields are counters, cumulative since the server started, not
 * rates — the slope between two samples is what the charts plot, so a poll that
 * never arrived cannot invent a value for the stretch it covered.
 */
export interface MetricSample {
  /** When the reading was taken, in ms since the epoch, on this machine's clock. */
  atMs: number;
  opsPerSec: number;
  usedMemoryBytes: number;
  connectedClients: number;
  keyspaceHits: number;
  keyspaceMisses: number;
  netInputBytes: number;
  netOutputBytes: number;
}

/** Mirrors `rediscat_sdk::Capabilities`. Module flags stay false until probed. */
export interface Capabilities {
  redisVersion: string;
  hasJson: boolean;
  hasSearch: boolean;
  hasTimeseries: boolean;
  hasBloom: boolean;
  supportsScanType: boolean;
  supportsClientKillId: boolean;
  supportsShardedPubsub: boolean;
}

/** Mirrors `rediscat_sdk::ConnectionRuntime`: live state of one session. */
export interface ConnectionRuntime {
  id: string;
  status: ConnectionStatus;
  serverVersion: string | null;
  mode: ConnectionMode;
  role: string | null;
  databases: number;
  latencyMs: number | null;
  capabilities: Capabilities;
  lastError: string | null;
}

/** Mirrors `rediscat_sdk::ClusterRole`. */
export type ClusterRole = 'master' | 'replica';

/** Mirrors `rediscat_sdk::SlotRange` — an inclusive run of hash slots. */
export interface SlotRange {
  start: number;
  end: number;
}

/** Mirrors `rediscat_sdk::ClusterNode`: one member as the cluster reports it. */
export interface ClusterNode {
  nodeId: string;
  /** `host:port` a scan of this node has to connect to. */
  address: string;
  role: ClusterRole;
  /** Always empty for a replica, which serves its master's slots. */
  slotRanges: SlotRange[];
  /** The node that answered `CLUSTER NODES`. */
  myself: boolean;
  /** Flagged as failing: its slots are currently unservable. */
  failing: boolean;
  /** The node's cluster link is in the `connected` state. */
  linkConnected: boolean;
}

/** Mirrors `rediscat_sdk::ClusterTopology`. */
export interface ClusterTopology {
  /** `ok` when every slot is servable, `fail` otherwise. */
  state: string;
  slotsAssigned: number;
  slotsOk: number;
  slotsFail: number;
  knownNodes: number;
  knownReplicas: number;
  /** Masters owning at least one slot. */
  clusterSize: number;
  currentEpoch: number;
  nodes: ClusterNode[];
}

/** Mirrors `rediscat_sdk::KeySlotInfo`: where one key lives, per the server. */
export interface KeySlotInfo {
  key: string;
  slot: number;
  /** `null` while nothing owns the slot — an unfinished reslotting. */
  address: string | null;
  nodeId: string | null;
}

/** Mirrors `rediscat_sdk::SlotMove`: one slot in a reshard plan, with its keys. */
export interface SlotMove {
  slot: number;
  keys: number;
}

/** Mirrors `rediscat_sdk::ReshardPlan`: what a reshard would move, read first. */
export interface ReshardPlan {
  source: string;
  sourceId: string;
  target: string;
  targetId: string;
  slots: SlotMove[];
  totalKeys: number;
}

/** Mirrors `rediscat_sdk::ReshardStep`: one batch of one slot, after it ran. */
export interface ReshardStep {
  slot: number;
  /** Keys this batch moved to the target. */
  moved: number;
  /** Keys still on the source in that slot; 0 once it changed hands. */
  remaining: number;
  finalized: boolean;
}

/** Mirrors `rediscat_sdk::SlotMove`: one slot in a reshard plan, with its keys. */
export interface SlotMove {
  slot: number;
  keys: number;
}

/** Mirrors `rediscat_sdk::ReshardPlan`: what a reshard would move, read first. */
export interface ReshardPlan {
  source: string;
  sourceId: string;
  target: string;
  targetId: string;
  slots: SlotMove[];
  totalKeys: number;
}

/** Mirrors `rediscat_sdk::ReshardStep`: one batch of one slot, after it ran. */
export interface ReshardStep {
  slot: number;
  /** Keys this batch moved to the target. */
  moved: number;
  /** Keys still on the source in that slot; 0 once it changed hands. */
  remaining: number;
  finalized: boolean;
}

/** Mirrors `rediscat_sdk::SentinelMaster`: the watched master, as a sentinel holds it. */
export interface SentinelMaster {
  /** The name the sentinels know it under — the profile's master name. */
  name: string;
  /** `ip:port` clients are currently sent to; after a failover, the promoted replica. */
  address: string;
  runId: string;
  /** As printed: `master`, plus `s_down`, `odown` or `active-failover` while broken. */
  flags: string[];
  /** What the server itself last answered; `slave` means it was demoted. */
  roleReported: string;
  /** Whether the sentinels can reach it: no down flag set. */
  linkUp: boolean;
  quorum: number;
  downAfterMs: number;
  failoverTimeoutMs: number;
  parallelSyncs: number;
}

/** Mirrors `rediscat_sdk::SentinelReplica`. */
export interface SentinelReplica {
  address: string;
  runId: string;
  flags: string[];
  /** What the server itself last answered; `master` means it runs free. */
  roleReported: string;
  linkUp: boolean;
  /** Its own link to the master; a replica can answer PONG and still copy nothing. */
  masterLinkOk: boolean;
}

/** Mirrors `rediscat_sdk::SentinelPeer`: another sentinel watching the same master. */
export interface SentinelPeer {
  address: string;
  runId: string;
  flags: string[];
  linkUp: boolean;
  /** The leader it voted for in the last election; `null` when it voted for nobody. */
  votedLeader: string | null;
}

/** Mirrors `rediscat_sdk::SentinelTopology`: one sentinel's account of a master. */
export interface SentinelTopology {
  masterName: string;
  /** `null` when the sentinel asked watches no master of that name. */
  master: SentinelMaster | null;
  replicas: SentinelReplica[];
  sentinels: SentinelPeer[];
}

export type KeyspaceStatus = 'idle' | 'scanning' | 'partial' | 'paused' | 'ready' | 'cancelled' | 'error';

/** Mirrors `rediscat_sdk::IndexProgress`. */
export interface IndexProgress {
  scanned: number;
  total: number | null;
  elapsedMs: number;
  status: KeyspaceStatus;
  /** True once the SCAN cursor returned to zero (every key is indexed). */
  complete: boolean;
  /** True when a "load remaining" request hit its hard cap and halted early. */
  truncated: boolean;
}

export function idleProgress(): IndexProgress {
  return { scanned: 0, total: null, elapsedMs: 0, status: 'idle', complete: false, truncated: false };
}

/** Payload of the `keyspace://progress` event, scoped to one database. */
export interface KeyspaceProgressEvent {
  id: string;
  db: number;
  progress: IndexProgress;
}

/** Which way a write moved one key name. */
export type KeyspaceChangeKind = 'added' | 'removed' | 'renamed';

/**
 * Payload of the `keyspace://changed` event: a write in one window moved a key
 * name, and every other window's cached list for that database is now stale.
 */
export interface KeyspaceChangedEvent {
  id: string;
  db: number;
  /** The name after the write. */
  key: string;
  /** The name a rename left behind; absent for the other kinds. */
  from?: string;
  kind: KeyspaceChangeKind;
  /** Window that landed the write; it has already reconciled its own list. */
  source?: string;
}

/** Mirrors `rediscat_sdk::KeyType` (lowercase serde variants). */
export type KeyType =
  | 'string'
  | 'hash'
  | 'list'
  | 'set'
  | 'zset'
  | 'stream'
  | 'json'
  | 'bitmap'
  | 'geo'
  | 'hll'
  | 'module'
  | 'none';

/** Mirrors `rediscat_sdk::KeySummary`. */
export interface KeySummary {
  key: string;
  keyType: KeyType | null;
  ttlMs: number | null;
  memoryBytes: number | null;
}

/** Mirrors `rediscat_sdk::KeyQuery`. */
export interface KeyQuery {
  search?: string | null;
  keyType?: KeyType | null;
  caseInsensitive: boolean;
  /** Match the whole key name against `search` instead of a substring. */
  exact: boolean;
  offset: number;
  limit: number;
  descending: boolean;
}

/** Mirrors `rediscat_sdk::KeyPage`. */
export interface KeyPage {
  items: KeySummary[];
  /** Exact match count; null when the server stopped counting early. */
  total: number | null;
  db: number;
  progress: IndexProgress;
}

/** Mirrors `rediscat_sdk::TreeNodeView`: one lazy level of the prefix tree. */
export interface TreeNodeView {
  segment: string;
  /** Subtree prefix; append the delimiter before expanding this node. */
  prefix: string;
  keyCount: number;
  isKey: boolean;
  /** Only leaf rows carry a type: a folder has none, and a leaf whose TYPE could
   *  not be read stays null and keeps its plain key mark. */
  keyType?: KeyType | null;
}

/** Mirrors `rediscat_sdk::TreeFilter`: the term a level is narrowed to. */
export interface TreeFilter {
  search: string;
  exact: boolean;
  glob: boolean;
}

/** Mirrors `rediscat_sdk::TreePage`: one windowed tree level plus its `hasMore` flag. */
export interface TreePage {
  nodes: TreeNodeView[];
  hasMore: boolean;
  offset: number;
  /** Keys the level's filter keeps across the whole index; null when unfiltered. */
  total?: number | null;
}

/** Mirrors `rediscat_sdk::KeysUnderResult`: a subtree materialization. */
export interface KeysUnderResult {
  keys: string[];
  truncated: boolean;
}

/** Mirrors `rediscat_sdk::KeySearchPage`: one `SCAN MATCH` cursor page. */
export interface KeySearchPage {
  items: KeySummary[];
  cursor: number;
  exhausted: boolean;
  db: number;
}

export const KEY_PAGE_SIZE = 200;

/** Mirrors `DbSize`: one database's authoritative key count from `INFO keyspace`. */
export interface DbSize {
  db: number;
  keys: number;
}

/** Extras the filter row contributes to every query. */
export interface KeyQueryOptions {
  /** Keep only keys of this Redis type; null/undefined means all types. */
  type?: KeyType | null;
  /** Match the whole key name exactly instead of as a substring. */
  exact?: boolean;
}

export function keyQuery(search: string, offset: number, descending = false, options?: KeyQueryOptions): KeyQuery {
  return {
    search: search.trim() ? search.trim() : null,
    keyType: options?.type ?? null,
    // Key-name matching is always case-insensitive; the filter row's toggle
    // now controls substring vs whole-name (exact) matching.
    caseInsensitive: true,
    exact: Boolean(options?.exact),
    offset,
    limit: KEY_PAGE_SIZE,
    descending,
  };
}

/** Mirrors `rediscat_sdk::KeyMeta`. */
export interface KeyMeta {
  key: string;
  keyType: KeyType;
  ttlMs: number;
  memoryBytes: number | null;
  encoding: string | null;
  length: number | null;
}

export type StringEncoding = 'utf8' | 'hex' | 'base64';

export interface HashEntry {
  field: string;
  value: string;
  /** Raw bytes as base64; present when value came from a binary read. */
  valueB64?: string | null;
}

export interface ZSetEntry {
  member: string;
  score: number;
  /** Raw member bytes as base64; present when member came from a binary read. */
  memberB64?: string | null;
}

export interface StreamEntry {
  id: string;
  fields: HashEntry[];
}

/** Mirrors `rediscat_sdk::ValueMatchMode`. */
export type ValueMatchMode = 'contains' | 'equals' | 'startsWith' | 'endsWith' | 'glob';

/** Mirrors `rediscat_sdk::ValueFilterScope`. */
export type ValueFilterScope = 'any' | 'field' | 'value';

/** Mirrors `rediscat_sdk::ValueScoreRangeKind`. */
export type ValueScoreRangeKind = 'all' | 'between' | 'greaterThan' | 'lessThan';

/** Mirrors `rediscat_sdk::ValueStreamRangeKind`. */
export type ValueStreamRangeKind = 'all' | 'time' | 'id';

/** Mirrors `rediscat_sdk::ValueScoreFilter`. */
export interface ValueScoreFilter {
  kind: ValueScoreRangeKind;
  from: number | null;
  to: number | null;
}

/** Mirrors `rediscat_sdk::ValueStreamFilter`. The Rust ids are `Option<String>`;
 *  the UI keeps them as strings while typing and ipc.ts maps empties to null. */
export interface ValueStreamFilter {
  kind: ValueStreamRangeKind;
  fromTime: number | null;
  toTime: number | null;
  fromId: string;
  toId: string;
}

/** Mirrors `rediscat_sdk::ValueFilter`. */
export interface ValueFilter {
  text: string;
  mode: ValueMatchMode;
  scope: ValueFilterScope;
  indexFrom: number | null;
  indexTo: number | null;
  score: ValueScoreFilter;
  stream: ValueStreamFilter;
}

/** Mirrors `rediscat_sdk::ValuePage` (internally tagged by `kind`). */
export type ValuePage =
  | { kind: 'string'; data: string; dataB64: string; encoding: StringEncoding; offset: number; nextOffset: number; totalBytes: number }
  | { kind: 'hash'; start: number; end: number; total: number; items: HashEntry[] }
  | { kind: 'list'; start: number; end: number; total: number; items: string[]; itemsB64: string[] }
  | { kind: 'set'; start: number; end: number; total: number; items: string[]; itemsB64: string[] }
  | { kind: 'zset'; start: number; end: number; total: number; items: ZSetEntry[] }
  | { kind: 'stream'; entries: StreamEntry[]; nextId: string }
  | { kind: 'json'; raw: string; path: string }
  | { kind: 'bitmap'; dataB64: string; totalBytes: number }
  | { kind: 'hll'; count: number }
  | { kind: 'binary'; dataB64: string; totalBytes: number }
  | { kind: 'empty' };

/**
 * Mirrors `rediscat_sdk::GeoRow` — one sorted-set member decoded by `GEOPOS`.
 * A member the index does not hold has no position, which is different from a
 * position at zero.
 */
export interface GeoRow {
  member: string;
  longitude: number | null;
  latitude: number | null;
  /** Metres from the reference member the view named, when one was named. */
  distanceM: number | null;
}

/** Mirrors `rediscat_sdk::ValueEnvelope`. */
export interface ValueEnvelope {
  key: string;
  keyType: KeyType;
  meta: KeyMeta;
  page: ValuePage;
  truncated: boolean;
  totalBytes: number | null;
  /** Entries the active value filter matched across the whole key; null when unfiltered.
   *  Optional so older envelope literals outside the value panel stay valid. */
  matched?: number | null;
}

/**
 * Mirrors `rediscat_sdk::ValueWriteOp` (internally tagged by `kind`).
 *
 * The collection writes take an optional base64 sibling of their payload: the
 * row detail shows a decoded form, so an edit that is saved goes back through
 * the decoder and is written as the bytes the key holds rather than as the text
 * on screen. `value`/`member` still travel along as what the history line names.
 */
export type ValueWriteOp =
  | { kind: 'setString'; key: string; data: string; ttlMs?: number | null }
  | { kind: 'setBinary'; key: string; dataB64: string; ttlMs?: number | null }
  | { kind: 'jsonSet'; key: string; data: string; ttlMs?: number | null }
  | { kind: 'hashSet'; key: string; field: string; value: string; valueB64?: string | null; nx?: boolean }
  | { kind: 'hashDelete'; key: string; field: string }
  | { kind: 'listPush'; key: string; value: string; front?: boolean }
  | { kind: 'listSet'; key: string; index: number; value: string; valueB64?: string | null }
  | { kind: 'listDelete'; key: string; index: number }
  | { kind: 'listTrim'; key: string; start: number; end: number }
  | { kind: 'setAdd'; key: string; member: string; memberB64?: string | null; nx?: boolean }
  | { kind: 'setRemove'; key: string; member: string; memberB64?: string | null }
  | { kind: 'zsetAdd'; key: string; member: string; score: number; memberB64?: string | null; nx?: boolean }
  | { kind: 'geoAdd'; key: string; member: string; longitude: number; latitude: number; nx?: boolean }
  | { kind: 'zsetRemove'; key: string; member: string; memberB64?: string | null }
  | { kind: 'streamAdd'; key: string; id: string; fields: HashEntry[]; maxLen?: number | null }
  | { kind: 'streamDelete'; key: string; ids: string[] }
  | { kind: 'streamTrim'; key: string; maxLen: number }
  | { kind: 'setBit'; key: string; offset: number; bit: boolean };

/** Mirrors `rediscat_sdk::CommandValue` (internally tagged by `kind`). */
export type CommandValue =
  | { kind: 'status'; value: string }
  | { kind: 'integer'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'array'; value: CommandValue[] }
  | { kind: 'map'; value: { key: string; value: CommandValue }[] }
  | { kind: 'error'; message: string }
  | { kind: 'empty' };

/** Mirrors `rediscat_sdk::CommandResult`. */
export interface CommandResult {
  elapsedMs: number;
  value: CommandValue;
}

/** Mirrors `commands::value::PickedTextFile` — a file the import button read. */
export interface PickedTextFile {
  path: string;
  text: string;
}

/** Payload returned by `key_rename`. */
export interface KeyRenameResult {
  from: string;
  to: string;
}

/** Payload returned by `key_copy`. */
export interface KeyCopyResult {
  from: string;
  to: string;
}

/** One `from -> to` rename sent to `key_rename_many`. */
export interface KeyRenamePair {
  from: string;
  to: string;
}

/** Outcome of `key_rename_many`: keys moved plus targets skipped as taken. */
export interface RenameManyResult {
  renamed: number;
  conflicts: string[];
}

/** What a bulk job does to every key it reaches. */
export interface BulkAction {
  kind: 'delete' | 'ttl';
  /** `ttl` only: milliseconds to set, `null` to clear the expiry. */
  ttlMs?: number | null;
}

/**
 * Where a bulk job takes its keys from: the names the window ticked, or the
 * filter the view was showing — in which case the backend sweeps the keyspace
 * itself and no names are shipped at all.
 */
export type BulkSelection =
  | { mode: 'keys'; keys: string[] }
  | {
      mode: 'sweep';
      search: string;
      keyType: KeyType | null;
      exact: boolean;
      glob: boolean;
      /**
       * A folder ticked whole in the tree: the sweep matches `<prefix>*` and
       * reads the prefix literally, so `user[1]:` is not a character class.
       */
      prefix?: string | null;
      /** Ticked names the prefix does not cover, acted on before the walk. */
      extra?: string[];
      /** What the window counted; the meter's total until the sweep finds more. */
      expected: number;
    };

/** Payload returned by `bulk_start`: the handle progress arrives under. */
export interface BulkStarted {
  job: string;
  total: number;
}

/** Payload of the `bulk://progress` event, throttled on the Rust side. */
export interface BulkProgressEvent {
  job: string;
  id: string;
  db: number;
  done: number;
  total: number;
  affected: number;
}

/** Payload of the `bulk://settled` event: one job can do no more. */
export interface BulkSettledEvent extends BulkProgressEvent {
  /** Keys the job could not finish; zero only when every key succeeded. */
  failed: number;
  /** The first failures with their reasons, capped the way a job record is. */
  failures: MigrationFailure[];
  cancelled: boolean;
  error: string | null;
}

export interface AppInfo {
  name: string;
  version: string;
  identifier: string;
  platform: string;
  arch: string;
}

/** Which commercial tier the client is running. Mirrors `rediscat_sdk::Edition`. */
export type Edition = 'basic' | 'pro';

/** Premium capability groups unlocked by an activation. */
export interface EditionCapabilities {
  importExport: boolean;
  multiTab: boolean;
  customUi: boolean;
  batch: boolean;
  batchManagement: boolean;
  resultExport: boolean;
  connectionImport: boolean;
  versionHistory: boolean;
}

/** A capability name used by the UI gate. */
export type EditionCapabilityName = keyof EditionCapabilities;

/** Per-operation ceilings; zero means unlimited. */
export interface EditionLimits {
  batchDelete: number;
  batchTtl: number;
  batchCopyMove: number;
  batchRename: number;
  migrateRate: number;
  migrateKeys: number;
  migrateRunKeys: number;
  archiveImport: number;
  archiveExport: number;
  rdbRestore: number;
  rdbExport: number;
  resultExportRows: number;
  maxBulkJobs: number;
  maxMigrateJobs: number;
  maxArchiveJobs: number;
  consolePanes: number;
  favoriteKeys: number;
  historyKeys: number;
}

/** A pinned or recently visited key, mirrored from `rediscat_sdk::SavedKey`. */
export interface SavedKey {
  id: string;
  connId: string;
  db: number;
  key: string;
  /** Unix milliseconds. */
  at: number;
  /** Type seen when the key was saved; null for rows saved before this field. */
  keyType: KeyType | null;
}

/** Mirrors `rediscat_sdk::SavedKeysChanged`. */
export interface SavedKeysChangedEvent {
  connId: string;
  db: number;
}

/** Mirrors `rediscat_sdk::LicenseInfo`. */
export interface LicenseInfo {
  edition: Edition;
  capabilities: EditionCapabilities;
  limits: EditionLimits;
  codeId: string | null;
  /** Original activation code retained locally so it can be viewed again. */
  code: string | null;
  /** Unix seconds when this device was activated; zero means no grant. */
  activatedAt: number;
  expiresAt: number;
  deviceHash: string;
  lastCheckedAt: number;
}

/** Mirrors the lowercase serialization of `CheckOutcome`. */
export type LicenseCheckOutcome = 'valid' | 'invalid' | 'unreachable';

export type ErrorCode =
  | 'authFailed'
  | 'connectionRefused'
  | 'dnsFailed'
  | 'tlsError'
  | 'sshError'
  | 'sshHostKey'
  | 'timeout'
  | 'readOnly'
  | 'licenseRequired'
  | 'licenseActivationFailed'
  | 'unsupported'
  | 'notFound'
  | 'wrongType'
  | 'limitExceeded'
  | 'cancelled'
  | 'serverError'
  | 'invalidConfig'
  | 'internal';

export interface IpcError {
  code: ErrorCode;
  message: string;
  detail?: string | null;
  retryable?: boolean;
}

export const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * A node in the connection group tree. Mirrors `rediscat_app_lib::ConnectionGroup`.
 * `parentId` is null for roots; the structure is self-referential so nesting is
 * unbounded. `ConnectionProfile.group` stores one of these ids.
 */
export interface ConnectionGroup {
  id: string;
  name: string;
  parentId: string | null;
  sort: number;
}

/**
 * A user-defined value decoder backed by an external program. Mirrors
 * `rediscat_app_lib::CustomDecoder`. `decodePath` / `encodePath` are the program
 * to run — a file path or an interpreter command such as `python3` or `sh`.
 * Each `*Args` entry is one command-line argument; a `{VALUE}` inside any entry
 * is substituted with the base64 payload at run time (the payload also arrives
 * on stdin). An empty `encodePath` means the decoder is read-only. Managed in
 * Settings, applied from the value panel.
 */
export interface CustomDecoder {
  id: string;
  name: string;
  decodePath: string;
  decodeArgs: string[];
  encodePath: string;
  encodeArgs: string[];
  autoDecode: boolean;
  sort: number;
}

/** One item in a batched decode response (mirrors `rediscat_sdk::CodecDecodeItem`). */
export interface CodecDecodeItem {
  ok: boolean;
  decodedB64?: string | null;
  error?: string | null;
}

/** Batched decode response (mirrors `rediscat_sdk::CodecDecodeResponse`). */
export interface CodecDecodeResponse {
  results: CodecDecodeItem[];
}

/** Whether a recorded write succeeded, as the backend stores it. */
export type OperationStatus = 'ok' | 'error';

/**
 * One persisted write operation shown in the history panel. Mirrors
 * `rediscat_app::storage::sqlite::OperationRecord`. `kind` is a stable machine
 * tag the UI localises; `connName` is a snapshot so entries stay readable
 * after their connection is deleted.
 */
export interface OperationRecord {
  id: string;
  connId: string;
  connName: string;
  db: number;
  kind: string;
  key: string | null;
  detail: string | null;
  status: OperationStatus;
  createdAt: number;
}

/** Column the history grid may sort by; mirrors `OPERATION_SORTS` in SQLite. */
export type HistorySort = 'createdAt' | 'connName' | 'db' | 'kind' | 'key' | 'status';

/**
 * What the history grid asks SQLite for. Mirrors
 * `rediscat_app::storage::sqlite::OperationQuery`: an absent field leaves its
 * column alone, so an empty query means everything, newest first.
 */
export interface OperationQuery {
  connId?: string | null;
  /** Kept kinds; empty means no constraint. */
  kinds?: string[];
  status?: OperationStatus | null;
  /** Inclusive lower bound, epoch milliseconds. */
  from?: number | null;
  /** Exclusive upper bound, epoch milliseconds. */
  to?: number | null;
  /** Substring matched against the key, the detail and the connection name. */
  search?: string | null;
  sortBy?: HistorySort | null;
  /** Unset or null means newest first, the same fallback the backend applies. */
  sortDesc?: boolean | null;
  offset: number;
  limit: number;
}

/** One page of the log plus how many rows the same filter matches overall. */
export interface OperationPage {
  rows: OperationRecord[];
  total: number;
}

/** A titled console command pinned to one connection. */
export interface FavoriteCommand {
  id: string;
  connId: string;
  title: string;
  command: string;
  createdAt: number;
  /** Set when the bookmark sits in the trash; null while active. */
  deletedAt: number | null;
}

/** Retention rule for locally saved key snapshots. */
export const KEY_VERSION_DEFAULT_LIMIT = 10;
export const KEY_VERSION_MAX_LIMIT = 100;

export interface KeyVersionSettings {
  /** Master switch; when off, no write records a local snapshot. */
  enabled: boolean;
  maxVersions: number;
  unlimited: boolean;
}

/**
 * One local snapshot taken before the client changed a key. Mirrors
 * `rediscat_sdk::KeyVersionRecord`. The payload stays in the local database.
 */
export interface KeyVersionRecord {
  id: string;
  /** Stable per-key number; pruning older rows never renumbers the rest. */
  versionNo: number;
  connId: string;
  db: number;
  key: string;
  keyType: KeyType;
  /** Remaining lifetime in milliseconds; zero means no expiry. */
  ttlMs: number;
  /** Length of the serialized payload in bytes. */
  size: number;
  kind: string;
  detail: string | null;
  /** Operator's own label; empty until they add one. */
  note: string;
  createdAt: number;
}

/** Rows a history page shows; the grid pages on the server, so one fetch each. */
export const HISTORY_PAGE_SIZE = 100;

export const HISTORY_PAGE_SIZES = [50, 100, 200];

/* ------------------------------------------------------------------ export */

/**
 * What the native save panel is offered for a workbook. Mirrors
 * `rediscat_app::commands::export::XlsxRequest`; the file lands wherever the
 * panel is pointed, and nothing here names a path.
 */
export interface XlsxRequest {
  /** Name the panel opens with, extension included. */
  defaultName: string;
  /** Label of the file-type filter, in the interface's language. */
  filterLabel: string;
  sheetName: string;
  headers: string[];
  /** A number lands in the sheet as a number; anything else as text. */
  rows: (string | number)[][];
}

/** A document the caller has already serialized. Mirrors `TextRequest`. */
export interface TextExportRequest {
  defaultName: string;
  filterLabel: string;
  text: string;
}

/** Shapes a key export is written in. Mirrors `redis_codec::KeyExportFormat`. */
export type ArchiveFormat = 'json' | 'ndjson' | 'csv' | 'dump' | 'resp' | 'command';

/** What to do about a name the destination database already holds. */
export type ImportPolicy = 'skip' | 'replace' | 'rename';

/**
 * How to treat each key's expiry on import. `keep` restores the archive's own
 * TTL, `never` strips it (import without expiry), `custom` applies a fixed TTL.
 */
export type ImportTtlMode = 'keep' | 'never' | 'custom';

/**
 * Mirrors `rediscat_app::commands::archive::ExportRequest`. The keys go over as
 * names only: their values are read by the job itself, chunk by chunk, and
 * written straight to the file.
 */
export interface KeyExportRequest {
  id: string;
  db: number;
  keys: string[];
  format: ArchiveFormat;
  /** Name the save panel opens with, extension included. */
  defaultName: string;
  filterLabel: string;
  /** Where the dialog settled the file. Omitted, the command raises the save panel. */
  path?: string | null;
  /** RFC 3339 stamp of the moment the export was asked for. */
  createdAt: string;
}

/** Mirrors `StartedJob`: a job that is running and the file it is writing. */
export interface StartedJob {
  job: string;
  total: number;
  path: string;
}

/**
 * How an import writes what it read: records go back through `RESTORE`, a
 * command file is replayed as it stands.
 */
export type ImportStrategy = 'restore' | 'replay';

/** Mirrors `ImportPlan`: what a file holds, before anything is restored. */
export interface ImportPlan {
  job: string;
  path: string;
  format: ArchiveFormat;
  strategy: ImportStrategy;
  total: number;
  /**
   * Names the destination database already holds. `null` when the file replays
   * its own commands, which leaves no clash for a policy to settle.
   */
  existing: number | null;
  /** The instance the archive says it came from, when it says at all. */
  source: ArchiveSource | null;
  /** Lines the reader stepped over, with the reason for each. */
  skipped: SkippedRecord[];
}

/** One line an import reader could not take, and where it sat. */
export interface SkippedRecord {
  /** 1-based line, or 1-based position inside a JSON array. */
  line: number;
  reason: string;
}

/** Where an archive's envelope says it was exported from. */
export interface ArchiveSource {
  host: string;
  port: number;
  db: number;
  createdAt: string;
}

/** Payload of the `archive://progress` event, throttled on the Rust side. */
export interface ArchiveProgressEvent {
  job: string;
  done: number;
  total: number;
  affected: number;
  current: string;
}

/** Payload of the `archive://settled` event: one job can do no more. */
export interface ArchiveSettledEvent {
  job: string;
  kind: 'export' | 'import';
  done: number;
  total: number;
  affected: number;
  /** Export: keys that vanished mid-flight. Import: names the server refused. */
  conflicts: string[];
  /** Import: the same refusals with the server's own reason for each. */
  refusals: { key: string; reason: string }[];
  /**
   * Import: the run stopped at its first fault because the dialog did not ask
   * it to carry on past one. A cancel is something else: the person asked.
   */
  stopped: boolean;
  cancelled: boolean;
  path: string | null;
  error: string | null;
}

/* ----------------------------------------------------------------------------
 * Offline RDB analysis (M4-4). Nothing here comes from a server: the reader
 * parses a file the person picked and reports what it holds.
 * -------------------------------------------------------------------------- */

/** One `AUX` field Redis wrote beside the data, such as `redis-ver`. */
export interface RdbAux {
  name: string;
  value: string;
}

/** One logical database, as the file's `SELECTDB` sections delimit them. */
export interface RdbDatabase {
  db: number;
  keys: number;
  expires: number;
  /** Serialized value bytes; the closest thing to a size a dump can report. */
  bytes: number;
}

/** One Redis type's share of the file. */
export interface RdbTypeCount {
  keyType: KeyType;
  encodings: string[];
  keys: number;
  bytes: number;
  elements: number;
}

/** How the dump's expiry times are spread around the moment it was read. */
export interface RdbExpiry {
  none: number;
  withinHour: number;
  withinDay: number;
  later: number;
  past: number;
}

/** One key's place in the file, without its value. */
export interface RdbKey {
  db: number;
  key: string;
  /** True when the name is not valid UTF-8 and was replaced lossily. */
  keyLossy: boolean;
  keyType: KeyType;
  encoding: string;
  bytes: number;
  /** Elements for collections, byte length for a string, 0 for a module. */
  elements: number;
  expireAtMs: number | null;
  /** Where the value's type marker sits; what a value lookup asks for. */
  offset: number;
}

/** A type or encoding the reader recognised but does not decode. */
export interface RdbUnsupported {
  db: number;
  key: string;
  typeCode: number;
  offset: number;
  reason: string;
}

/** Everything the reader learned from one file. */
export interface RdbReport {
  path: string;
  fileSize: number;
  version: number;
  aux: RdbAux[];
  databases: RdbDatabase[];
  types: RdbTypeCount[];
  expiry: RdbExpiry;
  keys: number;
  /** The heaviest keys, largest first. */
  largest: RdbKey[];
  unsupported: RdbUnsupported[];
  elapsedMs: number;
  /** True when the key list hit the reader's cap and was cut short. */
  truncated: boolean;
  /** Set when parsing stopped before the end marker, with the reason. */
  incomplete: string | null;
}

/* ----------------------------------------------------------------------------
 * Writing a dump back into a live server. The plan is the offline report again,
 * read against one destination, before a single key is restored.
 * -------------------------------------------------------------------------- */

/**
 * Mirrors `rediscat_app::commands::rdb_restore::RestorePlan`: what restoring the
 * chosen file would do, plus the shape of the server it would land on.
 */
export interface RdbRestorePlan {
  /** Handle the run starts under; the file it read is staged beside it. */
  job: string;
  path: string;
  fileSize: number;
  version: number;
  /** Keys in the file, across every database it holds. */
  keys: number;
  databases: RdbDatabase[];
  types: RdbTypeCount[];
  expiry: RdbExpiry;
  /** Values the reader could not decode; these are not restored. */
  unsupported: RdbUnsupported[];
  /** Set when the walk stopped early, with the reader's reason. */
  incomplete: string | null;
  /** Databases the destination numbers; a wider file is refused up front. */
  targetDatabases: number;
  /** The destination's Redis version, when the connection reported one. */
  targetVersion: string | null;
  /** Keys whose type code the destination's reader predates: written as a
   *  payload they can only be refused, so only a rebuild can carry them. */
  rebuildKeys: number;
  /** Those keys, by type code, heaviest first. */
  rebuildCodes: RdbRestoreCode[];
}

/** One type code past the destination's reader, and whether a rebuild can decode
 *  it either. */
export interface RdbRestoreCode {
  code: number;
  keys: number;
  keyType: KeyType;
  encoding: string;
  rebuildable: boolean;
}

/* ----------------------------------------------------------------------------
 * Live keyspace analysis. The same figures the offline report draws, read from
 * a running server one cursor window at a time.
 * -------------------------------------------------------------------------- */

/** One type's share of the keyspace, as the sweep has seen it so far. */
export interface AnalysisTypeBucket {
  keyType: KeyType;
  keys: number;
  /** Value bytes; 0 when the server would not answer `MEMORY USAGE`. */
  bytes: number;
}

/** One of the heaviest keys a window kept. */
export interface AnalysisKeyView {
  db: number;
  key: string;
  keyType: KeyType;
  bytes: number;
  /** `-1` when the key never expires. */
  ttlMs: number;
}

/** One cursor window of the sweep, as the backend answers it. */
export interface AnalysisWindow {
  db: number;
  /** 0 once this database's keyspace has been walked. */
  cursor: number;
  exhausted: boolean;
  scanned: number;
  /** Keys that were gone by the time they were asked about. */
  skipped: number;
  measured: boolean;
  bytes: number;
  types: AnalysisTypeBucket[];
  expiry: RdbExpiry;
  largest: AnalysisKeyView[];
}

/** One database the sweep has walked. */
export interface AnalysisDb {
  db: number;
  keys: number;
  expires: number;
  bytes: number;
}

/** Every window read so far, folded into one report. */
export interface AnalysisTotals {
  scanned: number;
  skipped: number;
  /** False once any window could not read byte figures. */
  measured: boolean;
  bytes: number;
  types: AnalysisTypeBucket[];
  expiry: RdbExpiry;
  largest: AnalysisKeyView[];
  databases: AnalysisDb[];
  elapsedMs: number;
}

/** How the panel asks the dump for keys. */
export interface RdbKeyQuery {
  db: number | null;
  search: string | null;
  keyType: KeyType | null;
  caseInsensitive: boolean;
  offset: number;
  limit: number;
}

/** One page of the indexed keys, with how many matched in all. */
export interface RdbKeyPage {
  items: RdbKey[];
  total: number;
  offset: number;
}

/** How the panel asks for one level of the key tree. */
export interface RdbTreeQuery {
  db: number;
  /** Parent prefix, already ending in the delimiter; empty for a database root. */
  prefix: string;
  /** What a key name is split on; empty lists the keys ungrouped. */
  delimiter: string;
  search: string | null;
  keyType: KeyType | null;
  caseInsensitive: boolean;
  offset: number;
  limit: number;
}

/** One row of a tree level: a folder, a key, or a name that is both. */
export interface RdbTreeNode {
  segment: string;
  /** Full prefix without the trailing delimiter; append the delimiter to expand. */
  prefix: string;
  /** Keys in this subtree, the one the prefix itself names included. */
  keyCount: number;
  isKey: boolean;
  keyType: KeyType | null;
  /** Serialized bytes across the subtree. */
  bytes: number;
  key: RdbKey | null;
}

/** One window of a tree level; `hasMore` asks for a load-more row. */
export interface RdbTreePage {
  nodes: RdbTreeNode[];
  hasMore: boolean;
  offset: number;
}

/** One key's value, paged the way the live inspector pages a value. */
export interface RdbValue {
  key: RdbKey;
  page: ValuePage;
  truncated: boolean;
}

/** What `rdb://progress` carries while a dump is being read. */
export interface RdbOpenProgress {
  bytes: number;
  total: number;
  keys: number;
}

/* ----------------------------------------------------------------------------
 * Cross-instance migration (M4-5). Keys are read from one live database and
 * written into another with DUMP/RESTORE, so every figure here comes from a
 * running or stopped walk between two connections.
 * -------------------------------------------------------------------------- */

/** Mirrors `rediscat_sdk::MigrationConflict`. */
export type MigrationConflict = 'skip' | 'replace' | 'suffix';

/** Mirrors `rediscat_sdk::MigrationMode` — how a key crosses the wire. */
export type MigrationMode = 'payload' | 'rebuild';

/** Mirrors `rediscat_sdk::MigrationFailure` — one key that did not arrive. */
export interface MigrationFailure {
  key: string;
  reason: string;
}

/** Mirrors `rediscat_sdk::MigrationRequest`. */
export interface MigrationRequest {
  sourceId: string;
  sourceDb: number;
  targetId: string;
  targetDb: number;
  pattern: string | null;
  conflict: MigrationConflict;
  mode: MigrationMode;
  keepTtl: boolean;
  keysPerSecond: number;
  verify: boolean;
  limit: number | null;
  /** Move every database, each into the database of the same number. */
  allDbs: boolean;
  expectedKeys: number;
}

/** Mirrors `rediscat_sdk::MigrationEstimate` — what a run would cost. */
export interface MigrationEstimate {
  keys: number;
  bytes: number;
  occupied: number;
  sampled: number;
  sourceVersion: string;
  targetVersion: string;
}

/** Payload of `migrate://progress`, throttled on the Rust side. */
export interface MigrationProgressEvent {
  job: string;
  /** The task the run belongs to, echoed so a live row can be placed. */
  taskId: string | null;
  total: number;
  scanned: number;
  moved: number;
  skipped: number;
  failed: number;
  bytes: number;
  current: string;
  done: boolean;
  cancelled: boolean;
}

/** Payload of `migrate://settled`: one walk can do no more. */
export interface MigrationSettledEvent {
  job: string;
  taskId: string | null;
  total: number;
  scanned: number;
  moved: number;
  skipped: number;
  failed: number;
  bytes: number;
  conflicts: string[];
  failures: MigrationFailure[];
  failuresTruncated: boolean;
  done: boolean;
  cancelled: boolean;
  cursor: number;
  resumable: boolean;
  error: string | null;
}

/** Mirrors `rediscat_sdk::StartedMigration`. */
export interface StartedMigration {
  job: string;
  total: number;
}

/** Mirrors `rediscat_sdk::StoppedMigration` — a walk that left a cursor behind. */
export interface StoppedMigration {
  job: string;
  sourceId: string;
  sourceDb: number;
  targetId: string;
  targetDb: number;
  pattern: string | null;
  conflict: MigrationConflict;
  keepTtl: boolean;
  total: number;
  cursor: number;
}

/** Mirrors `rediscat_sdk::MigrateTask` — the saved definition of one walk. */
export interface MigrateTask {
  id: string;
  name: string;
  sourceId: string;
  sourceName: string;
  sourceDb: number;
  targetId: string;
  targetName: string;
  targetDb: number;
  pattern: string | null;
  conflict: MigrationConflict;
  mode: MigrationMode;
  keepTtl: boolean;
  keysPerSecond: number;
  verify: boolean;
  limit: number | null;
  /** Move every database, each into the database of the same number. */
  allDbs: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Mirrors `rediscat_sdk::RunStatus` — how one run ended. */
export type RunStatus = 'running' | 'done' | 'partial' | 'cancelled' | 'stopped' | 'error';

/** Mirrors `rediscat_sdk::MigrateRun` — one execution of a task. */
export interface MigrateRun {
  /** The migration job itself; progress and settlement name this id. */
  id: string;
  taskId: string;
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  total: number;
  scanned: number;
  moved: number;
  skipped: number;
  failed: number;
  bytes: number;
  cursor: number;
  resumedFrom: string | null;
  error: string | null;
  conflicts: string[];
  failures: MigrationFailure[];
  failuresTruncated: boolean;
}

/** Mirrors `rediscat_sdk::MigrateTaskView` — a task beside its newest run. */
export interface MigrateTaskView {
  task: MigrateTask;
  lastRun: MigrateRun | null;
  runCount: number;
}

/* ----------------------------------------------------------------------------
 * The task centre (M6). Every bulk write, export, import, restore and walk
 * writes one row here, and the row outlives the window that started it.
 * -------------------------------------------------------------------------- */

/** Mirrors `rediscat_sdk::JobKind` — what a job does, which its row names it by. */
export type JobKind =
  | 'delete'
  | 'ttl'
  | 'copy'
  | 'move'
  | 'rename'
  | 'export'
  | 'import'
  | 'restore'
  | 'migrate';

/** Mirrors `rediscat_sdk::JobStatus` — how far a job has got. */
export type JobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/** Mirrors `rediscat_sdk::JobRecord` — one job as a list or a detail reads it. */
export interface JobRecord {
  /** Progress and settlement name this id. */
  id: string;
  kind: JobKind;
  /** The caller's own name for it; empty when the kind and count say enough. */
  title: string;
  conn: string;
  db: number;
  /** Where the keys went, for the kinds that move them. */
  targetConn: string | null;
  targetDb: number | null;
  status: JobStatus;
  total: number;
  done: number;
  affected: number;
  failed: number;
  /** Payload bytes carried through this process; zero means none on the wire. */
  bytes: number;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  error: string | null;
  /** What it was aimed at in the caller's terms — a file, the glob it swept. */
  detail: string | null;
  /** Names the destination was left holding. */
  conflicts: string[];
  failures: MigrationFailure[];
  failuresTruncated: boolean;
  /** Whether a stopped job can be taken up where it left off. */
  resumable: boolean;
}

/**
 * A run the window drove itself, handed in once it can do no more. A folder
 * delete is chunked over single-key writes rather than kept by a backend job,
 * so there is no row to poll: the account arrives whole, already settled.
 */
/** Mirrors `rediscat_sdk::JobStart`: a run the window drives itself, listed from
 *  its first key so the task centre holds it while it works. */
export interface JobStart {
  kind: JobKind;
  /** The caller's own name for the run, as the list will show it. */
  title: string;
  conn: string;
  db: number;
  total: number;
  startedAt: number;
  /** What it is about to sweep, in the caller's terms. */
  detail: string | null;
}

export interface JobNote {
  /** The row this run opened, when it was listed as it began. */
  id?: string | null;
  kind: JobKind;
  /** The caller's own name for the run, as the list will show it. */
  title: string;
  conn: string;
  db: number;
  total: number;
  done: number;
  affected: number;
  status: JobStatus;
  startedAt: number;
  finishedAt: number;
  error: string | null;
  /** What it swept, in the caller's terms. */
  detail: string | null;
}

/** Mirrors `rediscat_sdk::JobsQuery`: an empty list is no filter on that dimension. */
export interface JobsQuery {
  kinds: JobKind[];
  statuses: JobStatus[];
  conns: string[];
  limit: number;
  offset: number;
}

/** Mirrors `rediscat_sdk::JobCounts`. */
export interface JobCounts {
  running: number;
  queued: number;
  /** Ended badly, including the ones a restart interrupted. */
  failed: number;
}

export function emptyProfile(): ConnectionProfile {
  return {
    id: NIL_UUID,
    name: '',
    group: null,
    host: '127.0.0.1',
    port: 6379,
    endpoint: 'tcp',
    socketPath: null,
    username: null,
    db: 0,
    mode: 'standalone',
    sentinelMaster: null,
    tls: {
      enabled: false,
      caCertPath: null,
      clientCertPath: null,
      clientKeyPath: null,
      insecure: false,
    },
    ssh: {
      enabled: false,
      host: '',
      port: 22,
      username: '',
      privateKeyPath: null,
      hasPassword: false,
    },
    readOnly: false,
    keyDelimiter: ':',
    color: null,
    connectTimeoutMs: 60000,
    execTimeoutMs: 0,
    defaultKeyPattern: '*',
    scanBatchSize: 10000,
    hasPassword: false,
    rememberPassword: true,
    dbAliases: {},
    defaultKeyView: 'tree',
    dbFilterMode: 'all',
    dbFilterList: [],
    dbNavMode: 'list',
    redactRules: [],
    createdAt: 0,
    updatedAt: 0,
  };
}
