//! What a pasted line says about a server, read back into the fields the
//! connection form asks for.
//!
//! The clipboard is where an address usually arrives from: a console prints
//! `redis://…`, a runbook hands over a `redis-cli` command, a chat message
//! leaves `10.0.0.5:6379` in it. All of those carry the same four facts — the
//! host, the port, the user and the secret — so they are narrowed onto one
//! shape here rather than taught to the dialog one by one. Anything the text
//! does not say stays null: a blank is a field the reader fills, not a guess.

import type { EndpointKind } from './types';

/** A connection as the pasted text describes it. */
export interface ParsedConnection {
  endpoint: EndpointKind;
  /** The host to dial; empty for a socket, which has none. */
  host: string;
  /** The port named, or null when the text named none. */
  port: number | null;
  socketPath: string | null;
  username: string | null;
  password: string | null;
  /** `rediss://` is the one scheme that says the handshake is encrypted. */
  tls: boolean;
}

/** Why a text holds no usable connection, in the terms the dialog says it. */
export type ConnectionTextProblem = 'empty' | 'unknown' | 'port' | 'path';

/** What reading a text gave: a connection, or the reason it gave none. */
export type ConnectionTextResult =
  | { connection: ParsedConnection; problem: null }
  | { connection: null; problem: ConnectionTextProblem };

const FOUND = (connection: ParsedConnection): ConnectionTextResult => ({
  connection,
  problem: null,
});

const MISSED = (problem: ConnectionTextProblem): ConnectionTextResult => ({
  connection: null,
  problem,
});

/** The schemes that name a socket file rather than a host. */
const SOCKET_SCHEMES = new Set(['unix', 'redis-socket', 'redis+unix']);

/**
 * A link anywhere in the text. Trailing punctuation a sentence left attached
 * (`…:6379).`) is trimmed before the address is read, and an empty tail is
 * kept — `unix://` alone says which part of itself the text left out.
 */
const LINK = /(?:redis|rediss|redis-socket|redis\+unix|unix):\/\/[^\s"'<>`]*/i;

const IPV4 = '(?:\\d{1,3}\\.){3}\\d{1,3}';

/** A host a pasted line can be trusted to mean: a loopback name, an address, or
 *  a dotted name. A bare word is deliberately not one — `hello` is not a host. */
const HOST = `(?:localhost|${IPV4}|[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+)`;

/** An address inside a sentence; the host shape is what keeps `22:46:37` out. */
const ADDRESS = new RegExp(`(${HOST}):(\\d{1,5})\\b`);

const BARE_HOST = new RegExp(`^${HOST}$`);

/** The four flags a `redis-cli` line carries its address in. */
const CLI_FLAGS = new Set(['-h', '--host', '-p', '--port', '-a', '--pass', '--password', '--user']);

/** Percent-decoding that leaves malformed input as it was typed. */
function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `user:pass`, `:pass` or a lone `user` — the userinfo Redis URIs carry. */
function parseUserInfo(auth: string): Pick<ParsedConnection, 'username' | 'password'> {
  if (!auth) {
    return { username: null, password: null };
  }
  const colon = auth.indexOf(':');
  if (colon < 0) {
    return { username: decode(auth) || null, password: null };
  }
  return {
    username: decode(auth.slice(0, colon)) || null,
    password: decode(auth.slice(colon + 1)) || null,
  };
}

/**
 * `host:port`, `[::1]:port`, or a bare host. A port outside 1–65535 refuses the
 * whole address rather than quietly dialling the default: the text would then
 * be describing something this client cannot reach. The reason travels with the
 * refusal, so the dialog can say which part it could not read.
 */
type SplitAddress =
  | { host: string; port: number | null; problem: null }
  | { host: null; port: null; problem: 'host' | 'port' };

function splitHostPort(value: string): SplitAddress {
  const text = value.trim();
  if (!text) {
    return { host: null, port: null, problem: 'host' };
  }
  let host = text;
  let portText = '';
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close < 0) {
      return { host: null, port: null, problem: 'host' };
    }
    host = text.slice(1, close);
    const after = text.slice(close + 1);
    if (after.startsWith(':')) {
      portText = after.slice(1);
    } else if (after !== '') {
      return { host: null, port: null, problem: 'host' };
    }
  } else {
    const colon = text.lastIndexOf(':');
    if (colon >= 0) {
      // A bare IPv6 address carries several colons and no port.
      if (text.indexOf(':') !== colon) {
        return { host: null, port: null, problem: 'host' };
      }
      host = text.slice(0, colon);
      portText = text.slice(colon + 1);
    }
  }
  if (!host) {
    return { host: null, port: null, problem: 'host' };
  }
  if (portText === '') {
    return { host, port: null, problem: null };
  }
  const port = /^\d{1,5}$/.test(portText) ? Number(portText) : null;
  if (port === null || port < 1 || port > 65535) {
    return { host: null, port: null, problem: 'port' };
  }
  return { host, port, problem: null };
}

function tcp(
  address: { host: string; port: number | null },
  rest: Omit<ParsedConnection, 'endpoint' | 'host' | 'port' | 'socketPath'>,
): ParsedConnection {
  return {
    endpoint: 'tcp',
    host: address.host,
    port: address.port,
    socketPath: null,
    ...rest,
  };
}

/** One `scheme://…` link, split into the parts a connection is made of. */
function parseLink(raw: string): ConnectionTextResult {
  const link = raw.replace(/[),.;]+$/, '');
  const split = link.indexOf('://');
  if (split <= 0) {
    return MISSED('unknown');
  }
  const scheme = link.slice(0, split).toLowerCase();
  const rest = link.slice(split + 3);
  const cut = rest.search(/[/?#]/);
  const authority = cut < 0 ? rest : rest.slice(0, cut);
  const path = cut < 0 ? '' : rest.slice(cut);

  if (SOCKET_SCHEMES.has(scheme)) {
    // `unix:///tmp/redis.sock` leaves the path after an empty authority, while
    // `redis-socket://var/run/redis.sock` splits it across the two.
    const joined = `${authority}${path}`.split(/[?#]/)[0] ?? '';
    const socketPath = decode(joined.startsWith('/') ? joined : `/${joined}`);
    if (socketPath === '/') {
      return MISSED('path');
    }
    return FOUND({
      endpoint: 'unix',
      host: '',
      port: null,
      socketPath,
      username: null,
      password: null,
      tls: false,
    });
  }

  const at = authority.lastIndexOf('@');
  const address = splitHostPort(at < 0 ? authority : authority.slice(at + 1));
  if (address.problem) {
    return MISSED(address.problem === 'port' ? 'port' : 'unknown');
  }
  return FOUND(
    tcp(address, {
      ...parseUserInfo(at < 0 ? '' : authority.slice(0, at)),
      tls: scheme === 'rediss',
    }),
  );
}

/** Quotes a shell line may have wrapped a value in. */
function unquote(value: string): string {
  if (value.length >= 2 && /^["']/.test(value) && value.endsWith(value[0]!)) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * `redis-cli -h 10.0.0.5 -p 6380 -a secret --user app`, as a runbook or a
 * colleague writes it. `-u` carries a whole link, so it is read as one. Null
 * means the text is not a command at all, which leaves the loose address scan
 * to look at it.
 */
function parseCommand(text: string): ConnectionTextResult | null {
  if (!/(?:^|\s)redis-cli(?:\s|$)/i.test(text)) {
    return null;
  }
  const tokens = (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(unquote);
  let host = '';
  let port: number | null = null;
  let username: string | null = null;
  let password: string | null = null;
  let tls = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const next = tokens[index + 1];
    if (!CLI_FLAGS.has(token) && token !== '-u' && token !== '--uri') {
      continue;
    }
    if (next === undefined) {
      break;
    }
    index += 1;
    switch (token) {
      case '-h':
      case '--host':
        host = next;
        break;
      case '-p':
      case '--port': {
        const named = /^\d{1,5}$/.test(next) ? Number(next) : null;
        if (named === null || named < 1 || named > 65535) {
          return MISSED('port');
        }
        port = named;
        break;
      }
      case '-a':
      case '--pass':
      case '--password':
        password = next;
        break;
      case '--user':
        username = next;
        break;
      default: {
        // A link is the whole address, so it fills anything the flags before
        // it left open rather than replacing what they already said.
        const linked = parseLink(next);
        if (linked.problem === 'port' || linked.problem === 'path') {
          return linked;
        }
        const connection = linked.connection;
        if (!connection) {
          break;
        }
        if (connection.endpoint === 'unix') {
          return FOUND(connection);
        }
        host = connection.host || host;
        port = connection.port ?? port;
        username = connection.username ?? username;
        password = connection.password ?? password;
        tls = connection.tls || tls;
        break;
      }
    }
  }

  if (!host) {
    return null;
  }
  const address = splitHostPort(host);
  if (address.problem) {
    return MISSED(address.problem === 'port' ? 'port' : 'unknown');
  }
  // `-h` may itself carry the port (`-h 10.0.0.5:6380`), and `-p` fills in
  // when it does not.
  return FOUND(
    tcp({ host: address.host, port: address.port ?? port }, { username, password, tls }),
  );
}

/** The facts a link can carry, as a saved connection holds them. */
export interface ConnectionLink {
  endpoint: EndpointKind;
  host: string;
  port: number;
  socketPath: string | null;
  username: string | null;
  /**
   * The secret as the link carries it: the sealed text this app writes
   * (`cb1:…`), never the password itself. The reader opens it before the form
   * sees it, so a copied link hands over the password without any window ever
   * holding one in the clear.
   */
  secret?: string | null;
  /** Whether the handshake is encrypted; `rediss://` is how a link says so. */
  tls: boolean;
}

/**
 * Write a connection out as the one shape the parse dialog reads back: a link
 * that names the same endpoint, host, port, user, secret and TLS. The secret is
 * whatever the caller holds sealed — the password slot of a link is the one
 * place the scheme keeps it, so it rides there, and the reader opens it.
 */
export function formatConnectionText(link: ConnectionLink): string {
  if (link.endpoint === 'unix' && link.socketPath) {
    // A socket link says everything it means with the file path, and the reader
    // joins everything before that path into it — there is no slot for a
    // secret here that would survive being read back.
    return `unix://${link.socketPath}`;
  }
  const scheme = link.tls ? 'rediss' : 'redis';
  // The userinfo is percent-encoded, or a `@` in a name would split the
  // authority in the wrong place when it is read back. A link with a secret but
  // no user still writes `:secret@`, which reads as a password with no user.
  const user = link.username ? encodeURIComponent(link.username) : '';
  const auth = link.secret ? `${user}:${encodeURIComponent(link.secret)}@` : user ? `${user}@` : '';
  // A bare IPv6 address has to be bracketed, or its colons read as a port.
  const host = link.host.includes(':') ? `[${link.host}]` : link.host;
  return `${scheme}://${auth}${host}:${link.port}`;
}

/**
 * Read whatever the text holds as a connection, or say which part of it could
 * not be read. A link wins over a command, and both win over a loose address,
 * because each is the more specific description of the same server.
 */
export function parseConnectionText(text: string): ConnectionTextResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return MISSED('empty');
  }

  const link = LINK.exec(trimmed);
  if (link) {
    return parseLink(link[0]);
  }

  const command = parseCommand(trimmed);
  if (command) {
    return command;
  }

  // A single token is an address on its own; only one that reads as a host is
  // taken, so a copied word does not become one.
  if (!/\s/.test(trimmed)) {
    const address = splitHostPort(trimmed);
    if (address.problem) {
      return MISSED(address.problem === 'port' ? 'port' : 'unknown');
    }
    if (address.port !== null || BARE_HOST.test(address.host)) {
      return FOUND(tcp(address, { username: null, password: null, tls: false }));
    }
    return MISSED('unknown');
  }

  const loose = ADDRESS.exec(trimmed);
  if (loose) {
    const address = splitHostPort(`${loose[1]}:${loose[2]}`);
    if (address.problem) {
      return MISSED(address.problem === 'port' ? 'port' : 'unknown');
    }
    return FOUND(tcp(address, { username: null, password: null, tls: false }));
  }
  return MISSED('unknown');
}
