import { newRuleId, type RedactRule } from './redact';
import { emptyProfile } from './types';
import type {
  ConnectionGroup,
  ConnectionMode,
  ConnectionProfile,
  DbFilterMode,
  DbNavMode,
  EndpointKind,
  KeyViewMode,
  SecretBundle,
  TlsConfig,
} from './types';

/** What the document says it holds; a reader turns away anything else. */
export const BUNDLE_KIND = 'connections';
export const BUNDLE_VERSION = 1;
/** Marks a secret sealed for a file. Plain text never carries it. */
export const BUNDLE_SECRET_PREFIX = 'cb1:';

/**
 * The SSH half of a connection as the file keeps it. The login password rides
 * along sealed — see `password` below — so an imported tunnel can connect
 * without asking for it again.
 */
export interface BundleSsh {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  privateKeyPath: string | null;
  /** The login password or key passphrase, sealed. `null` when none is kept. */
  password: string | null;
}

/** One connection, everything the dialog edits and nothing that is this copy's
 *  own: no id, no timestamps. */
export interface BundleConnection {
  name: string;
  endpoint: EndpointKind;
  host: string;
  port: number;
  socketPath: string | null;
  username: string | null;
  db: number;
  mode: ConnectionMode;
  sentinelMaster: string | null;
  tls: TlsConfig;
  ssh: BundleSsh;
  readOnly: boolean;
  keyDelimiter: string;
  color: string | null;
  connectTimeoutMs: number;
  execTimeoutMs: number;
  defaultKeyPattern: string;
  scanBatchSize: number;
  rememberPassword: boolean;
  /** The Redis password, sealed for the file. `null` when none is kept. */
  password: string | null;
  dbAliases: Record<string, string>;
  defaultKeyView: KeyViewMode;
  dbFilterMode: DbFilterMode;
  dbFilterList: number[];
  dbNavMode: DbNavMode;
  redactRules: RedactRule[];
}

/** A group in the file: its name, the groups under it, and its own connections,
 *  nested the way the rail nests them. */
export interface BundleGroup {
  name: string;
  groups: BundleGroup[];
  connections: BundleConnection[];
}

export interface ConnectionBundle {
  app: string;
  kind: string;
  version: number;
  exportedAt: string;
  /** Ungrouped connections: the ones the rail lists under its last heading. */
  connections: BundleConnection[];
  groups: BundleGroup[];
}

/** Why a document could not be read. The interface words each one. */
export type BundleRejection = 'notJson' | 'notBundle' | 'newerVersion' | 'empty';

export type BundleRead =
  | { ok: true; groups: BundleGroup[]; connections: BundleConnection[]; skipped: number }
  | { ok: false; reason: BundleRejection };

/**
 * The whole rail as one document: the group tree with each group's connections
 * under it, and the ungrouped ones beside the root groups. Sorted the way the
 * rail sorts, so the file reads in the same order as the window it came from.
 *
 * `sealed` holds the secrets already sealed for a file, by connection id: only
 * what the reader asked to remember is in there, and the document never holds
 * one in the clear.
 */
export function connectionBundle(
  profiles: ConnectionProfile[],
  groups: ConnectionGroup[],
  now: number = Date.now(),
  sealed: Map<string, SecretBundle> = new Map(),
): string {
  const known = new Set(groups.map((group) => group.id));
  const childGroups = new Map<string | null, ConnectionGroup[]>();
  for (const group of groups) {
    const parent = group.parentId && known.has(group.parentId) ? group.parentId : null;
    push(childGroups, parent, group);
  }
  const owned = new Map<string | null, ConnectionProfile[]>();
  for (const profile of profiles) {
    const owner = profile.group && known.has(profile.group) ? profile.group : null;
    push(owned, owner, profile);
  }

  const listed = (owner: string | null): BundleConnection[] =>
    (owned.get(owner) ?? []).map((profile) => toBundle(profile, sealed.get(profile.id)));
  const toGroup = (group: ConnectionGroup): BundleGroup => ({
    name: group.name,
    groups: rootsOf(childGroups, group.id).map(toGroup),
    connections: listed(group.id),
  });

  const bundle: ConnectionBundle = {
    app: 'rediscat',
    kind: BUNDLE_KIND,
    version: BUNDLE_VERSION,
    exportedAt: new Date(now).toISOString(),
    connections: listed(null),
    groups: rootsOf(childGroups, null).map(toGroup),
  };
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

/**
 * The document read back. Anything that is not the shape `connectionBundle`
 * writes is refused by name rather than guessed at, and one entry missing what
 * makes it reachable is dropped and counted — a single bad line should not cost
 * the rest of the file.
 */
export function readConnectionBundle(text: string): BundleRead {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'notJson' };
  }
  if (!isRecord(value) || value.kind !== BUNDLE_KIND || !Array.isArray(value.connections)) {
    return { ok: false, reason: 'notBundle' };
  }
  const version = whole(value.version, BUNDLE_VERSION, 1, Number.MAX_SAFE_INTEGER);
  if (version > BUNDLE_VERSION) {
    return { ok: false, reason: 'newerVersion' };
  }
  const tally: Tally = { skipped: 0 };
  const groups = readGroups(value.groups, tally);
  const connections = readConnections(value.connections, tally);
  if (countConnectionsIn(groups) + connections.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  return { ok: true, groups, connections, skipped: tally.skipped };
}

function toBundle(
  profile: ConnectionProfile,
  sealed: SecretBundle | undefined,
): BundleConnection {
  return {
    name: profile.name,
    endpoint: profile.endpoint,
    host: profile.host,
    port: profile.port,
    socketPath: profile.socketPath,
    username: profile.username,
    db: profile.db,
    mode: profile.mode,
    sentinelMaster: profile.sentinelMaster,
    tls: { ...profile.tls },
    ssh: {
      enabled: profile.ssh.enabled,
      host: profile.ssh.host,
      port: profile.ssh.port,
      username: profile.ssh.username,
      privateKeyPath: profile.ssh.privateKeyPath,
      password: sealed?.sshSecret ?? null,
    },
    readOnly: profile.readOnly,
    keyDelimiter: profile.keyDelimiter,
    color: profile.color,
    connectTimeoutMs: profile.connectTimeoutMs,
    execTimeoutMs: profile.execTimeoutMs,
    defaultKeyPattern: profile.defaultKeyPattern,
    scanBatchSize: profile.scanBatchSize,
    rememberPassword: profile.rememberPassword,
    password: sealed?.password ?? null,
    dbAliases: { ...profile.dbAliases },
    defaultKeyView: profile.defaultKeyView,
    dbFilterMode: profile.dbFilterMode,
    dbFilterList: [...profile.dbFilterList],
    dbNavMode: profile.dbNavMode ?? 'list',
    redactRules: profile.redactRules.map((rule) => ({ ...rule })),
  };
}

interface Tally {
  skipped: number;
}

function readGroups(value: unknown, tally: Tally): BundleGroup[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: BundleGroup[] = [];
  for (const entry of value) {
    const name = isRecord(entry) ? text(entry.name).trim() : '';
    if (!isRecord(entry) || !name) {
      tally.skipped += 1;
      continue;
    }
    out.push({
      name,
      groups: readGroups(entry.groups, tally),
      connections: readConnections(entry.connections, tally),
    });
  }
  return out;
}

function readConnections(value: unknown, tally: Tally): BundleConnection[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: BundleConnection[] = [];
  for (const entry of value) {
    const connection = readConnection(entry);
    if (connection) {
      out.push(connection);
    } else {
      tally.skipped += 1;
    }
  }
  return out;
}

function readConnection(value: unknown): BundleConnection | null {
  if (!isRecord(value)) {
    return null;
  }
  const base = emptyProfile();
  const name = text(value.name).trim();
  const endpoint: EndpointKind = value.endpoint === 'unix' ? 'unix' : 'tcp';
  const socketPath = trimmedOrNull(value.socketPath);
  const password = sealedText(value.password);
  const ssh = readSsh(value.ssh);
  // A socket with no path, or a connection with no name, is not something the
  // rail could show or open.
  if (!name || (endpoint === 'unix' && !socketPath)) {
    return null;
  }
  return {
    name,
    endpoint,
    host: text(value.host).trim() || base.host,
    port: whole(value.port, base.port, 1, 65535),
    socketPath,
    username: trimmedOrNull(value.username),
    db: whole(value.db, base.db, 0, 15),
    mode: oneOf<ConnectionMode>(value.mode, ['standalone', 'cluster', 'sentinel'], base.mode),
    sentinelMaster: trimmedOrNull(value.sentinelMaster),
    tls: readTls(value.tls),
    ssh,
    readOnly: value.readOnly === true,
    keyDelimiter: text(value.keyDelimiter) || base.keyDelimiter,
    color: hexOrNull(value.color),
    connectTimeoutMs: whole(value.connectTimeoutMs, base.connectTimeoutMs, 1_000, 600_000),
    execTimeoutMs: whole(value.execTimeoutMs, base.execTimeoutMs, 0, 3_600_000),
    defaultKeyPattern: text(value.defaultKeyPattern) || base.defaultKeyPattern,
    scanBatchSize: whole(value.scanBatchSize, base.scanBatchSize, 1, 1_000_000),
    // Remembering is only worth promising when a sealed copy arrived with it:
    // a file with no password cannot remember one.
    rememberPassword:
      value.rememberPassword === true && (password !== null || ssh.password !== null),
    password,
    dbAliases: readAliases(value.dbAliases),
    defaultKeyView: oneOf<KeyViewMode>(value.defaultKeyView, ['tree', 'flat'], base.defaultKeyView),
    dbFilterMode: oneOf<DbFilterMode>(
      value.dbFilterMode,
      ['all', 'include', 'exclude'],
      base.dbFilterMode,
    ),
    dbFilterList: wholeList(value.dbFilterList, 0, 15),
    dbNavMode: oneOf<DbNavMode>(value.dbNavMode, ['list', 'picker'], base.dbNavMode),
    redactRules: readRules(value.redactRules),
  };
}

function readTls(value: unknown): TlsConfig {
  const record = isRecord(value) ? value : {};
  return {
    enabled: record.enabled === true,
    insecure: record.insecure === true,
    caCertPath: trimmedOrNull(record.caCertPath),
    clientCertPath: trimmedOrNull(record.clientCertPath),
    clientKeyPath: trimmedOrNull(record.clientKeyPath),
  };
}

function readSsh(value: unknown): BundleSsh {
  const record = isRecord(value) ? value : {};
  return {
    enabled: record.enabled === true,
    host: text(record.host).trim(),
    port: whole(record.port, 22, 1, 65535),
    username: text(record.username).trim(),
    privateKeyPath: trimmedOrNull(record.privateKeyPath),
    password: sealedText(record.password),
  };
}

function readAliases(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [db, alias] of Object.entries(value)) {
    const name = text(alias).trim();
    // The key arrives as text: `"7"` is how a JSON object names a database.
    const index = /^\d+$/.test(db) ? Number(db) : -1;
    if (index >= 0 && index <= 15 && name) {
      out[String(index)] = name;
    }
  }
  return out;
}

/** Hiding rules travel with the connection, but each one gets a fresh handle so
 *  it cannot collide with a rule this machine already keeps. */
function readRules(value: unknown): RedactRule[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: RedactRule[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      continue;
    }
    const pattern = text(entry.pattern).trim();
    if (pattern) {
      out.push({ id: newRuleId(), pattern, enabled: entry.enabled !== false });
    }
  }
  return out;
}

function countConnectionsIn(groups: BundleGroup[]): number {
  return groups.reduce(
    (total, group) => total + group.connections.length + countConnectionsIn(group.groups),
    0,
  );
}

function rootsOf(
  map: Map<string | null, ConnectionGroup[]>,
  key: string | null,
): ConnectionGroup[] {
  return [...(map.get(key) ?? [])].sort(
    (left, right) => left.sort - right.sort || left.name.localeCompare(right.name),
  );
}

function push<T>(map: Map<string | null, T[]>, key: string | null, value: T) {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function trimmedOrNull(value: unknown): string | null {
  const trimmed = text(value).trim();
  return trimmed === '' ? null : trimmed;
}

/** A secret out of the file. Plain text is refused: only what this app's own
 *  export writes is worth handing to a cipher. */
function sealedText(value: unknown): string | null {
  const sealed = text(value).trim();
  return sealed.startsWith(BUNDLE_SECRET_PREFIX) ? sealed : null;
}

function whole(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === 'number' ? value : Number.NaN;
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
}

function wholeList(value: unknown, min: number, max: number): number[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out = new Set<number>();
  for (const entry of value) {
    const number = whole(entry, -1, min, max);
    if (number >= 0) {
      out.add(number);
    }
  }
  return [...out].sort((left, right) => left - right);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function hexOrNull(value: unknown): string | null {
  const color = text(value).trim();
  return /^#[0-9a-f]{6}$/i.test(color) ? color : null;
}
