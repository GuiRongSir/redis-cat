import { Checkbox, ColorPicker, Input, Segmented, Select as MultiSelect } from 'antd';
import {
  Activity,
  ClipboardPaste,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  Loader2,
  Network,
  Palette,
  Radar,
  Server,
  Shield,
  SlidersHorizontal,
  Tags,
  Terminal,
  X,
  Zap,
} from 'lucide-react';
import type { TFunction } from 'i18next';
import { useMemo, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { ParsedConnection } from '../lib/connectionText';
import { formatLatency } from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import { MAX_DB } from '../lib/keyspace';
import { MARKER_COLORS } from '../lib/markerColors';
import type { RedactRule } from '../lib/redact';
import { buildSshConfig, secretIsPassphrase } from '../lib/ssh';
import { buildTlsConfig, missingClientHalf } from '../lib/tls';
import { BUNDLE_SECRET_PREFIX } from '../lib/transfer';
import type {
  ConnectionMode,
  ConnectionProfile,
  DbFilterMode,
  DbNavMode,
  EndpointKind,
  IpcError,
  KeyViewMode,
  PingResult,
  SentinelMaster,
  SshHostKey,
} from '../lib/types';
import { emptyProfile } from '../lib/types';
import { buildGroupTree, useGroupStore, type GroupNode } from '../store/groups';
import { useConnectionStore } from '../store/connections';
import { useToastStore } from '../store/toast';
import { DbPageFooter, useDbPages } from './DatabaseSelect';
import { ErrorBanner, SuccessBanner } from './Feedback';
import { ParseClipboardDialog } from './ParseClipboardDialog';
import { RedactionRules } from './RedactionRules';
import {
  Badge,
  Button,
  CursorMenu,
  Field,
  IconButton,
  Modal,
  Select,
  ToggleRow,
  type SelectOption,
} from './ui';

interface ConnectionDialogProps {
  profile: ConnectionProfile | null;
  onClose: () => void;
  onSaved: (profile: ConnectionProfile) => void;
  /** Category to open on, e.g. the advanced page holding the read-only switch. */
  initialTab?: TabKey;
}

/** One editable `[db 序号 : 别名]` line in the aliases tab. */
interface AliasRow {
  id: string;
  db: string;
  alias: string;
}

interface FormValues {
  name: string;
  group: string;
  host: string;
  port: string;
  /** Whether `host` and `port` are reached, or the socket path is opened. */
  endpoint: EndpointKind;
  socketPath: string;
  username: string;
  keyDelimiter: string;
  scanBatch: string;
  mode: ConnectionMode;
  /** The name the sentinels watch; only meaningful in sentinel mode. */
  sentinelMaster: string;
  tlsEnabled: boolean;
  tlsInsecure: boolean;
  tlsCaCert: string;
  tlsClientCert: string;
  tlsClientKey: string;
  sshEnabled: boolean;
  sshHost: string;
  sshPort: string;
  sshUsername: string;
  sshPrivateKey: string;
  readOnly: boolean;
  rememberPassword: boolean;
  timeout: string;
  execTimeout: string;
  defaultKeyPattern: string;
  defaultKeyView: KeyViewMode;
  dbFilterMode: DbFilterMode;
  dbFilterList: number[];
  dbNavMode: DbNavMode;
  color: string | null;
  /** Key shapes whose values stay behind a gate on this connection. */
  redactRules: RedactRule[];
  aliasRows: AliasRow[];
}

type FormErrors = Partial<
  Record<
    | 'name'
    | 'host'
    | 'port'
    | 'socketPath'
    | 'timeout'
    | 'execTimeout'
    | 'sentinelMaster'
    | 'tlsClientCert'
    | 'tlsClientKey'
    | 'sshHost'
    | 'sshPort'
    | 'sshUsername'
    | 'dbAlias',
    string
  >
>;

interface ValidatedNumbers {
  port: number;
  timeout: number;
  execTimeout: number;
  sshPort: number;
}

/** The left-hand categories; order is the order the rail shows them in. */
type TabKey = 'basic' | 'advanced' | 'dbAliases' | 'ssl' | 'ssh' | 'sentinel' | 'cluster';

/** Which category holds the field a validation error points at, so a failed
 *  submit can jump the rail to the offending tab rather than hide it. */
const FIELD_TAB: Record<keyof FormErrors, TabKey> = {
  name: 'basic',
  host: 'basic',
  port: 'basic',
  socketPath: 'basic',
  timeout: 'advanced',
  execTimeout: 'advanced',
  sentinelMaster: 'sentinel',
  tlsClientCert: 'ssl',
  tlsClientKey: 'ssl',
  sshHost: 'ssh',
  sshPort: 'ssh',
  sshUsername: 'ssh',
  dbAlias: 'dbAliases',
};

/** The sealed text a copied link carries in its password slot, if it is one. */
function sealedSecret(password: string | null): string | null {
  return password !== null && password.startsWith(BUNDLE_SECRET_PREFIX) ? password : null;
}

/** Opens one sealed secret; `null` when this build cannot read it. */
async function openSecret(sealed: string): Promise<string | null> {
  try {
    const [answer] = await api.unsealSecrets([{ password: sealed }]);
    return answer?.password ?? null;
  } catch {
    return null;
  }
}

let aliasIdCounter = 0;
function nextAliasId(): string {
  aliasIdCounter += 1;
  return `alias-${aliasIdCounter}`;
}

/** Stored map -> editable rows, ordered by the numeric database index. */
function aliasesToRows(aliases: Record<string, string>): AliasRow[] {
  return Object.entries(aliases ?? {})
    .sort((left, right) => Number(left[0]) - Number(right[0]))
    .map(([db, alias]) => ({ id: nextAliasId(), db, alias }));
}

/** Rows -> the map that gets stored: blank lines dropped, keys kept as text. */
function rowsToAliases(rows: AliasRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const db = row.db.trim();
    const alias = row.alias.trim();
    if (!db || !alias) {
      continue;
    }
    out[db] = alias;
  }
  return out;
}

function toForm(profile: ConnectionProfile): FormValues {
  return {
    name: profile.name,
    group: profile.group ?? '',
    host: profile.host,
    port: String(profile.port),
    endpoint: profile.endpoint ?? 'tcp',
    socketPath: profile.socketPath ?? '',
    username: profile.username ?? '',
    keyDelimiter: profile.keyDelimiter,
    scanBatch: String(profile.scanBatchSize || 10000),
    mode: profile.mode,
    sentinelMaster: profile.sentinelMaster ?? '',
    tlsEnabled: profile.tls.enabled,
    tlsInsecure: profile.tls.insecure,
    tlsCaCert: profile.tls.caCertPath ?? '',
    tlsClientCert: profile.tls.clientCertPath ?? '',
    tlsClientKey: profile.tls.clientKeyPath ?? '',
    sshEnabled: profile.ssh.enabled,
    sshHost: profile.ssh.host,
    sshPort: String(profile.ssh.port || 22),
    sshUsername: profile.ssh.username,
    sshPrivateKey: profile.ssh.privateKeyPath ?? '',
    readOnly: profile.readOnly,
    rememberPassword: profile.rememberPassword,
    // The timeouts are stored in ms but edited in whole seconds.
    timeout: String(Math.round(profile.connectTimeoutMs / 1000)),
    execTimeout: String(Math.round((profile.execTimeoutMs ?? 0) / 1000)),
    defaultKeyPattern: profile.defaultKeyPattern || '*',
    defaultKeyView: profile.defaultKeyView ?? 'tree',
    dbFilterMode: profile.dbFilterMode ?? 'all',
    dbFilterList: profile.dbFilterList ?? [],
    dbNavMode: profile.dbNavMode ?? 'list',
    color: profile.color ?? null,
    redactRules: profile.redactRules ?? [],
    aliasRows: aliasesToRows(profile.dbAliases ?? {}),
  };
}

/**
 * What the form is being checked for. `connect` is everything a profile has to
 * answer before it is saved or opened; `lookup` is the sentinel group query,
 * which reaches the server without either name — the profile's own is only a
 * label, and the master name is the field the answer fills in.
 */
type FormIntent = 'connect' | 'lookup';

function validate(
  form: FormValues,
  t: TFunction,
  intent: FormIntent = 'connect',
): { errors: FormErrors; numbers?: ValidatedNumbers } {
  const errors: FormErrors = {};
  const socket = form.endpoint === 'unix';
  if (intent === 'connect' && !form.name.trim()) {
    errors.name = t('form.errors.name');
  }
  // The address is one field with two shapes: a host for TCP, an absolute
  // socket path for Unix. Only the shape the form is on gets checked, and the
  // other one keeps whatever it held for a switch back.
  if (socket) {
    const path = form.socketPath.trim();
    if (!path) {
      errors.socketPath = t('form.errors.socketPath');
    } else if (!path.startsWith('/')) {
      errors.socketPath = t('form.errors.socketPathAbsolute');
    }
  } else if (!form.host.trim()) {
    errors.host = t('form.errors.host');
  }
  const port = /^\d+$/.test(form.port.trim()) ? Number(form.port) : null;
  const portInRange = port !== null && port >= 1 && port <= 65535;
  if (!socket && !portInRange) {
    errors.port = t('form.errors.port');
  }
  const timeout = /^\d+$/.test(form.timeout.trim()) ? Number(form.timeout) : null;
  if (timeout === null || timeout < 1 || timeout > 60) {
    errors.timeout = t('form.errors.timeout');
  }
  // Zero is a value here, not an omission: it is how a profile says "no ceiling".
  const execTimeout = /^\d+$/.test(form.execTimeout.trim())
    ? Number(form.execTimeout)
    : null;
  if (execTimeout === null || execTimeout > 3600) {
    errors.execTimeout = t('form.errors.execTimeout');
  }
  // A sentinel cannot resolve anything without the name it watches, so the
  // profile is refused here rather than failing at connect time — except while
  // that name is the very thing being asked of the sentinel.
  if (
    intent === 'connect' &&
    !socket &&
    form.mode === 'sentinel' &&
    !form.sentinelMaster.trim()
  ) {
    errors.sentinelMaster = t('form.errors.sentinelMaster');
  }
  // A client identity is a pair: a certificate the server accepts and the key
  // that proves it is ours. Half of one is refused here, on the empty field.
  if (!socket && form.tlsEnabled) {
    const half = missingClientHalf({
      clientCertPath: form.tlsClientCert,
      clientKeyPath: form.tlsClientKey,
    });
    if (half === 'certificate') {
      errors.tlsClientCert = t('form.errors.tlsClientCert');
    } else if (half === 'key') {
      errors.tlsClientKey = t('form.errors.tlsClientKey');
    }
  }
  // A tunnel is only as reachable as the bastion it names, so all three parts
  // of that address are required once the switch is on.
  const sshPort = /^\d+$/.test(form.sshPort.trim()) ? Number(form.sshPort) : null;
  if (!socket && form.sshEnabled) {
    if (!form.sshHost.trim()) {
      errors.sshHost = t('form.errors.sshHost');
    }
    if (sshPort === null || sshPort < 1 || sshPort > 65535) {
      errors.sshPort = t('form.errors.sshPort');
    }
    if (!form.sshUsername.trim()) {
      errors.sshUsername = t('form.errors.sshUsername');
    }
  }
  // Every filled alias line has to name one distinct database in range (Redis's
  // default 16, indexed 0 through 15); a fully blank line is not an alias.
  const seen = new Set<string>();
  for (const row of form.aliasRows) {
    const dbText = row.db.trim();
    const aliasText = row.alias.trim();
    if (!dbText && !aliasText) {
      continue;
    }
    if (!/^\d+$/.test(dbText) || Number(dbText) > MAX_DB || seen.has(dbText)) {
      errors.dbAlias = t('form.errors.dbAlias');
      break;
    }
    seen.add(dbText);
  }

  if (Object.keys(errors).length > 0) {
    return { errors };
  }
  return {
    errors,
    numbers: {
      // A socket carries no port, so the field it keeps is the last TCP one
      // that was in range rather than whatever text sits in the box.
      port: portInRange ? (port as number) : 6379,
      timeout: timeout as number,
      execTimeout: execTimeout as number,
      sshPort: sshPort ?? 22,
    },
  };
}

function buildProfile(
  base: ConnectionProfile,
  form: FormValues,
  numbers: ValidatedNumbers,
): ConnectionProfile {
  const socket = form.endpoint === 'unix';
  return {
    ...base,
    name: form.name.trim(),
    group: form.group.trim() || null,
    host: form.host.trim(),
    port: numbers.port,
    // A socket is a transport of its own: nothing is wrapped in TLS over it
    // and there is no host for a tunnel to forward. The switches are written
    // off while it is chosen and left in the form for a switch back to TCP.
    endpoint: form.endpoint,
    socketPath: form.socketPath.trim() || null,
    username: form.username.trim() || null,
    // The database a connection opens on is not part of the form; it keeps
    // whatever the profile was saved with (zero for a new one) until a tab
    // picks another.
    db: base.db,
    mode: socket ? 'standalone' : form.mode,
    // Switching back to another mode drops the name, so a standalone profile
    // never carries a sentinel setting it no longer uses.
    sentinelMaster:
      !socket && form.mode === 'sentinel' ? form.sentinelMaster.trim() || null : null,
    tls: buildTlsConfig(base.tls, {
      enabled: !socket && form.tlsEnabled,
      insecure: form.tlsInsecure,
      caCertPath: form.tlsCaCert,
      clientCertPath: form.tlsClientCert,
      clientKeyPath: form.tlsClientKey,
    }),
    ssh: buildSshConfig(base.ssh, {
      enabled: !socket && form.sshEnabled,
      host: form.sshHost,
      port: numbers.sshPort,
      username: form.sshUsername,
      privateKeyPath: form.sshPrivateKey,
    }),
    readOnly: form.readOnly,
    rememberPassword: form.rememberPassword,
    keyDelimiter: form.keyDelimiter.trim() || ':',
    // Segment load size: how many keys one "scan / load more" batch pulls.
    scanBatchSize: Math.max(1, Number(form.scanBatch) || 10000),
    // Convert the whole-second inputs back to the stored millisecond values.
    connectTimeoutMs: numbers.timeout * 1000,
    execTimeoutMs: numbers.execTimeout * 1000,
    // An empty pattern would filter every key away, so `*` stands in for it.
    defaultKeyPattern: form.defaultKeyPattern.trim() || '*',
    color: form.color,
    defaultKeyView: form.defaultKeyView,
    dbFilterMode: form.dbFilterMode,
    // Only meaningful while a filter is active; "all" carries no list.
    dbFilterList: form.dbFilterMode === 'all' ? [] : form.dbFilterList,
    dbNavMode: form.dbNavMode,
    dbAliases: rowsToAliases(form.aliasRows),
    redactRules: form.redactRules,
  };
}

export function ConnectionDialog({
  profile,
  onClose,
  onSaved,
  initialTab,
}: ConnectionDialogProps) {
  const { t } = useTranslation();
  const base = profile ?? emptyProfile();
  const isEdit = Boolean(profile);

  const [form, setForm] = useState<FormValues>(() => toForm(base));
  const [activeTab, setActiveTab] = useState<TabKey>(initialTab ?? 'basic');
  const [password, setPassword] = useState('');
  const [sshSecret, setSshSecret] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [errors, setErrors] = useState<FormErrors>({});
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<PingResult | null>(null);
  const [failure, setFailure] = useState<IpcError | null>(null);
  // The bastion's key as last read, and whether it has been written down. Both
  // are cleared whenever the address changes: a fingerprint belongs to a host.
  const [hostKey, setHostKey] = useState<SshHostKey | null>(null);
  const [trusted, setTrusted] = useState(false);
  const [probing, setProbing] = useState(false);
  const [trusting, setTrusting] = useState(false);
  /** The paste box is open; the dialog below reads and parses on its own. */
  const [parseOpen, setParseOpen] = useState(false);
  /** A group lookup is in flight; the button in the name field spins. */
  const [queryingGroups, setQueryingGroups] = useState(false);
  /** The groups a lookup found, parked at the button that asked. */
  const [groupMenu, setGroupMenu] = useState<{
    x: number;
    y: number;
    groups: SentinelMaster[];
  } | null>(null);

  const groups = useGroupStore((state) => state.groups);
  const save = useConnectionStore((state) => state.save);
  const pushToast = useToastStore((state) => state.push);
  const groupOptions = useMemo<SelectOption[]>(() => {
    const { roots } = buildGroupTree(groups, []);
    const flat: SelectOption[] = [];
    const walk = (nodes: GroupNode[], depth: number) => {
      for (const node of nodes) {
        // An antd option collapses ordinary spaces, so the indent has to hold.
        flat.push({
          value: node.group.id,
          label: `${'\u00A0\u00A0'.repeat(depth)}${node.group.name}`,
        });
        walk(node.children, depth + 1);
      }
    };
    walk(roots, 0);
    return flat;
  }, [groups]);

  // The filter names a set of databases like any other picker names one, so its
  // menu pages the same way: sixteen rows at a time, and a field for the rest.
  const dbFilterPages = useDbPages(MAX_DB, form.dbFilterList);
  const [dbFilterOpen, setDbFilterOpen] = useState(false);

  function update<K extends keyof FormValues>(key: K, value: FormValues[K]) {
    setForm((previous) => ({ ...previous, [key]: value }));
    setTestResult(null);
    setFailure(null);
    // A list of groups belongs to the address and credentials it was read
    // from, so any edit retires the one on screen.
    setGroupMenu(null);
    if (key === 'sshHost' || key === 'sshPort') {
      setHostKey(null);
      setTrusted(false);
    }
  }

  /** Adds a number typed at the foot of the filter's menu, kept in order. */
  function addFilterDb(db: number) {
    if (form.dbFilterList.includes(db)) {
      return;
    }
    update('dbFilterList', [...form.dbFilterList, db].sort((left, right) => left - right));
  }

  /** The other shape's complaint does not belong to the one now shown. */
  function chooseEndpoint(endpoint: EndpointKind) {
    update('endpoint', endpoint);
    setErrors((previous) => ({
      ...previous,
      host: undefined,
      port: undefined,
      socketPath: undefined,
    }));
  }

  /** The SSH section as the fingerprint commands read it. */
  function currentSsh() {
    return buildSshConfig(base.ssh, {
      enabled: form.sshEnabled,
      host: form.sshHost,
      port: Number(form.sshPort) || 22,
      username: form.sshUsername,
      privateKeyPath: form.sshPrivateKey,
    });
  }

  async function handleProbe() {
    const sshErrors: FormErrors = {};
    if (!form.sshHost.trim()) {
      sshErrors.sshHost = t('form.errors.sshHost');
    }
    const port = /^\d+$/.test(form.sshPort.trim()) ? Number(form.sshPort) : null;
    if (port === null || port < 1 || port > 65535) {
      sshErrors.sshPort = t('form.errors.sshPort');
    }
    setErrors((previous) => ({ ...previous, sshHost: undefined, sshPort: undefined, ...sshErrors }));
    if (Object.keys(sshErrors).length > 0) {
      return;
    }

    setProbing(true);
    resetFeedback();
    setHostKey(null);
    setTrusted(false);
    try {
      setHostKey(await api.sshHostKey({ ssh: currentSsh() }));
    } catch (error) {
      setFailure(toIpcError(error));
    } finally {
      setProbing(false);
    }
  }

  async function handleTrust() {
    if (!hostKey) {
      return;
    }
    setTrusting(true);
    resetFeedback();
    try {
      const recorded = await api.sshTrustHostKey({ ssh: currentSsh(), confirmed: hostKey });
      setHostKey(recorded);
      setTrusted(true);
    } catch (error) {
      setFailure(toIpcError(error));
    } finally {
      setTrusting(false);
    }
  }

  function resetFeedback() {
    setTestResult(null);
    setFailure(null);
  }

  function requestClose() {
    if (!saving) {
      onClose();
    }
  }

  /** Record the errors and jump the rail to the first tab that carries one. */
  function applyErrors(checkedErrors: FormErrors): boolean {
    setErrors(checkedErrors);
    const first = Object.keys(checkedErrors).find(
      (key) => checkedErrors[key as keyof FormErrors],
    ) as keyof FormErrors | undefined;
    if (first) {
      setActiveTab(FIELD_TAB[first]);
      return false;
    }
    return true;
  }

  async function handleTest() {
    const checked = validate(form, t);
    if (!applyErrors(checked.errors) || !checked.numbers) {
      return;
    }

    const draft = buildProfile(base, form, checked.numbers);
    setTesting(true);
    resetFeedback();
    try {
      const result = await api.testConnection({
        profile: draft,
        password: password || undefined,
        sshSecret: sshSecret || undefined,
      });
      setTestResult(result);
    } catch (error) {
      setFailure(toIpcError(error));
    } finally {
      setTesting(false);
    }
  }

  /**
   * Ask the sentinel which groups it watches, which is the one question that can
   * be put to it before the master name is known: `SENTINEL MASTERS` is listed by
   * the sentinel itself, so the field being filled in is not needed to ask.
   * The address and credentials come from the form, so nothing has to be saved
   * first — the same draft a connection test would send.
   */
  async function handleQueryGroups(anchor: HTMLElement) {
    const checked = validate(form, t, 'lookup');
    if (!applyErrors(checked.errors) || !checked.numbers) {
      return;
    }

    setQueryingGroups(true);
    try {
      const found = await api.sentinelGroups({
        profile: buildProfile(base, form, checked.numbers),
        password: password || undefined,
        sshSecret: sshSecret || undefined,
      });
      if (found.length === 0) {
        pushToast('info', t('form.sentinelGroupsEmpty'));
        return;
      }
      // One group is not a choice: a menu of one row would only be asked to be
      // dismissed. Several are, and the menu is parked at the button that asked.
      if (found.length === 1) {
        chooseGroup(found[0]);
        return;
      }
      const rect = anchor.getBoundingClientRect();
      setGroupMenu({ x: rect.right, y: rect.bottom + 4, groups: found });
    } catch (error) {
      pushToast('error', toIpcError(error).message);
    } finally {
      setQueryingGroups(false);
    }
  }

  /** The group a lookup settled on, written into the field that names it. */
  function chooseGroup(group: SentinelMaster) {
    setGroupMenu(null);
    update('sentinelMaster', group.name);
    setErrors((previous) => ({ ...previous, sentinelMaster: undefined }));
    pushToast('success', t('form.sentinelGroupFilled', { name: group.name }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validate(form, t);
    if (!applyErrors(checked.errors) || !checked.numbers) {
      return;
    }

    const draft = buildProfile(base, form, checked.numbers);
    setSaving(true);
    setFailure(null);
    try {
      const saved = await save({
        profile: draft,
        password: form.rememberPassword ? password || undefined : undefined,
        // Not remembering means the secret is forgotten on save, so a leftover
        // blob can never be used behind the user's back.
        clearPassword: !form.rememberPassword,
        sshSecret: form.rememberPassword ? sshSecret || undefined : undefined,
        clearSshSecret: !form.rememberPassword,
      });
      onSaved(saved);
    } catch (error) {
      setFailure(toIpcError(error));
    } finally {
      setSaving(false);
    }
  }

  function addAliasRow() {
    update('aliasRows', [...form.aliasRows, { id: nextAliasId(), db: '', alias: '' }]);
  }

  /**
   * Write what the paste box read into the fields it speaks for. Only what the
   * text named is written: a link without a secret leaves the one already typed
   * alone, and a bare `host:port` leaves the user as it was. The paste lands on
   * the page those fields live on, so the reader sees what changed rather than
   * guessing from a filled form they are not looking at.
   */
  function applyParsed(parsed: ParsedConnection) {
    const socket = parsed.endpoint === 'unix';
    const port = parsed.port ?? 6379;
    // A link this app copied keeps the password sealed, in the one slot the
    // scheme has for it. It is opened after the address lands, so the form
    // fills at once and the secret follows when the cipher answers.
    const sealed = sealedSecret(parsed.password);
    setForm((previous) => ({
      ...previous,
      endpoint: parsed.endpoint,
      ...(socket
        ? { socketPath: parsed.socketPath ?? '' }
        : { host: parsed.host, port: String(port) }),
      ...(parsed.username !== null ? { username: parsed.username } : {}),
      // `rediss://` says the handshake is encrypted, and a form that dropped
      // that would be describing a server the link does not reach.
      ...(parsed.tls && !socket ? { tlsEnabled: true } : {}),
    }));
    if (sealed) {
      setPassword('');
      void openSecret(sealed).then((plain) => {
        if (plain === null) {
          pushToast('error', t('form.parseSecretLocked'));
          return;
        }
        setPassword(plain);
      });
    } else if (parsed.password !== null) {
      setPassword(parsed.password);
    }
    // What was just written is no longer what a failed submit pointed at.
    setErrors((previous) => ({
      ...previous,
      host: undefined,
      port: undefined,
      socketPath: undefined,
    }));
    resetFeedback();
    setActiveTab('basic');
    setParseOpen(false);
    pushToast(
      'success',
      t('form.parseClipboardDone', {
        target: socket ? (parsed.socketPath ?? '') : `${parsed.host}:${port}`,
      }),
    );
  }

  function updateAliasRow(id: string, patch: Partial<AliasRow>) {
    update(
      'aliasRows',
      form.aliasRows.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  }

  function removeAliasRow(id: string) {
    update(
      'aliasRows',
      form.aliasRows.filter((row) => row.id !== id),
    );
  }

  // A colour the standing set does not hold was taken from the wheel, and the
  // last chip wears it. Compared in one case: the wheel writes lower-case hex,
  // while a stored profile may have been written by hand.
  const markerColor = form.color?.toLowerCase() ?? null;
  const customColor = markerColor && !MARKER_COLORS.includes(markerColor) ? markerColor : null;

  // A socket has no host to tunnel to and no TLS handshake over it. The Rust
  // side refuses those pairs outright, so the form reads them as off and keeps
  // them disabled while the endpoint is Unix.
  const socketMode = form.endpoint === 'unix';
  const tlsOn = !socketMode && form.tlsEnabled;
  const sshOn = !socketMode && form.sshEnabled;
  // The address field shows the complaint of the shape it is on.
  const addressStatus = (socketMode ? errors.socketPath : errors.host) ? 'error' : undefined;
  // A socket has no port, so its row keeps one column; a TCP address keeps the
  // port beside it with the colon that joins the two.
  const endpointRow = socketMode ? 'form-row--address' : 'form-row--endpoint';

  const tabItems: { key: TabKey; label: string; icon: ReactNode }[] = [
    { key: 'basic', label: t('form.tabs.basic'), icon: <Server size={15} /> },
    { key: 'advanced', label: t('form.tabs.advanced'), icon: <SlidersHorizontal size={15} /> },
    { key: 'dbAliases', label: t('form.tabs.dbAliases'), icon: <Tags size={15} /> },
    { key: 'ssl', label: t('form.tabs.sslTls'), icon: <Shield size={15} /> },
    { key: 'ssh', label: t('form.tabs.ssh'), icon: <Terminal size={15} /> },
    { key: 'sentinel', label: t('form.tabs.sentinel'), icon: <Activity size={15} /> },
    { key: 'cluster', label: t('form.tabs.cluster'), icon: <Network size={15} /> },
  ];

  // The editor and the paste box are siblings: either can be open alone, and a
  // submit inside one must never travel up to the other's form.
  const dialog = (
    <Modal open onClose={requestClose} labelledBy="connection-dialog-title" className="conn-dialog-modal">
      <form className="modal__panel conn-dialog" onSubmit={handleSubmit} noValidate>
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <KeyRound size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="modal__title" id="connection-dialog-title">
                {isEdit ? t('form.editTitle') : t('form.createTitle')}
              </h2>
              <p className="modal__subtitle">
                {isEdit ? t('form.editSubtitle') : t('form.createSubtitle')}
              </p>
            </div>
          </div>
        </header>

        <div className="conn-dialog__split">
          <nav className="conn-dialog__nav" role="tablist" aria-label={t('form.createTitle')}>
            {tabItems.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={activeTab === item.key}
                className={`conn-dialog__nav-item${
                  activeTab === item.key ? ' conn-dialog__nav-item--active' : ''
                }`}
                onClick={() => setActiveTab(item.key)}
              >
                <span className="conn-dialog__nav-icon" aria-hidden="true">
                  {item.icon}
                </span>
                <span className="conn-dialog__nav-label">{item.label}</span>
              </button>
            ))}
          </nav>

          <div className="conn-dialog__content">
            {failure ? <ErrorBanner error={failure} /> : null}

            {testResult ? (
              <SuccessBanner
                title={t('form.testResult', { latency: formatLatency(testResult.latencyMs) })}
                meta={t('form.testDetails', {
                  server: testResult.serverVersion ? `Redis ${testResult.serverVersion}` : 'Redis',
                  databases: testResult.databases,
                })}
              />
            ) : null}

            {activeTab === 'basic' ? (
              <div className="conn-dialog__section">
                <div className="form-row">
                  <Field label={t('form.name')} htmlFor="conn-name" error={errors.name} required>
                    <Input
                      id="conn-name"
                      data-autofocus
                      className="input"
                      type="text"
                      value={form.name}
                      placeholder={t('form.namePlaceholder')}
                      status={errors.name ? 'error' : undefined}
                      onChange={(event) => update('name', event.target.value)}
                    />
                  </Field>
                  <Field label={t('form.group')} htmlFor="conn-group">
                    <Select
                      id="conn-group"
                      value={form.group}
                      options={[{ value: '', label: t('connections.ungrouped') }, ...groupOptions]}
                      onChange={(value) => update('group', String(value))}
                    />
                  </Field>
                </div>

                <div className={`form-row ${endpointRow}`}>
                  <Field
                    label={t('form.address')}
                    htmlFor={socketMode ? 'conn-socket' : 'conn-host'}
                    error={errors.host ?? errors.socketPath}
                    required
                  >
                    <div className="address-row">
                      <Select
                        ariaLabel={t('form.address')}
                        className="address-row__mode"
                        value={form.endpoint}
                        options={[
                          { value: 'tcp', label: t('form.endpointTcp') },
                          { value: 'unix', label: t('form.endpointUnix') },
                        ]}
                        onChange={(value) => chooseEndpoint(value as EndpointKind)}
                      />
                      <Input
                        id={socketMode ? 'conn-socket' : 'conn-host'}
                        className="input mono"
                        type="text"
                        value={socketMode ? form.socketPath : form.host}
                        spellCheck={false}
                        autoComplete="off"
                        placeholder={socketMode ? '/var/run/redis/redis.sock' : '127.0.0.1'}
                        status={addressStatus}
                        onChange={(event) => {
                          const next = event.target.value;
                          if (socketMode) {
                            update('socketPath', next);
                          } else {
                            update('host', next);
                          }
                        }}
                      />
                    </div>
                  </Field>
                  {socketMode ? null : (
                    <>
                      <span className="form-row__colon" aria-hidden="true">:</span>
                      <Field label={t('form.port')} htmlFor="conn-port" error={errors.port} required>
                        <Input
                          id="conn-port"
                          className="input mono"
                          type="text"
                          inputMode="numeric"
                          value={form.port}
                          placeholder="6379"
                          status={errors.port ? 'error' : undefined}
                          onChange={(event) => update('port', event.target.value)}
                        />
                      </Field>
                    </>
                  )}
                </div>

                <div className="form-row">
                  <Field label={t('form.password')} htmlFor="conn-password">
                    <div className="input-wrap">
                      <Input
                        id="conn-password"
                        className="input"
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        autoComplete="new-password"
                        placeholder={
                          base.hasPassword && form.rememberPassword
                            ? '••••••••••••'
                            : t('form.passwordPlaceholder')
                        }
                        onChange={(event) => {
                          setPassword(event.target.value);
                          resetFeedback();
                        }}
                      />
                      <IconButton
                        label={showPassword ? t('form.passwordHide') : t('form.passwordShow')}
                        className="input-wrap__action"
                        tabIndex={-1}
                        onClick={() => setShowPassword((value) => !value)}
                      >
                        {showPassword ? <Eye size={14} /> : <EyeOff size={14} />}
                      </IconButton>
                    </div>
                  </Field>
                  <Field label={t('form.username')} htmlFor="conn-username">
                    <Input
                      id="conn-username"
                      className="input"
                      type="text"
                      value={form.username}
                      spellCheck={false}
                      autoComplete="off"
                      placeholder={t('form.usernamePlaceholder')}
                      onChange={(event) => update('username', event.target.value)}
                    />
                  </Field>
                </div>

                {/* The switch sits under the password it speaks for, and on a
                    line of its own so it neither stretches that cell nor
                    leaves the username column standing empty beside it. */}
                <div className="form-row form-row--note">
                  <Checkbox
                    className="checkbox-row"
                    checked={form.rememberPassword}
                    onChange={(event) => update('rememberPassword', event.target.checked)}
                  >
                    {t('form.passwordRemember')}
                  </Checkbox>
                </div>
              </div>
            ) : null}

            {activeTab === 'advanced' ? (
              <div className="conn-dialog__section conn-dialog__section--grid">
                <div className="conn-form__full">
                  <ToggleRow
                    id="conn-readonly"
                    label={t('form.readOnly')}
                    hint={t('form.readOnlyHint')}
                    checked={form.readOnly}
                    onChange={(checked) => update('readOnly', checked)}
                  />
                </div>

                <Field
                  label={t('form.defaultKeyPattern')}
                  htmlFor="conn-key-pattern"
                  hint={t('form.defaultKeyPatternHint')}
                >
                  <Input
                    id="conn-key-pattern"
                    className="input mono"
                    type="text"
                    value={form.defaultKeyPattern}
                    placeholder="*"
                    onChange={(event) => update('defaultKeyPattern', event.target.value)}
                  />
                </Field>
                <Field label={t('form.keyDelimiter')} htmlFor="conn-delimiter">
                  <Input
                    id="conn-delimiter"
                    className="input mono"
                    type="text"
                    value={form.keyDelimiter}
                    onChange={(event) => update('keyDelimiter', event.target.value)}
                  />
                </Field>

                <Field label={t('form.timeout')} htmlFor="conn-timeout" error={errors.timeout}>
                  <Input
                    id="conn-timeout"
                    className="input mono"
                    type="text"
                    inputMode="numeric"
                    value={form.timeout}
                    suffix={t('form.timeoutUnit')}
                    status={errors.timeout ? 'error' : undefined}
                    onChange={(event) => update('timeout', event.target.value)}
                  />
                </Field>
                <Field
                  label={t('form.execTimeout')}
                  htmlFor="conn-exec-timeout"
                  hint={t('form.execTimeoutHint')}
                  error={errors.execTimeout}
                >
                  <Input
                    id="conn-exec-timeout"
                    className="input mono"
                    type="text"
                    inputMode="numeric"
                    value={form.execTimeout}
                    suffix={t('form.timeoutUnit')}
                    status={errors.execTimeout ? 'error' : undefined}
                    onChange={(event) => update('execTimeout', event.target.value)}
                  />
                </Field>

                <Field label={t('form.defaultKeyView')} htmlFor="conn-view">
                  <Segmented<KeyViewMode>
                    id="conn-view"
                    className="conn-view"
                    block
                    value={form.defaultKeyView}
                    options={[
                      { value: 'tree', label: t('form.viewTree') },
                      { value: 'flat', label: t('form.viewFlat') },
                    ]}
                    onChange={(value) => update('defaultKeyView', value)}
                  />
                </Field>
                <Field label={t('form.dbNav')} htmlFor="conn-db-nav">
                  <Segmented<DbNavMode>
                    id="conn-db-nav"
                    className="conn-view"
                    block
                    value={form.dbNavMode}
                    options={[
                      { value: 'list', label: t('form.dbNavList') },
                      { value: 'picker', label: t('form.dbNavPicker') },
                    ]}
                    onChange={(value) => update('dbNavMode', value)}
                  />
                </Field>
                <Field label={t('form.scanBatch')} htmlFor="conn-scan-batch">
                  <Input
                    id="conn-scan-batch"
                    className="input mono"
                    type="text"
                    inputMode="numeric"
                    value={form.scanBatch}
                    onChange={(event) => update('scanBatch', event.target.value)}
                  />
                </Field>

                {/* Three options do not fit one column: the row spans both so
                    every label is read in full rather than cut with an ellipsis. */}
                <div className="conn-form__full">
                  <Field label={t('form.dbFilter')} htmlFor="conn-db-filter">
                    <Segmented<DbFilterMode>
                      id="conn-db-filter"
                      className="conn-view"
                      block
                      value={form.dbFilterMode}
                      options={[
                        { value: 'all', label: t('form.filterAll') },
                        { value: 'include', label: t('form.filterInclude') },
                        { value: 'exclude', label: t('form.filterExclude') },
                      ]}
                      onChange={(value) => update('dbFilterMode', value)}
                    />
                  </Field>
                </div>
                {form.dbFilterMode !== 'all' ? (
                  <div className="conn-form__full">
                    <Field
                      label={t('form.dbFilterList')}
                      htmlFor="conn-db-filter-list"
                      hint={
                        form.dbFilterMode === 'include'
                          ? t('form.dbFilterListIncludeHint')
                          : t('form.dbFilterListExcludeHint')
                      }
                    >
                      <MultiSelect
                        id="conn-db-filter-list"
                        mode="multiple"
                        className="conn-filter-list"
                        value={form.dbFilterList}
                        maxTagCount="responsive"
                        placeholder={t('form.dbFilterListPlaceholder')}
                        options={dbFilterPages.options}
                        open={dbFilterOpen}
                        onOpenChange={setDbFilterOpen}
                        popupRender={(menu: ReactNode) => (
                          <>
                            {menu}
                            <DbPageFooter pages={dbFilterPages} onPick={addFilterDb} />
                          </>
                        )}
                        onChange={(values) => update('dbFilterList', values as number[])}
                      />
                    </Field>
                  </div>
                ) : null}

                <div className="conn-form__full">
                  <Field label={t('form.redact')}>
                    <RedactionRules
                      rules={form.redactRules}
                      onChange={(rules) => update('redactRules', rules)}
                    />
                  </Field>
                </div>

                <div className="conn-form__full">
                  <Field label={t('form.markerColor')}>
                    <div className="color-swatch" role="group" aria-label={t('form.markerColor')}>
                      <button
                        type="button"
                        className={`color-swatch__chip color-swatch__chip--none${
                          form.color === null ? ' color-swatch__chip--active' : ''
                        }`}
                        aria-label={t('form.colorNone')}
                        aria-pressed={form.color === null}
                        title={t('form.colorNone')}
                        onClick={() => update('color', null)}
                      />
                      {MARKER_COLORS.map((color) => (
                        <button
                          key={color}
                          type="button"
                          className={`color-swatch__chip${
                            markerColor === color ? ' color-swatch__chip--active' : ''
                          }`}
                          style={{ '--swatch': color } as CSSProperties}
                          aria-label={color}
                          aria-pressed={markerColor === color}
                          title={color}
                          onClick={() => update('color', color)}
                        />
                      ))}
                      {/* The wheel opens on what is already chosen, so it starts
                          where the eye is rather than at some other hue. */}
                      <ColorPicker
                        value={markerColor ?? MARKER_COLORS[0]}
                        disabledAlpha
                        onChange={(value) => update('color', value.toHexString())}
                      >
                        <button
                          type="button"
                          className={`color-swatch__chip color-swatch__chip--picker${
                            customColor ? ' color-swatch__chip--active' : ''
                          }`}
                          style={
                            customColor ? ({ '--swatch': customColor } as CSSProperties) : undefined
                          }
                          aria-label={t('form.colorCustom')}
                          data-tooltip={t('form.colorCustom')}
                        >
                          {customColor ? null : <Palette size={13} aria-hidden="true" />}
                        </button>
                      </ColorPicker>
                    </div>
                  </Field>
                </div>

              </div>
            ) : null}

            {activeTab === 'dbAliases' ? (
              <div className="conn-dialog__section">
                <Field label={t('form.tabs.dbAliases')}>
                  {form.aliasRows.length === 0 ? (
                    <p className="alias-empty">{t('form.alias.empty')}</p>
                  ) : (
                    <div className="alias-list" role="group" aria-label={t('form.tabs.dbAliases')}>
                      {form.aliasRows.map((row) => (
                        <div key={row.id} className="alias-row">
                          <Input
                            className="input mono alias-row__db"
                            type="text"
                            inputMode="numeric"
                            value={row.db}
                            placeholder={t('form.alias.db')}
                            aria-label={t('form.alias.db')}
                            status={errors.dbAlias ? 'error' : undefined}
                            onChange={(event) =>
                              // Only digits, at most three: the widest index
                              // this app carries is a `u8`'s last number.
                              updateAliasRow(row.id, {
                                db: event.target.value.replace(/\D/g, '').slice(0, 3),
                              })
                            }
                          />
                          <Input
                            className="input alias-row__alias"
                            type="text"
                            value={row.alias}
                            placeholder={t('form.alias.name')}
                            aria-label={t('form.alias.name')}
                            onChange={(event) =>
                              updateAliasRow(row.id, { alias: event.target.value })
                            }
                          />
                          <IconButton
                            label={t('form.alias.remove')}
                            className="alias-row__remove"
                            onClick={() => removeAliasRow(row.id)}
                          >
                            <X size={14} />
                          </IconButton>
                        </div>
                      ))}
                    </div>
                  )}
                  {errors.dbAlias ? (
                    <span className="field__error" role="alert">
                      {errors.dbAlias}
                    </span>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    className="alias-add"
                    icon={<Tags size={14} />}
                    onClick={addAliasRow}
                  >
                    {t('form.alias.add')}
                  </Button>
                </Field>
              </div>
            ) : null}

            {activeTab === 'ssl' ? (
              <div className="conn-dialog__section">
                <ToggleRow
                  id="conn-tls"
                  label={t('form.tls')}
                  hint={t('form.tlsHint')}
                  checked={tlsOn}
                  disabled={socketMode}
                  onChange={(checked) => update('tlsEnabled', checked)}
                />
                {tlsOn ? (
                  <>
                    <ToggleRow
                      id="conn-tls-insecure"
                      label={t('form.tlsInsecure')}
                      hint={t('form.tlsInsecureHint')}
                      checked={form.tlsInsecure}
                      onChange={(checked) => update('tlsInsecure', checked)}
                    />
                    <div className="form-panel__body">
                      <Field label={t('form.tlsCa')} htmlFor="conn-tls-ca" hint={t('form.tlsCaHint')}>
                        <Input
                          id="conn-tls-ca"
                          className="input mono"
                          type="text"
                          value={form.tlsCaCert}
                          spellCheck={false}
                          autoComplete="off"
                          placeholder="/etc/redis/tls/ca.crt"
                          onChange={(event) => update('tlsCaCert', event.target.value)}
                        />
                      </Field>
                      <div className="form-row">
                        <Field
                          label={t('form.tlsClientCert')}
                          htmlFor="conn-tls-cert"
                          hint={t('form.tlsClientCertHint')}
                          error={errors.tlsClientCert}
                        >
                          <Input
                            id="conn-tls-cert"
                            className="input mono"
                            type="text"
                            value={form.tlsClientCert}
                            spellCheck={false}
                            autoComplete="off"
                            placeholder="/etc/redis/tls/client.crt"
                            status={errors.tlsClientCert ? 'error' : undefined}
                            onChange={(event) => update('tlsClientCert', event.target.value)}
                          />
                        </Field>
                        <Field
                          label={t('form.tlsClientKey')}
                          htmlFor="conn-tls-key"
                          error={errors.tlsClientKey}
                        >
                          <Input
                            id="conn-tls-key"
                            className="input mono"
                            type="text"
                            value={form.tlsClientKey}
                            spellCheck={false}
                            autoComplete="off"
                            placeholder="/etc/redis/tls/client.key"
                            status={errors.tlsClientKey ? 'error' : undefined}
                            onChange={(event) => update('tlsClientKey', event.target.value)}
                          />
                        </Field>
                      </div>
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}

            {activeTab === 'ssh' ? (
              <div className="conn-dialog__section">
                <ToggleRow
                  id="conn-ssh"
                  label={t('form.ssh')}
                  hint={t('form.sshHint')}
                  checked={sshOn}
                  disabled={socketMode}
                  onChange={(checked) => update('sshEnabled', checked)}
                />
                {sshOn ? (
                  <div className="form-panel__body">
                    <div className="form-row form-row--host">
                      <Field
                        label={t('form.sshHost')}
                        htmlFor="conn-ssh-host"
                        error={errors.sshHost}
                        required
                      >
                        <Input
                          id="conn-ssh-host"
                          className="input mono"
                          type="text"
                          value={form.sshHost}
                          spellCheck={false}
                          autoComplete="off"
                          status={errors.sshHost ? 'error' : undefined}
                          onChange={(event) => update('sshHost', event.target.value)}
                        />
                      </Field>
                      <Field
                        label={t('form.sshPort')}
                        htmlFor="conn-ssh-port"
                        error={errors.sshPort}
                        required
                      >
                        <Input
                          id="conn-ssh-port"
                          className="input mono"
                          type="text"
                          inputMode="numeric"
                          value={form.sshPort}
                          status={errors.sshPort ? 'error' : undefined}
                          onChange={(event) => update('sshPort', event.target.value)}
                        />
                      </Field>
                    </div>
                    <div className="form-row">
                      <Field
                        label={t('form.sshUsername')}
                        htmlFor="conn-ssh-username"
                        error={errors.sshUsername}
                        required
                      >
                        <Input
                          id="conn-ssh-username"
                          className="input"
                          type="text"
                          value={form.sshUsername}
                          spellCheck={false}
                          autoComplete="off"
                          status={errors.sshUsername ? 'error' : undefined}
                          onChange={(event) => update('sshUsername', event.target.value)}
                        />
                      </Field>
                      <Field
                        label={
                          secretIsPassphrase(form.sshPrivateKey)
                            ? t('form.sshPassphrase')
                            : t('form.sshPassword')
                        }
                        htmlFor="conn-ssh-secret"
                        hint={
                          base.ssh.hasPassword && form.rememberPassword
                            ? t('form.sshSecretKeep')
                            : undefined
                        }
                      >
                        <Input
                          id="conn-ssh-secret"
                          className="input"
                          type="password"
                          value={sshSecret}
                          autoComplete="new-password"
                          placeholder={
                            base.ssh.hasPassword && form.rememberPassword ? '••••••••••••' : undefined
                          }
                          onChange={(event) => {
                            setSshSecret(event.target.value);
                            resetFeedback();
                          }}
                        />
                      </Field>
                    </div>
                    <Field
                      label={t('form.sshPrivateKey')}
                      htmlFor="conn-ssh-key"
                      hint={t('form.sshPrivateKeyHint')}
                    >
                      <Input
                        id="conn-ssh-key"
                        className="input mono"
                        type="text"
                        value={form.sshPrivateKey}
                        spellCheck={false}
                        autoComplete="off"
                        placeholder="~/.ssh/id_ed25519"
                        onChange={(event) => update('sshPrivateKey', event.target.value)}
                      />
                    </Field>
                    <div className="ssh-key">
                      <Button
                        type="button"
                        icon={<Fingerprint size={14} />}
                        loading={probing}
                        onClick={() => void handleProbe()}
                      >
                        {t('form.sshProbe')}
                      </Button>
                      {hostKey ? (
                        <div className="ssh-key__presented">
                          <span className="ssh-key__algorithm">{hostKey.algorithm}</span>
                          <code className="ssh-key__fingerprint">{hostKey.fingerprint}</code>
                          {trusted ? (
                            <Badge tone="muted">{t('form.sshTrusted')}</Badge>
                          ) : (
                            <Button
                              type="button"
                              variant="ghost"
                              loading={trusting}
                              onClick={() => void handleTrust()}
                            >
                              {t('form.sshTrust')}
                            </Button>
                          )}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeTab === 'sentinel' ? (
              <div className="conn-dialog__section">
                <ToggleRow
                  id="conn-sentinel"
                  label={t('form.sentinelNode')}
                  checked={!socketMode && form.mode === 'sentinel'}
                  disabled={socketMode}
                  onChange={(checked) =>
                    update('mode', (checked ? 'sentinel' : 'standalone') as ConnectionMode)
                  }
                />
                {!socketMode && form.mode === 'sentinel' ? (
                  <div className="form-row">
                    <Field
                      label={t('form.sentinelMaster')}
                      htmlFor="conn-master"
                      error={errors.sentinelMaster}
                      required
                    >
                      <div className="input-wrap">
                        <Input
                          id="conn-master"
                          className="input mono"
                          type="text"
                          value={form.sentinelMaster}
                          spellCheck={false}
                          autoComplete="off"
                          placeholder={t('form.sentinelMasterPlaceholder')}
                          status={errors.sentinelMaster ? 'error' : undefined}
                          onChange={(event) => update('sentinelMaster', event.target.value)}
                        />
                        <IconButton
                          label={t('form.sentinelQuery')}
                          className="input-wrap__action"
                          disabled={queryingGroups}
                          onClick={(event) => void handleQueryGroups(event.currentTarget)}
                        >
                          {queryingGroups ? (
                            <Loader2 size={14} className="spin" aria-hidden="true" />
                          ) : (
                            <Radar size={14} aria-hidden="true" />
                          )}
                        </IconButton>
                      </div>
                    </Field>
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeTab === 'cluster' ? (
              <div className="conn-dialog__section">
                <ToggleRow
                  id="conn-cluster"
                  label={t('form.clusterNode')}
                  checked={!socketMode && form.mode === 'cluster'}
                  disabled={socketMode}
                  onChange={(checked) =>
                    update('mode', (checked ? 'cluster' : 'standalone') as ConnectionMode)
                  }
                />
              </div>
            ) : null}
          </div>
        </div>

        <footer className="modal__foot">
          <Button
            type="button"
            icon={<Zap size={14} />}
            loading={testing}
            onClick={() => void handleTest()}
          >
            {testing ? t('common.testing') : t('common.test')}
          </Button>
          <Button
            type="button"
            icon={<ClipboardPaste size={14} />}
            disabled={saving}
            onClick={() => setParseOpen(true)}
          >
            {t('form.parseClipboard')}
          </Button>
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" onClick={requestClose} disabled={saving}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={saving}>
            {saving
              ? isEdit
                ? t('form.updating')
                : t('common.saving')
              : isEdit
                ? t('form.update')
                : t('common.save')}
          </Button>
        </footer>
      </form>
    </Modal>
  );

  return (
    <>
      {dialog}
      {groupMenu ? (
        <CursorMenu
          x={groupMenu.x}
          y={groupMenu.y}
          ariaLabel={t('form.sentinelGroups')}
          onClose={() => setGroupMenu(null)}
          items={groupMenu.groups.map((group) => ({
            key: group.name,
            label: `${group.name} · ${group.address}`,
            run: () => chooseGroup(group),
          }))}
        />
      ) : null}
      {parseOpen ? (
        <ParseClipboardDialog onClose={() => setParseOpen(false)} onParsed={applyParsed} />
      ) : null}
    </>
  );
}
