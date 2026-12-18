import { invoke } from '@tauri-apps/api/core';

import i18n from '../i18n';

import type {
  AclUser,
  AclUserDraft,
  AnalysisWindow,
  AppInfo,
  BulkAction,
  BulkSelection,
  BulkStarted,
  ClientInfo,
  ClusterTopology,
  CodecDecodeResponse,
  CommandResult,
  ConnectionGroup,
  ConnectionProfile,
  ConnectionRuntime,
  CustomDecoder,
  DbSize,
  FavoriteCommand,
  GeoRow,
  ImportPlan,
  ImportPolicy,
  ImportTtlMode,
  IndexProgress,
  IpcError,
  JobCounts,
  JobNote,
  JobRecord,
  JobStart,
  JobsQuery,
  KeyCopyResult,
  KeyExportRequest,
  KeyPage,
  KeyQuery,
  KeyRenamePair,
  KeyRenameResult,
  KeySearchPage,
  KeySlotInfo,
  KeysUnderResult,
  SavedKey,
  KeyType,
  LicenseCheckOutcome,
  LicenseInfo,
  MetricSample,
  MigrateRun,
  MigrateTask,
  MigrateTaskView,
  MigrationEstimate,
  MigrationMode,
  MigrationRequest,
  StartedMigration,
  StoppedMigration,
  KeyVersionRecord,
  KeyVersionSettings,
  OperationPage,
  OperationQuery,
  PickedTextFile,
  PingResult,
  PubSubOverview,
  PubSubSubscription,
  RdbKeyPage,
  RdbKeyQuery,
  RdbReport,
  RdbRestorePlan,
  RdbTreePage,
  RdbTreeQuery,
  RdbValue,
  RenameManyResult,
  ReshardPlan,
  ReshardStep,
  SaveConnectionInput,
  SecretBundle,
  SentinelMaster,
  SentinelTopology,
  ServerStatus,
  SlowlogEntry,
  SshHostKey,
  SshProbeInput,
  SshTrustInput,
  StreamConsumerInfo,
  StreamGroupInfo,
  StreamPendingEntry,
  StartedJob,
  TestConnectionInput,
  TextExportRequest,
  TreeFilter,
  TreePage,
  UnsealedSecretBundle,
  ValueEnvelope,
  ValueFilter,
  ValueWriteOp,
  XlsxRequest,
} from './types';

export const api = {
  appInfo: () => invoke<AppInfo>('app_info'),
  licenseStatus: () => invoke<LicenseInfo>('license_status'),
  licenseDevice: () => invoke<string>('license_device'),
  licenseActivate: (code: string) => invoke<LicenseInfo>('license_activate', { code }),
  licenseDeactivate: () => invoke<LicenseInfo>('license_deactivate'),
  licenseCheck: () => invoke<LicenseCheckOutcome>('license_check'),
  listConnections: () => invoke<ConnectionProfile[]>('connection_list'),
  saveConnection: (input: SaveConnectionInput) =>
    invoke<ConnectionProfile>('connection_save', { input }),
  deleteConnection: (id: string) => invoke<boolean>('connection_delete', { id }),
  /**
   * Seals the remembered secrets of these connections for an export file. One
   * bundle per id, in that order; an empty bundle means there was nothing this
   * machine could seal.
   */
  exportSecrets: (ids: string[]) => invoke<SecretBundle[]>('connection_export_secrets', { ids }),
  /** Opens the sealed secrets an imported file carries, in the same order. */
  unsealSecrets: (inputs: SecretBundle[]) =>
    invoke<UnsealedSecretBundle[]>('connection_unseal_secrets', { inputs }),
  testConnection: (input: TestConnectionInput) =>
    invoke<PingResult>('connection_test', { input }),
  /**
   * A typed password or SSH secret is kept for the live session only and is
   * never written to disk.
   */
  connect: (id: string, password?: string, sshSecret?: string) =>
    invoke<ConnectionRuntime>('connection_connect', { id, password, sshSecret }),
  disconnect: (id: string) => invoke<boolean>('connection_disconnect', { id }),
  /**
   * Opens one connection in a window of its own, landing on `view`. The Rust
   * side builds the window and hands it the same connection id in its URL.
   */
  openConnectionWindow: (id: string, view: string) =>
    invoke<void>('window_open_connection', { id, view }),
  /**
   * Opens one sub-page of a connection in a window of its own. The page and the
   * database it was showing both travel in the window's URL.
   */
  openViewWindow: (id: string, view: string, db: number) =>
    invoke<void>('window_open_view', { id, view, db }),
  /**
   * Opens one key in a window of its own. The Rust side builds the window and
   * hands it the connection, the database and the key in its URL.
   */
  openKeyWindow: (id: string, db: number, key: string) =>
    invoke<void>('window_open_key', { id, db, key }),
  /**
   * Opens one row of one key in a window of its own. The row is named the way
   * the grid that owns it names it, and the page it sat on travels with it: the
   * window fetches that same window of the collection and shows the row alone.
   */
  openRowWindow: (
    id: string,
    db: number,
    key: string,
    kind: string,
    address: string,
    offset: number,
  ) => invoke<void>('window_open_row', { id, db, key, row: { kind, address, offset } }),
  connectionStatus: (id: string) => invoke<ConnectionRuntime | null>('connection_status', { id }),
  serverInfo: (id: string) => invoke<ServerStatus>('connection_server_info', { id }),
  /**
   * The cluster's own account of itself. Read from `CLUSTER INFO` / `CLUSTER
   * NODES`, so a degraded or half-reslotted cluster reports what it really is.
   */
  clusterTopology: (id: string) => invoke<ClusterTopology>('cluster_topology', { id }),
  /** Which master answers for one key, asked of the server. */
  clusterKeySlot: (id: string, key: string) => invoke<KeySlotInfo>('cluster_key_slot', { id, key }),
  /**
   * What a reshard would move, read before anything is written: the highest
   * slots the source owns and how many keys each of them holds.
   */
  clusterReshardPlan: (id: string, source: string, target: string, slots: number) =>
    invoke<ReshardPlan>('cluster_reshard_plan', { id, source, target, slots }),
  /** Moves one batch of one slot; calling it again continues where it stopped. */
  clusterReshardStep: (id: string, source: string, target: string, slot: number) =>
    invoke<ReshardStep>('cluster_reshard_step', { id, source, target, slot }),
  /**
   * Promotes one replica and answers with the topology read right after. The
   * promotion itself is settled across the cluster a moment later.
   */
  clusterFailover: (id: string, address: string, force: boolean) =>
    invoke<ClusterTopology>('cluster_failover', { id, address, force }),
  /**
   * The groups a sentinel watches, asked from a form that does not know a name
   * yet. `SENTINEL MASTERS` is answered by the sentinel itself, so this is the
   * one question available while the master name is still being filled in.
   */
  sentinelGroups: (input: TestConnectionInput) =>
    invoke<SentinelMaster[]>('sentinel_groups', { input }),
  /**
   * What a sentinel believes about the master this connection resolved to.
   * Asked of a sentinel, not of the master — a master knows nothing about who
   * watches it — so this opens its own short-lived link to the profile's sentinel.
   */
  sentinelTopology: (id: string) => invoke<SentinelTopology>('sentinel_topology', { id }),
  /**
   * Asks a sentinel to fail over now. The answer is the topology read right
   * after the request; the other sentinels settle a moment later.
   */
  sentinelFailover: (id: string) => invoke<SentinelTopology>('sentinel_failover', { id }),
  /**
   * Makes the sentinel forget and rediscover the master it watches. Answers
   * how many masters were reset.
   */
  sentinelReset: (id: string) => invoke<number>('sentinel_reset', { id }),
  /**
   * The key the bastion presents, read without logging in, so the user can
   * compare it with what the host's operator published.
   */
  sshHostKey: (input: SshProbeInput) => invoke<SshHostKey>('ssh_host_key', { input }),
  /** Records the fingerprint the user confirmed in this machine's `known_hosts`. */
  sshTrustHostKey: (input: SshTrustInput) =>
    invoke<SshHostKey>('ssh_trust_host_key', { input }),
  /**
   * Takes one `INFO` reading and returns the history it joined, oldest first.
   * The caller sets the pace: nothing samples a connection nobody is watching.
   */
  metricsSample: (id: string) => invoke<MetricSample[]>('metrics_sample', { id }),
  /**
   * One cursor window of the live keyspace analysis. The caller drives the
   * sweep, so it decides how much of the keyspace is worth reading and when to
   * stop — nothing keeps scanning on the server behind a closed page.
   */
  analysisScan: (id: string, db: number, cursor: number, count?: number) =>
    invoke<AnalysisWindow>('analysis_scan', { id, db, cursor, count }),
  activeConnections: () => invoke<ConnectionRuntime[]>('connection_active'),
  listGroups: () => invoke<ConnectionGroup[]>('group_list'),
  createGroup: (input: { name: string; parentId: string | null }) =>
    invoke<ConnectionGroup>('group_create', { input }),
  renameGroup: (id: string, name: string) => invoke<boolean>('group_rename', { id, name }),
  moveGroup: (id: string, parentId: string | null) =>
    invoke<boolean>('group_move', { id, parentId }),
  deleteGroup: (id: string) => invoke<boolean>('group_delete', { id }),
  setConnectionGroup: (id: string, groupId: string | null) =>
    invoke<boolean>('connection_set_group', { id, groupId }),
  listDecoders: () => invoke<CustomDecoder[]>('decoder_list'),
  upsertDecoder: (decoder: CustomDecoder) =>
    invoke<CustomDecoder>('decoder_upsert', { decoder }),
  deleteDecoder: (id: string) => invoke<boolean>('decoder_delete', { id }),
  codecDecodeMany: (decoder: string, itemsB64: string[]) =>
    invoke<CodecDecodeResponse>('codec_decode_many', { decoder, itemsB64 }),
  /**
   * The inverse of the line above: edited text packed back into the decoder's
   * own bytes, base64-encoded for the trip. It is what lets a decoded value be
   * saved without replacing it with its readable form.
   */
  codecEncode: (decoder: string, text: string) =>
    invoke<string>('codec_encode', { decoder, text }),
  keyspaceScan: (id: string, db: number, limit?: number) =>
    invoke<IndexProgress>('keyspace_scan', { id, db, limit }),
  keyspaceScanMore: (id: string, db: number, limit?: number) =>
    invoke<IndexProgress>('keyspace_scan_more', { id, db, limit }),
  keyspaceScanAll: (id: string, db: number) =>
    invoke<IndexProgress>('keyspace_scan_all', { id, db }),
  keyspaceDbSizes: (id: string) => invoke<DbSize[]>('keyspace_db_sizes', { id }),
  keyspaceCancel: (id: string, db: number) => invoke<boolean>('keyspace_cancel', { id, db }),
  keyspaceStatus: (id: string, db: number) =>
    invoke<IndexProgress | null>('keyspace_status', { id, db }),
  keyspaceList: (id: string, db: number, query: KeyQuery) =>
    invoke<KeyPage>('keyspace_list', { id, db, query }),
  keyspaceTree: (
    id: string,
    db: number,
    prefix: string,
    delimiter: string,
    offset?: number,
    limit?: number,
    /** Narrows every level to the keys this term keeps, and reports the count. */
    filter?: TreeFilter,
  ) => invoke<TreePage>('keyspace_tree', { id, db, prefix, delimiter, offset, limit, filter }),
  keyspaceKeysUnder: (
    id: string,
    db: number,
    prefix: string,
    /** A bound of the caller's own; without one the whole subtree is returned. */
    hardCap?: number,
    filter?: TreeFilter,
  ) => invoke<KeysUnderResult>('keyspace_keys_under', { id, db, prefix, hardCap, filter }),
  keyspaceSearch: (
    id: string,
    db: number,
    pattern: string,
    keyType: KeyType | null,
    cursor: number,
    batch?: number,
    exact?: boolean,
    /** `pattern` is a complete Redis glob (the filter row's MATCH mode). */
    glob?: boolean,
  ) =>
    invoke<KeySearchPage>('keyspace_search', {
      id,
      db,
      pattern,
      keyType,
      cursor,
      batch,
      exact: Boolean(exact),
      glob: Boolean(glob),
    }),
  keyspaceFlush: (id: string, db: number) => invoke<void>('keyspace_flush', { id, db }),
  /**
   * One typed window of a value. Without a filter the call keeps its original
   * five arguments; with one, empty stream ids become `null` for the Rust
   * `Option<String>` fields while the numeric bounds travel unchanged.
   */
  keyspaceValue: (
    id: string,
    db: number,
    key: string,
    cursor = 0,
    offset = 0,
    filter?: ValueFilter,
  ) => {
    if (!filter) {
      return invoke<ValueEnvelope>('keyspace_value', { id, db, key, cursor, offset });
    }
    return invoke<ValueEnvelope>('keyspace_value', {
      id,
      db,
      key,
      cursor,
      offset,
      filter: {
        ...filter,
        stream: {
          ...filter.stream,
          fromId: filter.stream.fromId || null,
          toId: filter.stream.toId || null,
        },
      },
    });
  },
  valueWrite: (id: string, db: number, op: ValueWriteOp) =>
    invoke<ValueEnvelope>('value_write', { id, db, op }),
  /**
   * Positions for the given members of a sorted set, decoded on demand by the
   * geo view. `reference` adds a distance reading from one member to the rest.
   */
  geoRows: (id: string, db: number, key: string, members: string[], reference?: string) =>
    invoke<GeoRow[]>('value_geo_list', { id, db, key, members, reference }),
  keyDelete: (id: string, db: number, key: string) => invoke<boolean>('key_delete', { id, db, key }),
  keyRename: (id: string, db: number, from: string, to: string) =>
    invoke<KeyRenameResult>('key_rename', { id, db, from, to }),
  keyCopy: (id: string, db: number, from: string, to: string) =>
    invoke<KeyCopyResult>('key_copy', { id, db, from, to }),
  keyRenameMany: (id: string, db: number, pairs: KeyRenamePair[]) =>
    invoke<RenameManyResult>('key_rename_many', { id, db, pairs }),
  keySetTtl: (id: string, db: number, key: string, ttlMs: number | null) =>
    invoke<number>('key_set_ttl', { id, db, key, ttlMs }),
  /**
   * Raise the native open panel for the create-key dialog's "import data".
   * Nothing is written: the file only becomes a draft, and a null answer is a
   * panel the user dismissed.
   */
  filePickText: (filterLabel: string, extensions: string[]) =>
    invoke<PickedTextFile | null>('file_pick_text', { filterLabel, extensions }),
  /**
   * Raise the native open panel and return only the chosen path — the `...`
   * button beside a decoder's program field, which points it at a script without
   * reading it. A dismissed panel answers null.
   */
  filePickPath: () => invoke<string | null>('file_pick_path'),
  consoleExec: (id: string, db: number, input: string) =>
    invoke<CommandResult>('console_exec', { id, db, input }),
  /**
   * Pub/Sub. Subscribing opens a dedicated socket behind the live session, so
   * these return everything the connection now hears — the list the UI shows.
   */
  pubsubSubscribe: (id: string, subscription: PubSubSubscription) =>
    invoke<PubSubSubscription[]>('pubsub_subscribe', { id, subscription }),
  pubsubUnsubscribe: (id: string, subscription: PubSubSubscription) =>
    invoke<PubSubSubscription[]>('pubsub_unsubscribe', { id, subscription }),
  pubsubSubscriptions: (id: string) =>
    invoke<PubSubSubscription[]>('pubsub_subscriptions', { id }),
  /** Returns how many clients the server counted as receivers. */
  pubsubPublish: (id: string, channel: string, message: string) =>
    invoke<number>('pubsub_publish', { id, channel, message }),
  pubsubOverview: (id: string, pattern?: string) =>
    invoke<PubSubOverview>('pubsub_overview', { id, pattern }),
  /**
   * MONITOR. Lines arrive batched on a channel rather than one invoke at a
   * time, because a busy server outruns a webview. Starting again hands the
   * stream to whoever asked last, so the caller never has to handle "already
   * running".
   */
  monitorStart: (id: string) => invoke<void>('monitor_start', { id }),
  monitorPause: (id: string) => invoke<boolean>('monitor_pause', { id }),
  monitorResume: (id: string) => invoke<boolean>('monitor_resume', { id }),
  /** Whether a socket was open to close. */
  monitorStop: (id: string) => invoke<boolean>('monitor_stop', { id }),
  monitorRunning: (id: string) => invoke<boolean>('monitor_running', { id }),
  slowlogList: (id: string) => invoke<SlowlogEntry[]>('server_slowlog_list', { id }),
  slowlogReset: (id: string) => invoke<void>('server_slowlog_reset', { id }),
  clientsList: (id: string) => invoke<ClientInfo[]>('server_clients_list', { id }),
  clientKill: (id: string, clientId: string) =>
    invoke<void>('server_client_kill', { id, clientId }),
  /**
   * One round trip, for a page that has to know a session is still alive before
   * asking it for something large: `PING` answers the question `INFO` would
   * only answer by timing out.
   */
  ping: (id: string) => invoke<number>('server_ping', { id }),
  /**
   * The whole of `INFO`, verbatim: every section the server reports, in the
   * order it printed them. Read rather than re-encoded, so the comparison page
   * can either sort it into sections or diff two answers line by line.
   */
  infoText: (id: string) => invoke<string>('server_info_text', { id }),
  /** Every account the server knows, with its rules sorted into fields. */
  aclUsers: (id: string) => invoke<AclUser[]>('acl_users', { id }),
  /** Writes one account whole; a name nobody has yet creates it. */
  aclSaveUser: (id: string, draft: AclUserDraft) =>
    invoke<void>('acl_save_user', { id, draft }),
  aclDeleteUser: (id: string, name: string) => invoke<void>('acl_delete_user', { id, name }),
  /** The account this connection authenticated as, for the panel's marker. */
  aclWhoami: (id: string) => invoke<string>('acl_whoami', { id }),
  aclCategories: (id: string) => invoke<string[]>('acl_categories', { id }),
  aclGenpass: (id: string) => invoke<string>('acl_genpass', { id }),
  /** Blocks the server until the snapshot is on disk; the UI arms it. */
  serverSave: (id: string) => invoke<void>('server_save', { id }),
  bgsave: (id: string) => invoke<void>('server_bgsave', { id }),
  bgrewriteaof: (id: string) => invoke<void>('server_bgrewriteaof', { id }),
  /**
   * Where `SAVE`/`BGSAVE` will write: `dir` + `dbfilename`, the two settings
   * `INFO` never reports. `null` when the server refused `CONFIG GET`.
   */
  snapshotPath: (id: string) => invoke<string | null>('server_snapshot_path', { id }),
  // Stream consumer groups (keyed to one stream + database).
  streamGroups: (id: string, db: number, key: string) =>
    invoke<StreamGroupInfo[]>('stream_groups', { id, db, key }),
  streamConsumers: (id: string, db: number, key: string, group: string) =>
    invoke<StreamConsumerInfo[]>('stream_consumers', { id, db, key, group }),
  streamPending: (id: string, db: number, key: string, group: string) =>
    invoke<StreamPendingEntry[]>('stream_pending', { id, db, key, group }),
  streamGroupCreate: (
    id: string,
    db: number,
    key: string,
    group: string,
    startId: string,
    mkstream: boolean,
  ) => invoke<void>('stream_group_create', { id, db, key, group, startId, mkstream }),
  streamGroupDestroy: (id: string, db: number, key: string, group: string) =>
    invoke<void>('stream_group_destroy', { id, db, key, group }),
  streamCreateConsumer: (id: string, db: number, key: string, group: string, consumer: string) =>
    invoke<void>('stream_create_consumer', { id, db, key, group, consumer }),
  streamDeleteConsumer: (id: string, db: number, key: string, group: string, consumer: string) =>
    invoke<void>('stream_delete_consumer', { id, db, key, group, consumer }),
  streamGroupSetId: (id: string, db: number, key: string, group: string, startId: string) =>
    invoke<void>('stream_group_set_id', { id, db, key, group, startId }),
  streamAck: (id: string, db: number, key: string, group: string, ids: string[]) =>
    invoke<number>('stream_ack', { id, db, key, group, ids }),
  streamAutoClaim: (
    id: string,
    db: number,
    key: string,
    group: string,
    consumer: string,
    minIdleMs: number,
  ) => invoke<number>('stream_autoclaim', { id, db, key, group, consumer, minIdleMs }),
  keyDeleteMany: (id: string, db: number, keys: string[]) =>
    invoke<number>('key_delete_many', { id, db, keys }),
  /**
   * Hand a bulk delete or expiry over as one job. The loop runs in the backend
   * and reports through `bulk://progress` / `bulk://settled`, so a selection of
   * a million names costs the window one call instead of a chunk per slice.
   *
   * `quiet` asks for the tally alone: no progress events, and steps four times
   * wider, so the same keys cost a quarter of the round trips.
   */
  bulkStart: (
    id: string,
    db: number,
    action: BulkAction,
    selection: BulkSelection,
    quiet = false,
  ) => invoke<BulkStarted>('bulk_start', { id, db, action, selection, quiet }),
  /** Asks a running bulk job to stop between two slices. */
  bulkCancel: (job: string) => invoke<boolean>('bulk_cancel', { job }),
  /**
   * Carry a ticked selection into another database, on this connection or on
   * another one. Only a copy: a move would have to take each key off the
   * source once the destination accepted it, so a run stopped halfway would
   * leave the two sides disagreeing about where those keys live.
   *
   * The backend picks the road itself — `COPY` inside one server, `DUMP` /
   * `RESTORE` or a mode-driven rebuild between two — and opens both ends
   * before the job is registered, so an unreachable connection fails the call
   * rather than half-running. Progress arrives as `bulk://progress` and the
   * last word as `bulk://settled`, the same events a bulk delete reports
   * through, which is what lets one meter serve both.
   */
  keysCopyAcross: (
    id: string,
    db: number,
    target: string,
    targetDb: number,
    keys: string[],
    replace: boolean,
    mode: MigrationMode = 'payload',
  ) =>
    invoke<BulkStarted>('keys_copy_across', { id, db, target, targetDb, keys, replace, mode }),
  /**
   * Carry a ticked selection into another database of the same connection, and
   * take the originals away as they land. The server duplicates each value
   * inside itself, so neither the window nor this process ever holds it.
   *
   * Like a copy, the work is one job: progress arrives as `bulk://progress` and
   * the last word as `bulk://settled`. A stop leaves what already landed moved
   * and the rest where it was.
   */
  keysMoveToDb: (id: string, db: number, targetDb: number, keys: string[], replace: boolean) =>
    invoke<BulkStarted>('keys_move_to_db', { id, db, targetDb, keys, replace }),
  keySetTtlMany: (id: string, db: number, keys: string[], ttlMs: number | null) =>
    invoke<number>('key_set_ttl_many', { id, db, keys, ttlMs }),
  /** Type histogram over a selection: `{ string: 1200, hash: 30, ... }`. */
  keysTypeCounts: (id: string, db: number, keys: string[]) =>
    invoke<Record<string, number>>('keys_type_counts', { id, db, keys }),
  historyQuery: (query: OperationQuery) => invoke<OperationPage>('history_query', { query }),
  historyDelete: (ids: string[]) => invoke<number>('history_delete', { ids }),
  historyClear: (connId?: string | null) => invoke<number>('history_clear', { connId }),
  keyVersionSettingsGet: () => invoke<KeyVersionSettings>('key_version_settings_get'),
  keyVersionSettingsSet: (settings: KeyVersionSettings) =>
    invoke<KeyVersionSettings>('key_version_settings_set', { settings }),
  /** Locally saved snapshots for one key, newest first. */
  keyVersionList: (id: string, db: number, key: string, limit?: number) =>
    invoke<KeyVersionRecord[]>('key_version_list', { id, db, key, limit }),
  /** Set the operator's note on one saved version. */
  keyVersionSetNote: (id: string, db: number, versionId: string, note: string) =>
    invoke<KeyVersionRecord>('key_version_set_note', { id, db, versionId, note }),
  keyVersionClear: (id: string, db: number, key: string) =>
    invoke<number>('key_version_clear', { id, db, key }),
  /** Decode one snapshot with the same page reader the offline dump browser uses. */
  keyVersionDetail: (id: string, db: number, versionId: string, start = 0, limit = 0) =>
    invoke<RdbValue>('key_version_detail', { id, db, versionId, start, limit }),
  keyVersionRestore: (id: string, db: number, versionId: string) =>
    invoke<ValueEnvelope>('key_version_restore', { id, db, versionId }),
  /** Console favourites are kept per connection in the app database. */
  favoriteList: (id: string) => invoke<FavoriteCommand[]>('favorite_list', { id }),
  favoriteTrashList: (id: string) => invoke<FavoriteCommand[]>('favorite_trash_list', { id }),
  sharedFavoriteList: () => invoke<FavoriteCommand[]>('shared_favorite_list'),
  sharedFavoriteTrashList: () => invoke<FavoriteCommand[]>('shared_favorite_trash_list'),
  sharedFavoriteAdd: (title: string, command: string) =>
    invoke<FavoriteCommand>('shared_favorite_add', { title, command }),
  sharedFavoriteUpdate: (sharedId: string, title: string, command: string) =>
    invoke<FavoriteCommand>('shared_favorite_update', { sharedId, title, command }),
  sharedFavoriteTrash: (sharedId: string) =>
    invoke<void>('shared_favorite_trash', { sharedId }),
  sharedFavoriteRestore: (sharedId: string) =>
    invoke<void>('shared_favorite_restore', { sharedId }),
  sharedFavoritePurge: (sharedId: string) =>
    invoke<void>('shared_favorite_purge', { sharedId }),
  sharedFavoriteTrashClear: () => invoke<number>('shared_favorite_trash_clear'),
  favoriteAdd: (id: string, title: string, command: string) =>
    invoke<FavoriteCommand>('favorite_add', { id, title, command }),
  favoriteUpdate: (id: string, favoriteId: string, title: string, command: string) =>
    invoke<FavoriteCommand>('favorite_update', { id, favoriteId, title, command }),
  favoriteTrash: (id: string, favoriteId: string) =>
    invoke<void>('favorite_trash', { id, favoriteId }),
  favoriteRestore: (id: string, favoriteId: string) =>
    invoke<void>('favorite_restore', { id, favoriteId }),
  favoritePurge: (id: string, favoriteId: string) =>
    invoke<void>('favorite_purge', { id, favoriteId }),
  favoriteTrashClear: (id: string) => invoke<number>('favorite_trash_clear', { id }),
  /** Key favourites and visit history live in the app database. */
  keyFavoriteList: (id: string) => invoke<SavedKey[]>('key_favorite_list', { id }),
  keyFavoriteAdd: (id: string, db: number, key: string, keyType?: string) =>
    invoke<void>('key_favorite_add', { id, db, key, keyType }),
  keyFavoriteRemove: (id: string, db: number, key: string) =>
    invoke<void>('key_favorite_remove', { id, db, key }),
  keyHistoryList: (id: string) => invoke<SavedKey[]>('key_history_list', { id }),
  keyHistoryRecord: (id: string, db: number, key: string, keyType?: string) =>
    invoke<void>('key_history_record', { id, db, key, keyType }),
  keyHistoryRemove: (id: string, db: number, key: string) =>
    invoke<void>('key_history_remove', { id, db, key }),
  keyFavoriteClear: (id: string, db: number) =>
    invoke<void>('key_favorite_clear', { id, db }),
  keyHistoryClear: (id: string, db: number) => invoke<void>('key_history_clear', { id, db }),
  /**
   * The task centre reads the backend's own records rather than a copy kept on
   * screen: every job writes one row when it starts and its last word over that
   * row when it settles.
   */
  jobList: (query: JobsQuery) => invoke<JobRecord[]>('job_list', { query }),
  jobGet: (id: string) => invoke<JobRecord | null>('job_get', { id }),
  jobCounts: () => invoke<JobCounts>('job_counts'),
  /** Stops whichever kind of work holds the id; false means it already ended. */
  jobCancel: (id: string) => invoke<boolean>('job_cancel', { id }),
  /** Drops a settled row from the list; its run stays where it was written. */
  jobDismiss: (id: string) => invoke<boolean>('job_dismiss', { id }),
  /** Lists a run the window drives itself from its first key; the id it answers
   *  is what its progress and its account are written under. */
  jobOpen: (start: JobStart) => invoke<string>('job_open', { start }),
  /** Where such a run has got to, written while it works. */
  jobProgress: (id: string, done: number, affected: number, total: number) =>
    invoke<void>('job_progress', { id, done, affected, total }),
  /** Writes the account of a run the window drove itself, in its last state. */
  jobNote: (note: JobNote) => invoke<string>('job_note', { note }),
  /**
   * Both give the content to the native save panel and take back where it went;
   * a null path is a panel the user dismissed, not a failure.
   */
  exportXlsx: (request: XlsxRequest) => invoke<string | null>('export_xlsx', { request }),
  exportJson: (request: TextExportRequest) => invoke<string | null>('export_json', { request }),
  exportMarkdown: (request: TextExportRequest) =>
    invoke<string | null>('export_markdown', { request }),
  /**
   * Key archives. The destination is usually settled by the dialog (see
   * `ExportInput.path`); a request without one raises the native save panel,
   * where a null answer means the panel was dismissed. After that the job runs
   * on its own and reports through `archive://progress` and `archive://settled`.
   */
  keyExportStart: (request: KeyExportRequest) =>
    invoke<StartedJob | null>('key_export_start', { request }),
  /** Where a fresh export would land: the Downloads folder plus the suggested name. */
  exportSuggestedPath: (defaultName: string) =>
    invoke<string>('export_suggested_path', { request: { defaultName } }),
  /** Folder an export writes into; null when the panel was dismissed. */
  pickExportFolder: (title: string) => invoke<string | null>('pick_export_folder', { title }),
  /** Show an exported file where it lies; a file that has gone opens its folder. */
  revealExport: (path: string) => invoke<void>('reveal_export', { path }),
  keyImportPlan: (id: string, db: number, filterLabel: string) =>
    invoke<ImportPlan | null>('key_import_plan', { id, db, filterLabel }),
  /** Hands the staged plan over to a restore job; answers the number of records. */
  keyImportRun: (
    job: string,
    policy: ImportPolicy,
    ttlMode: ImportTtlMode,
    ttlMs: number | null,
    continueOnError: boolean,
  ) => invoke<number>('key_import_run', { job, policy, ttlMode, ttlMs, continueOnError }),
  archiveCancel: (job: string) => invoke<boolean>('archive_cancel', { job }),
  /**
   * Offline RDB analysis. Opening raises the native open panel and reads the
   * file the person picks; a null answer is a panel they dismissed. Nothing
   * connects or starts a server, and the file is only ever read.
   */
  rdbOpen: (filterLabel: string) => invoke<RdbReport | null>('rdb_open', { filterLabel }),
  rdbKeys: (query: RdbKeyQuery) => invoke<RdbKeyPage>('rdb_keys', { query }),
  /**
   * One level of the key tree, folded on the delimiter. A level is paged like
   * the list, so a folder with a great many children arrives in windows.
   */
  rdbTree: (query: RdbTreeQuery) => invoke<RdbTreePage>('rdb_tree', { query }),
  /** `start` is an element index for collections and a byte offset for strings. */
  rdbValue: (offset: number, start: number, limit: number) =>
    invoke<RdbValue>('rdb_value', { offset, start, limit }),
  rdbExport: (format: string, filterLabel: string) =>
    invoke<string | null>('rdb_export', { request: { format, filterLabel } }),
  /** Drops the open dump and the bytes it held. */
  rdbClose: () => invoke<void>('rdb_close'),
  /**
   * A dump written back into a live server. The plan raises the native open
   * panel, analyses the file it reads and stages it under the returned job —
   * a null answer is a dismissed panel. The run writes it and reports on
   * `archive://progress` and `archive://settled`, like any other import.
   */
  rdbRestorePlan: (id: string, filterLabel: string) =>
    invoke<RdbRestorePlan | null>('rdb_restore_plan', { id, filterLabel }),
  rdbRestoreRun: (job: string, policy: ImportPolicy, mode: MigrationMode, flush: boolean) =>
    invoke<void>('rdb_restore_run', { job, policy, mode, flush }),
  /**
   * Cross-instance migration. A walk reads one live database and writes another
   * with DUMP/RESTORE, so it outlives the command that started it and reports on
   * `migrate://progress` and `migrate://settled`. The estimate is asked for
   * before anything moves; a stopped walk's cursor is kept so it can be taken up
   * again or withdrawn.
   *
   * A walk is made from a saved task: the start names the task and the count the
   * estimate promised, and every run is recorded under it.
   */
  migrateEstimate: (request: MigrationRequest) =>
    invoke<MigrationEstimate>('migrate_estimate', { request }),
  migrateStart: (taskId: string, expectedKeys: number) =>
    invoke<StartedMigration>('migrate_start', { taskId, expectedKeys }),
  migrateResume: (job: string) => invoke<StartedMigration>('migrate_resume', { job }),
  migrateStopped: () => invoke<StoppedMigration[]>('migrate_stopped'),
  migrateCancel: (job: string) => invoke<boolean>('migrate_cancel', { job }),
  migrateDiscard: (job: string) => invoke<boolean>('migrate_discard', { job }),
  migrateTasks: () => invoke<MigrateTaskView[]>('migrate_tasks'),
  migrateTaskSave: (task: MigrateTask) => invoke<MigrateTask>('migrate_task_save', { task }),
  migrateTaskDelete: (id: string) => invoke<boolean>('migrate_task_delete', { id }),
  migrateRuns: (taskId: string) => invoke<MigrateRun[]>('migrate_runs', { taskId }),
};

const ERROR_CODES = new Set<string>([
  'authFailed',
  'noPermission',
  'connectionRefused',
  'dnsFailed',
  'tlsError',
  'sshError',
  'sshHostKey',
  'timeout',
  'readOnly',
  'licenseRequired',
  'licenseActivationFailed',
  'unsupported',
  'notFound',
  'wrongType',
  'limitExceeded',
  'cancelled',
  'serverError',
  'invalidConfig',
  'internal',
]);

export function isIpcError(value: unknown): value is IpcError {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.message === 'string' && ERROR_CODES.has(String(candidate.code));
}

/**
 * Tauri rejects with the serialized payload itself, but a transport failure can
 * surface a plain string. Normalize both shapes for the UI.
 */
export function toIpcError(error: unknown): IpcError {
  if (isIpcError(error)) {
    // Edition refusals carry an English backend reason. Show the localized
    // wording everywhere instead, so no surface leaks backend text.
    if (error.code === 'licenseRequired') {
      return { ...error, message: i18n.t('errors.licenseRequired') };
    }
    return error;
  }
  if (error instanceof Error) {
    return { code: 'internal', message: error.message, detail: null, retryable: false };
  }
  if (typeof error === 'string') {
    return { code: 'internal', message: error, detail: null, retryable: false };
  }
  return {
    code: 'internal',
    message: 'Unexpected error',
    detail: safeStringify(error),
    retryable: false,
  };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
