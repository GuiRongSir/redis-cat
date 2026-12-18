//! The server's client list seen as data rather than as a panel: how a duration
//! reads, which rows a filter keeps, and how the list leaves the app.
//!
//! `CLIENT LIST` reports `age` and `idle` as whole seconds in text fields, so
//! every function here starts by turning one of those back into a number.

import type { ClientInfo } from './types';

/** The line past which a bare clock wants a day count written in front of it. */
const DAY_SECONDS = 86_400;

/**
 * The seconds `CLIENT LIST` reports as text. A value that is not a number counts
 * as none rather than as `NaN`, because one `NaN` in a sort key quietly wrecks
 * the ordering of every row around it.
 */
export function clientSeconds(value: string): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
}

const pad = (value: number): string => String(value).padStart(2, '0');

/**
 * How long something has been up: `05:03:44` under a day, then a day count with
 * the whole clock still behind it — `20天 02:38:58`. Past a day the reader needs
 * the division done, but the seconds stay because `idle` is what a kill decision
 * is made on, and "twenty days, and it last moved three seconds ago" is one
 * sentence. `dayLabel` localizes the unit (`天` / `d`).
 *
 * This is the shape `formatTtlCountdown` already writes for a countdown, and it is
 * deliberately not that function: a countdown drops the hour segment under an
 * hour because a key about to expire reads better as `49:24`, while two columns of
 * connection durations need every row the same width to be scanned vertically.
 * The other duration function, `formatUptime`, compresses to two buckets
 * (`20天/2小时`), which would cost this column its seconds.
 */
export function formatElapsed(seconds: number, dayLabel: string): string {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const days = Math.floor(whole / DAY_SECONDS);
  const hours = Math.floor((whole % DAY_SECONDS) / 3_600);
  const minutes = Math.floor((whole % 3_600) / 60);
  const clock = `${pad(hours)}:${pad(minutes)}:${pad(whole % 60)}`;
  return days > 0 ? `${days}${dayLabel} ${clock}` : clock;
}

/** How long this connection has been up, already spelled for reading. */
export function clientAge(client: ClientInfo, dayLabel: string): string {
  return formatElapsed(clientSeconds(client.age), dayLabel);
}

/** How long it has been doing nothing, which is the figure a reader kills by. */
export function clientIdle(client: ClientInfo, dayLabel: string): string {
  return formatElapsed(clientSeconds(client.idle), dayLabel);
}

/**
 * The connection's id as a number, for sorting. The server holds it as text, so a
 * column sorted on the text would order `100` before `21`.
 */
export function clientIdValue(client: ClientInfo): number {
  return clientSeconds(client.id);
}

/**
 * Everything the search box is allowed to match on. The name still counts although
 * the grid has no column for it — a reader who knows a client by the name it set
 * should still find it, and the opened row shows what it matched on. The numeric
 * fields are left out: nobody looks for a client by typing how long it has been up,
 * and `05:03:44` is not what the row was built from.
 */
export function clientSearchText(client: ClientInfo): string {
  return [client.id, client.addr, client.name, client.cmd].join(' ').toLowerCase();
}

/**
 * Case-insensitive match across those four. An empty query hands the caller back
 * the array it passed in, so a keystroke does not rebuild every row and throw away
 * the sort the grid was holding.
 */
export function filterClients(clients: ClientInfo[], query: string): ClientInfo[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return clients;
  }
  return clients.filter((client) => clientSearchText(client).includes(needle));
}

/**
 * Sheet rows in the order the grid shows them, with the two durations written as
 * the grid reads them — the point of the workbook is to look like the screen it
 * came from, units and all. The name is not in it, because the grid has no column
 * for it either — `clientsJson` is where that field belongs.
 */
export function clientSheetRows(
  clients: ClientInfo[],
  dayLabel: string,
): (string | number)[][] {
  return clients.map((client) => [
    client.id,
    client.addr,
    client.db,
    clientAge(client, dayLabel),
    clientIdle(client, dayLabel),
    client.cmd,
  ]);
}

/**
 * The same rows as data rather than as a picture of the grid: the duration the
 * screen showed and the raw seconds behind it, so a reader can sort or diff the
 * file without parsing a duration string.
 */
export function clientsJson(clients: ClientInfo[], dayLabel: string): string {
  const records = clients.map((client) => ({
    id: client.id,
    addr: client.addr,
    name: client.name,
    db: client.db,
    flags: client.flags,
    ageSeconds: clientSeconds(client.age),
    ageElapsed: clientAge(client, dayLabel),
    idleSeconds: clientSeconds(client.idle),
    idleElapsed: clientIdle(client, dayLabel),
    lastCommand: client.cmd,
  }));
  return `${JSON.stringify(records, null, 2)}\n`;
}
