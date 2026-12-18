import { beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import { layoutPanes, tileLayout } from '../lib/consoleLayout';
import { api } from '../lib/ipc';
import type { CommandResult, IpcError, LicenseInfo } from '../lib/types';
import { useEditionStore } from './edition';
import {
  defaultPanes,
  formatCommandValue,
  resetsConnection,
  useConsoleStore,
} from './console';

vi.mock('../lib/ipc', () => ({
  api: {
    consoleExec: vi.fn(),
    historyQuery: vi.fn().mockResolvedValue({ rows: [], total: 0 }),
    historyDelete: vi.fn().mockResolvedValue(0),
    historyClear: vi.fn().mockResolvedValue(0),
  },
  toIpcError: (error: unknown) =>
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as IpcError)
      : {
          code: 'internal',
          message: String(error instanceof Error ? error.message : String(error)),
          detail: null,
          retryable: false,
        },
  isIpcError: () => false,
}));

function reply(value: CommandResult['value'], elapsedMs = 2): CommandResult {
  return { elapsedMs, value };
}

/** A console on a standalone connection whose profile opens on db0. */
const CONSOLE = { id: 'a', db: 0, cluster: false };

function basicInfo(): LicenseInfo {
  return {
    edition: 'basic',
    capabilities: {
      importExport: false,
      multiTab: false,
      customUi: false,
      batch: false,
      batchManagement: false,
      resultExport: false,
      connectionImport: false,
      versionHistory: false,
    },
    activatedAt: 0,
    limits: {
      batchDelete: 0,
      batchTtl: 10,
      batchCopyMove: 10,
      batchRename: 10,
      migrateRate: 50,
      migrateKeys: 5000,
      migrateRunKeys: 10,
      archiveImport: 10,
      archiveExport: 10,
      rdbRestore: 10,
      rdbExport: 0,
      resultExportRows: 0,
      maxBulkJobs: 1,
      maxMigrateJobs: 1,
      maxArchiveJobs: 1,
      consolePanes: 2,
      favoriteKeys: 20,
      historyKeys: 20,
    },
    codeId: null,
    code: null,
    expiresAt: 0,
    deviceHash: 'device',
    lastCheckedAt: 0,
  };
}

describe('formatCommandValue', () => {
  it('formats scalars like a terminal', () => {
    expect(formatCommandValue({ kind: 'status', value: 'OK' })).toBe('OK');
    expect(formatCommandValue({ kind: 'integer', value: 42 })).toBe('(integer) 42');
    expect(formatCommandValue({ kind: 'empty' })).toBe('(nil)');
    expect(formatCommandValue({ kind: 'error', message: 'oops' })).toBe('(error) oops');
  });

  it('numbers array items and indents nested replies', () => {
    const text = formatCommandValue({
      kind: 'array',
      value: [
        { kind: 'string', value: 'one' },
        { kind: 'array', value: [{ kind: 'integer', value: 2 }] },
      ],
    });
    expect(text).toContain('1) one');
    expect(text).toContain('2)');
    expect(text).toContain('(integer) 2');
  });

  it('renders empty containers explicitly', () => {
    expect(formatCommandValue({ kind: 'array', value: [] })).toBe('(empty array)');
    expect(formatCommandValue({ kind: 'map', value: [] })).toBe('(empty map)');
  });
});

describe('resetsConnection', () => {
  it('recognises the bare command in either case', () => {
    expect(resetsConnection('RESET')).toBe(true);
    expect(resetsConnection('  reset  ')).toBe(true);
  });

  it('leaves the commands that only share the word alone', () => {
    expect(resetsConnection('SLOWLOG RESET')).toBe(false);
    expect(resetsConnection('CONFIG RESETSTAT')).toBe(false);
    expect(resetsConnection('RESET now')).toBe(false);
  });
});

describe('console store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useConsoleStore.setState({
      linesByConn: {},
      dbByConn: {},
      panesByConn: {},
      activeByConn: {},
      layoutByConn: {},
      history: [],
      running: false,
    });
  });

  it('run appends the input line and the formatted reply', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(
      reply({ kind: 'string', value: 'value' }, 5),
    );
    await useConsoleStore.getState().run(CONSOLE, 'GET key');
    const state = useConsoleStore.getState();
    const { running } = state;
    const lines = state.linesByConn.a;
    expect(running).toBe(false);
    expect(lines).toHaveLength(2);
    expect(lines[0].kind).toBe('input');
    expect(lines[1].text).toBe('value');
    expect(lines[1].elapsedMs).toBe(5);
  });

  it('run records failures as error lines without throwing', async () => {
    vi.mocked(api.consoleExec).mockRejectedValue(new Error('unknown command'));
    await useConsoleStore.getState().run(CONSOLE, 'NOPE 1');
    const state = useConsoleStore.getState();
    const { running } = state;
    const lines = state.linesByConn.a;
    expect(running).toBe(false);
    expect(lines[1].kind).toBe('error');
    expect(lines[1].text).toBe('unknown command');
  });

  it('localizes the app\'s own error codes but keeps internal diagnostics', async () => {
    vi.mocked(api.consoleExec).mockRejectedValue({
      code: 'readOnly',
      message: 'Del is a write command and the connection is read-only',
      detail: null,
      retryable: false,
    } satisfies IpcError);
    await useConsoleStore.getState().run(CONSOLE, 'DEL key');
    expect(useConsoleStore.getState().linesByConn.a[1].text).toBe(i18n.t('errors.readOnly'));
  });

  it('dedupes and front-inserts history, keeping the newest 50', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    await useConsoleStore.getState().run(CONSOLE, 'PING');
    await useConsoleStore.getState().run(CONSOLE, 'INFO');
    await useConsoleStore.getState().run(CONSOLE, 'ping');
    const { history } = useConsoleStore.getState();
    expect(history[0]).toBe('ping');
    expect(history).toContain('PING');
    expect(history).toHaveLength(3);
  });

  it('ignores blank input', async () => {
    await useConsoleStore.getState().run(CONSOLE, '   ');
    expect(api.consoleExec).not.toHaveBeenCalled();
    expect(useConsoleStore.getState().linesByConn.a ?? []).toHaveLength(0);
  });

  it('clear empties the transcript but keeps history', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    await useConsoleStore.getState().run(CONSOLE, 'DBSIZE');
    useConsoleStore.getState().clear('a');
    expect(useConsoleStore.getState().linesByConn.a ?? []).toHaveLength(0);
    expect(useConsoleStore.getState().history).toHaveLength(1);
  });

  it('reset empties the transcript and returns to the profile database', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    await useConsoleStore.getState().run(CONSOLE, 'SELECT 2');
    useConsoleStore.getState().reset('a');
    expect(useConsoleStore.getState().linesByConn.a ?? []).toHaveLength(0);
    expect(useConsoleStore.getState().dbByConn.a).toBeUndefined();
    // A reset is not a reason to lose what was typed before it.
    expect(useConsoleStore.getState().history).toHaveLength(1);
    await useConsoleStore.getState().run(CONSOLE, 'DBSIZE');
    expect(api.consoleExec).toHaveBeenCalledWith('a', 0, 'DBSIZE');
  });

  it('forgetDatabase drops the pointer but keeps the transcript', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    await useConsoleStore.getState().run(CONSOLE, 'SELECT 2');
    useConsoleStore.getState().forgetDatabase('a');
    expect(useConsoleStore.getState().dbByConn.a).toBeUndefined();
    // A server-side reset does not erase what the console already showed.
    expect(useConsoleStore.getState().linesByConn.a?.length).toBeGreaterThan(0);
  });

  it('the typed clear command wipes the transcript and never reaches the server', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    await useConsoleStore.getState().run(CONSOLE, 'DBSIZE');
    vi.mocked(api.consoleExec).mockClear();
    await useConsoleStore.getState().run(CONSOLE, 'clear');
    expect(api.consoleExec).not.toHaveBeenCalled();
    // Not even the echo of `clear` itself survives.
    expect(useConsoleStore.getState().linesByConn.a ?? []).toHaveLength(0);
    expect(useConsoleStore.getState().history[0]).toBe('clear');
  });

  it('cls is an alias for clear', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    await useConsoleStore.getState().run(CONSOLE, 'DBSIZE');
    vi.mocked(api.consoleExec).mockClear();
    await useConsoleStore.getState().run(CONSOLE, 'CLS');
    expect(api.consoleExec).not.toHaveBeenCalled();
    expect(useConsoleStore.getState().linesByConn.a ?? []).toHaveLength(0);
  });

  it('history answers locally with the numbered command list', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    await useConsoleStore.getState().run(CONSOLE, 'PING');
    await useConsoleStore.getState().run(CONSOLE, 'history');
    expect(api.consoleExec).toHaveBeenCalledTimes(1);
    const lines = useConsoleStore.getState().linesByConn.a ?? [];
    expect(lines[lines.length - 1]).toMatchObject({
      kind: 'reply',
      text: '1) PING\n2) history',
    });
  });

  it('help answers locally and leaves the catalog to the window', async () => {
    await useConsoleStore.getState().run(CONSOLE, 'help');
    expect(api.consoleExec).not.toHaveBeenCalled();
    const lines = useConsoleStore.getState().linesByConn.a ?? [];
    // The line stays in the record; the catalog itself is not printed into the
    // transcript, since the console opens it in a window of its own.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'input', text: 'help' });
    expect(lines[0].table).toBeUndefined();
    expect(useConsoleStore.getState().history[0]).toBe('help');
  });

  it('help leaves an argument for the server, which knows the word too', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(
      reply({ kind: 'error', message: 'ERR unknown subcommand' }),
    );
    await useConsoleStore.getState().run(CONSOLE, 'HELP GET');
    expect(api.consoleExec).toHaveBeenCalledWith('a', 0, 'HELP GET');
  });

  it('only a bare verb is a local command; arguments still go to the server', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'error', message: 'ERR unknown command' }));
    await useConsoleStore.getState().run(CONSOLE, 'CLEAR key:1');
    expect(api.consoleExec).toHaveBeenCalledWith('a', 0, 'CLEAR key:1');
  });

  it('select moves the console without sending the command', async () => {
    await useConsoleStore.getState().run(CONSOLE, 'SELECT 2');
    expect(api.consoleExec).not.toHaveBeenCalled();
    expect(useConsoleStore.getState().dbByConn.a).toBe(2);
    expect(useConsoleStore.getState().linesByConn.a).toMatchObject([
      { kind: 'input', text: 'SELECT 2' },
      { kind: 'reply', text: 'OK' },
    ]);
  });

  it('a later command runs on the database the console was moved to', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    await useConsoleStore.getState().run(CONSOLE, 'select 7');
    await useConsoleStore.getState().run(CONSOLE, 'DBSIZE');
    expect(api.consoleExec).toHaveBeenCalledWith('a', 7, 'DBSIZE');
  });

  it('writes down the database each echo ran on, so the transcript keeps its prompts', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    await useConsoleStore.getState().run(CONSOLE, 'PING');
    await useConsoleStore.getState().run(CONSOLE, 'SELECT 2');
    await useConsoleStore.getState().run(CONSOLE, 'DBSIZE');
    const echoes = (useConsoleStore.getState().linesByConn.a ?? [])
      .filter((line) => line.kind === 'input')
      .map((line) => [line.text, line.db]);
    // `SELECT 2` itself belongs to the database it was typed at.
    expect(echoes).toEqual([
      ['PING', 0],
      ['SELECT 2', 0],
      ['DBSIZE', 2],
    ]);
  });

  it('a cluster keeps SELECT for the server to refuse', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(
      reply({ kind: 'error', message: 'ERR SELECT is not allowed in cluster mode' }),
    );
    await useConsoleStore.getState().run({ ...CONSOLE, cluster: true }, 'SELECT 2');
    expect(api.consoleExec).toHaveBeenCalledWith('a', 0, 'SELECT 2');
    expect(useConsoleStore.getState().dbByConn.a).toBeUndefined();
  });

  it('a malformed SELECT is left to the server, and moves nothing', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(
      reply({ kind: 'error', message: 'ERR invalid DB index' }),
    );
    await useConsoleStore.getState().run(CONSOLE, 'SELECT *');
    expect(api.consoleExec).toHaveBeenCalledWith('a', 0, 'SELECT *');
    expect(useConsoleStore.getState().dbByConn.a).toBeUndefined();
  });
});

describe('console terminals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useEditionStore.setState({ info: null });
    useConsoleStore.setState({
      linesByConn: {},
      dbByConn: {},
      panesByConn: {},
      activeByConn: {},
      layoutByConn: {},
      history: [],
      running: false,
    });
  });

  it('starts with the connection as its only terminal', () => {
    expect(defaultPanes('a')).toEqual([{ id: 'a', index: 1 }]);
    // Nothing is recorded until a second terminal or a typed line needs it.
    expect(useConsoleStore.getState().panesByConn.a).toBeUndefined();
    expect(useConsoleStore.getState().newPane('a')).toBe('a#2');
    expect(useConsoleStore.getState().panesByConn.a).toEqual([
      { id: 'a', index: 1 },
      { id: 'a#2', index: 2 },
    ]);
  });

  it('the basic edition allows at most two terminals per connection', () => {
    useEditionStore.setState({ info: basicInfo() });
    expect(useConsoleStore.getState().newPane('a')).toBe('a#2');
    expect(useConsoleStore.getState().newPane('a')).toBe('a#2');
    expect(useConsoleStore.getState().panesByConn.a).toHaveLength(2);
  });

  it('each terminal keeps its own transcript, prompt and database', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    useConsoleStore.getState().newPane('a');
    await useConsoleStore.getState().run({ ...CONSOLE, pane: 'a#2' }, 'SELECT 3');
    await useConsoleStore.getState().run({ ...CONSOLE, pane: 'a#2' }, 'DBSIZE');
    const state = useConsoleStore.getState();
    expect(state.linesByConn.a).toBeUndefined();
    expect(state.linesByConn['a#2']).toHaveLength(4);
    expect(state.dbByConn.a).toBeUndefined();
    expect(state.dbByConn['a#2']).toBe(3);
    // The socket is still the connection's, whichever terminal asked.
    expect(api.consoleExec).toHaveBeenCalledWith('a', 3, 'DBSIZE');
  });

  it('a new terminal takes the caret and splits the one it was asked from', () => {
    useConsoleStore.getState().newPane('a');
    expect(useConsoleStore.getState().activeByConn.a).toBe('a#2');
    useConsoleStore.getState().newPane('a');
    expect(useConsoleStore.getState().panesByConn.a?.map((pane) => pane.id)).toEqual([
      'a',
      'a#2',
      'a#3',
    ]);
    const layout = useConsoleStore.getState().layoutByConn.a;
    expect(layout && layoutPanes(layout)).toEqual(['a', 'a#2', 'a#3']);
    // The first split halved the row; the second divided only the side it came
    // from, so the terminal beside it kept the room it had.
    expect(layout).toMatchObject({ kind: 'split', direction: 'row', ratio: 0.5 });
    expect(layout).toMatchObject({ second: { kind: 'split', ratio: 0.5 } });
  });

  it('a closed terminal leaves its name behind for the next one', () => {
    useConsoleStore.getState().newPane('a');
    useConsoleStore.getState().newPane('a');
    useConsoleStore.getState().closePane('a', 'a#2');
    expect(useConsoleStore.getState().panesByConn.a?.map((pane) => pane.index)).toEqual([1, 3]);
    expect(useConsoleStore.getState().newPane('a')).toBe('a#2');
  });

  it('closing a terminal drops its record and gives the caret to a neighbour', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    useConsoleStore.getState().newPane('a');
    await useConsoleStore.getState().run({ ...CONSOLE, pane: 'a#2' }, 'PING');
    useConsoleStore.getState().closePane('a', 'a#2');
    const state = useConsoleStore.getState();
    expect(state.panesByConn.a).toEqual([{ id: 'a', index: 1 }]);
    expect(state.linesByConn['a#2']).toBeUndefined();
    expect(state.activeByConn.a).toBe('a');
  });

  it('closing every terminal opens the first one again, empty', async () => {
    vi.mocked(api.consoleExec).mockResolvedValue(reply({ kind: 'status', value: 'OK' }));
    useConsoleStore.getState().newPane('a');
    await useConsoleStore.getState().run({ ...CONSOLE, pane: 'a#2' }, 'SELECT 3');
    await useConsoleStore.getState().run(CONSOLE, 'PING');
    useConsoleStore.getState().closeAllPanes('a');
    const state = useConsoleStore.getState();
    expect(state.panesByConn.a).toEqual([{ id: 'a', index: 1 }]);
    expect(state.activeByConn.a).toBe('a');
    expect(state.linesByConn).toEqual({});
    expect(state.dbByConn).toEqual({});
    // A console of one terminal has nothing to divide.
    expect(state.layoutByConn.a).toEqual({ kind: 'pane', id: 'a' });
  });

  it('a console that never recorded its terminals comes back as one', () => {
    useConsoleStore.getState().closeAllPanes('a');
    expect(useConsoleStore.getState().panesByConn.a).toEqual([{ id: 'a', index: 1 }]);
    expect(useConsoleStore.getState().activeByConn.a).toBe('a');
  });

  it('the last terminal cannot be closed and a console has no ceiling', () => {
    useConsoleStore.getState().closePane('a', 'a');
    expect(useConsoleStore.getState().panesByConn.a).toBeUndefined();
    // The row divides whatever it has: a console takes one more terminal for as
    // long as the reader asks for one.
    for (let added = 0; added < 12; added += 1) {
      expect(useConsoleStore.getState().newPane('a')).toEqual(expect.any(String));
    }
    expect(useConsoleStore.getState().panesByConn.a).toHaveLength(13);
  });

  it('remembers the share each side of a branch takes', () => {
    useConsoleStore.getState().newPane('a');
    const layout = useConsoleStore.getState().layoutByConn.a;
    const branch = layout?.kind === 'split' ? layout.id : '';
    useConsoleStore.getState().setSplitRatio('a', branch, 0.3);
    expect(useConsoleStore.getState().layoutByConn.a).toMatchObject({ id: branch, ratio: 0.3 });
    // Moving the line is not a reason to lose a terminal.
    expect(useConsoleStore.getState().panesByConn.a).toHaveLength(2);
  });

  it('splits a named terminal downward and draws the new one under it', () => {
    useConsoleStore.getState().newPane('a', { paneId: 'a', direction: 'column' });
    const state = useConsoleStore.getState();
    expect(state.layoutByConn.a).toMatchObject({ kind: 'split', direction: 'column', ratio: 0.5 });
    expect(state.panesByConn.a?.map((pane) => pane.id)).toEqual(['a', 'a#2']);
  });

  it('closing a terminal closes its branch into the side that is left', () => {
    useConsoleStore.getState().newPane('a');
    useConsoleStore.getState().newPane('a');
    useConsoleStore.getState().closePane('a', 'a#3');
    expect(useConsoleStore.getState().layoutByConn.a).toEqual({
      kind: 'split',
      id: 'split:a+a#2',
      direction: 'row',
      ratio: 0.5,
      first: { kind: 'pane', id: 'a' },
      second: { kind: 'pane', id: 'a#2' },
    });
    useConsoleStore.getState().closePane('a', 'a#2');
    expect(useConsoleStore.getState().layoutByConn.a).toEqual({ kind: 'pane', id: 'a' });
  });

  it('names no two branches alike after a terminal is closed and added again', () => {
    useConsoleStore.getState().newPane('a');
    useConsoleStore.getState().newPane('a');
    useConsoleStore.getState().closePane('a', 'a#2');
    // The name a closed terminal leaves behind is handed to the next one, and
    // the branches above it must not still answer to it.
    useConsoleStore.getState().newPane('a');
    const layout = useConsoleStore.getState().layoutByConn.a;
    const ids = layout ? tileLayout(layout).dividers.map((line) => line.id) : [];
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
