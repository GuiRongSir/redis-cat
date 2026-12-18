import type { AclUser, AclUserDraft, ClientInfo } from './types';

/** The account editor's form. Everything on screen is text the user typed. */
export interface AclFormState {
  name: string;
  enabled: boolean;
  nopass: boolean;
  /** A new password; an empty field keeps whatever the account has. */
  password: string;
  /** Key patterns, with or without the `~` marker the rule needs. */
  keyPatterns: string[];
  channelPatterns: string[];
  /** `+command`, `-command` and `+@category` rules. */
  commandRules: string[];
}

/**
 * A new account starts switched on with no access at all: neither keys,
 * channels nor commands. Granting access is a deliberate act, so an account
 * created by accident can do nothing until it is edited.
 */
export function emptyAclForm(): AclFormState {
  return {
    name: '',
    enabled: true,
    nopass: false,
    password: '',
    keyPatterns: [],
    channelPatterns: [],
    commandRules: [],
  };
}

/**
 * The form for an account being edited. Password hashes are never loaded into
 * it: the server only gives back a hash, and an empty field is what keeps the
 * account's passwords as they are.
 */
export function formOf(user: AclUser): AclFormState {
  return {
    name: user.name,
    enabled: user.enabled,
    nopass: user.nopass,
    password: '',
    keyPatterns: [...user.keyPatterns],
    channelPatterns: [...user.channelPatterns],
    commandRules: [...user.commandRules],
  };
}

/** The draft the backend writes: trimmed, blanks dropped, duplicates folded. */
export function aclDraft(form: AclFormState): AclUserDraft {
  return {
    name: form.name.trim(),
    enabled: form.enabled,
    nopass: form.nopass,
    // A `nopass` account cannot also carry a password.
    password: form.nopass ? null : form.password.trim() || null,
    keyPatterns: clean(form.keyPatterns),
    channelPatterns: clean(form.channelPatterns),
    commandRules: clean(form.commandRules),
  };
}

function clean(values: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    kept.push(trimmed);
  }
  return kept;
}

/**
 * How an account's command rules differ from the ones the editor was opened on.
 *
 * The backend writes `-@all` before the form's rules (acl.rs), so the set on screen
 * *is* the account's whole command set afterwards: a rule removed here really does
 * take that command away, and an empty set really does leave the account able to run
 * nothing. Order is not a difference — the same set in another order grants the same
 * commands — so both sides go through `clean` and are compared as sets.
 */
export function aclCommandRuleDelta(
  before: string[],
  after: string[],
): { added: string[]; removed: string[]; next: string[] } {
  const was = new Set(clean(before));
  const next = clean(after);
  const now = new Set(next);
  return {
    added: next.filter((rule) => !was.has(rule)),
    removed: [...was].filter((rule) => !now.has(rule)),
    next,
  };
}

/**
 * Whether a rule set leaves the account able to run everything. The backend puts
 * `-@all` down before the form's rules, so nothing here is granted unless the form
 * grants it — which includes the case that is easy to miss: a set holding only
 * revokes (`-@all` on its own) runs no command at all.
 */
export function aclGrantsNoCommands(rules: string[]): boolean {
  return clean(rules).every((rule) => rule.startsWith('-'));
}

/**
 * Whether a rule set hands the account every command the server has. Worth saying
 * out loud: such an account could run `FLUSHALL`, `CONFIG SET` and `ACL SETUSER` on
 * any other account. Rules are applied in order by the server, so `+@all` only counts
 * when no `-@all` comes after it.
 */
export function aclGrantsAllCommands(rules: string[]): boolean {
  let granted = -1;
  let revoked = -1;
  clean(rules).forEach((rule, index) => {
    const lower = rule.toLowerCase();
    if (lower === '+@all') {
      granted = index;
    } else if (lower === '-@all') {
      revoked = index;
    }
  });
  return granted > revoked;
}

/** How many addresses a delete confirmation names before it starts counting. */
export const ACL_CUT_PREVIEW = 4;

/** What removing an account costs the connections that run under it. */
export interface AclDeleteImpact {
  total: number;
  /** The connections it can name, up to `ACL_CUT_PREVIEW` of them.
   * Empty when `total` is, and a partial list when it is not. */
  addrs: string[];
  hidden: number;
}

/**
 * The connections authenticated as `name`, for the confirmation that precedes
 * `ACL DELUSER`.
 *
 * The delete is not a quiet one: measured against a 6.2.6 server, the connection
 * held open as a deleted account died on its very next command (`Error: Server closed
 * the connection`), and authenticating again came back `WRONGPASS` — so whoever is
 * connected under the account loses the connection, not just the credentials, and has
 * to be told how many of them there are. Names are compared exactly as the server
 * writes them: they are case-sensitive.
 */
export function aclDeleteImpact(clients: ClientInfo[], name: string): AclDeleteImpact {
  const using = clients.filter((client) => client.user === name);
  return {
    total: using.length,
    addrs: using.slice(0, ACL_CUT_PREVIEW).map((client) => client.addr),
    hidden: Math.max(using.length - ACL_CUT_PREVIEW, 0),
  };
}

/**
 * What the backend would refuse, refused here first so the dialog can point at
 * the field instead of surfacing a rule list. Each value names the problem; the
 * ones that quote the user's text carry it, so the message can say which rule
 * it is about.
 */
export interface AclFormErrors {
  name?: 'required' | 'spaces' | 'taken';
  password?: 'withNopass';
  keyPatterns?: string;
  channelPatterns?: string;
  commandRules?: string;
}

export function validateAclForm(
  form: AclFormState,
  takenNames: string[],
  existing: boolean,
): AclFormErrors {
  const errors: AclFormErrors = {};
  const name = form.name.trim();
  if (!name) {
    errors.name = 'required';
  } else if (/\s/.test(name)) {
    errors.name = 'spaces';
  } else if (!existing && takenNames.includes(name)) {
    // Renaming is not offered: an edit writes the account it opened, so a
    // second account under a name already in use would be a surprise.
    errors.name = 'taken';
  }

  if (form.nopass && form.password.trim()) {
    errors.password = 'withNopass';
  }

  const keyPattern = markerOnly(form.keyPatterns, '~');
  if (keyPattern) {
    errors.keyPatterns = keyPattern;
  }
  const channelPattern = markerOnly(form.channelPatterns, '&');
  if (channelPattern) {
    errors.channelPatterns = channelPattern;
  }

  const rule = aclDraft(form).commandRules.find((value) => !isRule(value));
  if (rule) {
    errors.commandRules = rule;
  }
  return errors;
}

/** `~` or `&` on its own names no pattern; the server would refuse it. */
function markerOnly(values: string[], marker: string): string | null {
  return clean(values).find((value) => value === marker) ?? null;
}

/** `+get`, `-set`, `+@read`: a sign and something for it to apply to. */
function isRule(rule: string): boolean {
  return rule.length > 1 && (rule.startsWith('+') || rule.startsWith('-'));
}

/**
 * The category rules worth offering. `+@all` is listed first because it is the
 * one rule an account usually wants before narrowing anything down.
 */
export function categoryRules(categories: string[]): string[] {
  return ['+@all', ...[...categories].sort().map((category) => `+@${category}`)];
}

/**
 * Whether an account can be deleted. The `default` account is the one a
 * connection without credentials logs in as, and the server refuses to remove
 * it, so the button is not offered.
 */
export function canDelete(name: string): boolean {
  return name !== 'default';
}

/** How many rule chips a grid row shows before folding the rest into a count. */
export const ACL_RULE_PREVIEW = 3;

/**
 * The chips one rule column draws, and how many it did not have room for.
 * Three because a row that wraps to a second line of chips makes the rows above
 * it unreadable at a glance; the count keeps the reader certain the list they
 * are looking at is not the whole one, and the opened row shows the rest.
 */
export function aclRulePreview(values: string[]): { shown: string[]; hidden: number } {
  return {
    shown: values.slice(0, ACL_RULE_PREVIEW),
    hidden: Math.max(values.length - ACL_RULE_PREVIEW, 0),
  };
}

/**
 * What the password column says about an account, as the three labels the panel
 * already has. `nopass` wins over any hash still on the account: an `ACL SETUSER
 * nopass` leaves the old hashes in place, and a reader who logs in without one is
 * not using them.
 */
export function aclPasswordState(user: AclUser): 'nopass' | 'set' | 'none' {
  if (user.nopass) {
    return 'nopass';
  }
  return user.passwordHashes.length > 0 ? 'set' : 'none';
}

/**
 * Everything the search box may match on: the account's name, its flags, and
 * every pattern and rule it carries. A reader looking for "who can touch
 * `cache:*`" is asking about a rule, not a name, and the rule columns are what
 * the page is for.
 */
export function aclSearchText(user: AclUser): string {
  return [
    user.name,
    ...user.flags,
    ...user.keyPatterns,
    ...user.channelPatterns,
    ...user.commandRules,
  ]
    .join(' ')
    .toLowerCase();
}

/**
 * Case-insensitive match across those. An empty query hands the caller back the
 * array it passed in, so a keystroke does not rebuild every row and throw away
 * the sort the grid was holding.
 */
export function filterAclUsers(users: AclUser[], query: string): AclUser[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return users;
  }
  return users.filter((user) => aclSearchText(user).includes(needle));
}

/** The words the grid spells its badges with, injected so a workbook reads as the screen does. */
export interface AclSheetLabels {
  on: string;
  off: string;
  nopass: string;
  passwordSet: string;
  passwordNone: string;
  none: string;
}

/** A rule list as the sheet writes it: joined, or the panel's own "none" when empty. */
function joinRules(values: string[], none: string): string {
  return values.length > 0 ? values.join(', ') : none;
}

function passwordLabel(user: AclUser, labels: AclSheetLabels): string {
  switch (aclPasswordState(user)) {
    case 'nopass':
      return labels.nopass;
    case 'set':
      return labels.passwordSet;
    case 'none':
      return labels.passwordNone;
  }
}

/**
 * Sheet rows in the order the grid shows them. The three rule columns carry the
 * whole list rather than the three chips the row folds — the fold exists to keep
 * a row one line tall, not because the rest of the rules are not there, and a
 * workbook a reader is diffing needs what an account can actually do.
 */
export function aclSheetRows(users: AclUser[], labels: AclSheetLabels): (string | number)[][] {
  return users.map((user) => [
    user.name,
    user.enabled ? labels.on : labels.off,
    passwordLabel(user, labels),
    joinRules(user.keyPatterns, labels.none),
    joinRules(user.channelPatterns, labels.none),
    joinRules(user.commandRules, labels.none),
  ]);
}

/**
 * The accounts as data rather than as a picture of the grid: the flags the server
 * set, the hashes it kept, and each rule list whole, so a reader can feed the file
 * back to `ACL SETUSER` without parsing a joined string.
 */
export function aclJson(users: AclUser[]): string {
  const records = users.map((user) => ({
    name: user.name,
    enabled: user.enabled,
    nopass: user.nopass,
    passwordHashes: user.passwordHashes,
    keyPatterns: user.keyPatterns,
    channelPatterns: user.channelPatterns,
    commandRules: user.commandRules,
    flags: user.flags,
  }));
  return `${JSON.stringify(records, null, 2)}\n`;
}
