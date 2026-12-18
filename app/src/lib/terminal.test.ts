import { describe, expect, it } from 'vitest';

import type { ConsoleLine } from '../store/console';
import {
  cellWidth,
  clipToCells,
  commandHtml,
  echoHtml,
  escapeHtml,
  parseJsonValue,
  PROMPT_NAME_CELLS,
  replayMessages,
  replyMessages,
} from './terminal';

function line(over: Partial<ConsoleLine> & Pick<ConsoleLine, 'id' | 'kind' | 'text'>): ConsoleLine {
  return { elapsedMs: null, ...over };
}

describe('escapeHtml', () => {
  it('escapes every character that would start markup or end an attribute', () => {
    expect(escapeHtml('<script>&"\'')).toBe('&lt;script&gt;&amp;&quot;&#39;');
  });

  it('keeps a quoted value readable but inert', () => {
    expect(escapeHtml('SET gremlin "a<b"')).toBe('SET gremlin &quot;a&lt;b&quot;');
  });
});

describe('commandHtml', () => {
  it('marks the leading word as the command and leaves the arguments alone', () => {
    expect(commandHtml('GET mykey')).toBe('<span class="t-cmd-key">GET</span> mykey');
  });

  it('marks an option out from the arguments', () => {
    expect(commandHtml('CONFIG SET maxmemory 100mb --cluster-enabled')).toBe(
      '<span class="t-cmd-key">CONFIG</span> SET maxmemory 100mb '
        + '<span class="t-cmd-arg">--cluster-enabled</span>',
    );
  });

  it('escapes inside the markup it adds, so a quoted value cannot become a tag', () => {
    expect(commandHtml('GET "<b>&"')).toBe(
      '<span class="t-cmd-key">GET</span> &quot;&lt;b&gt;&amp;&quot;',
    );
  });

  it('keeps a multi-line command on as many terminal lines', () => {
    expect(commandHtml('EVAL\nreturn 1\n')).toBe(
      '<span class="t-cmd-key">EVAL</span><br/><span class="t-cmd-key">return</span> 1<br/>',
    );
  });

  it('keeps the spacing a typed line had, and paints nothing for an empty one', () => {
    expect(commandHtml('   GET   k')).toBe('   <span class="t-cmd-key">GET</span>   k');
    expect(commandHtml('')).toBe('');
  });

  it('echoes the prompt and the command through the same formatter', () => {
    expect(echoHtml('db0', '>', 'GET "<k>"')).toBe(
      'db0&gt;<span class="t-cmd-key">GET</span> &quot;&lt;k&gt;&quot;',
    );
  });
});

describe('replayMessages', () => {
  /** The prompt a line ran at, the way the console panel builds it. */
  const at = (db?: number) => `db${db ?? 0}>`;

  it('replays an echo as html, since the terminal turns cmdLine into text', () => {
    const messages = replayMessages(at, '', [
      line({ id: 1, kind: 'input', text: 'PING', db: 0 }),
    ]);
    expect(messages).toEqual([
      {
        type: 'html',
        content: 'db0&gt;<span class="t-cmd-key">PING</span>',
        favoriteCommand: 'PING',
      },
    ]);
  });

  it('writes each echo under the prompt it ran at, not the one in force now', () => {
    const messages = replayMessages(at, '', [
      line({ id: 1, kind: 'input', text: 'SET k v', db: 0 }),
      line({ id: 2, kind: 'input', text: 'SELECT 2', db: 0 }),
      line({ id: 3, kind: 'input', text: 'GET k', db: 2 }),
    ]);
    expect(messages.map((message) => String(message.content).split('&gt;')[0])).toEqual([
      'db0',
      'db0',
      'db2',
    ]);
  });

  it('replays a reply with its round trip beside it', () => {
    const messages = replayMessages(at, '', [
      line({ id: 1, kind: 'input', text: 'PING', db: 0 }),
      line({ id: 2, kind: 'reply', text: 'PONG', elapsedMs: 0.4 }),
      line({ id: 3, kind: 'error', text: 'DENIED' }),
    ]);
    expect(messages[1]).toEqual({ type: 'normal', content: 'PONG', class: undefined, tag: '<1 ms' });
    expect(messages[2]).toEqual({ type: 'normal', content: 'DENIED', class: 'error', tag: undefined });
  });
});

describe('replyMessages', () => {
  it('drops the echoes the terminal already drew', () => {
    const replies = replyMessages([
      line({ id: 1, kind: 'input', text: 'DBSIZE' }),
      line({ id: 2, kind: 'reply', text: '(integer) 12', elapsedMs: 2 }),
    ]);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ content: '(integer) 12', tag: '2 ms' });
  });

  it('prints a blank transcript as no messages at all', () => {
    expect(replyMessages([])).toEqual([]);
  });

  it('hands a table reply to the terminal as a table, live and replayed', () => {
    const table = { head: ['Command', 'Usage'], rows: [['GET', 'GET key']] };
    const stored = [line({ id: 1, kind: 'reply', text: '', table })];
    expect(replyMessages(stored)).toEqual([{ type: 'table', content: table }]);
    expect(replayMessages(() => 'p0>', '', stored)).toEqual([{ type: 'table', content: table }]);
  });
});

describe('parseJsonValue', () => {
  it('reads a stored document as the object it is', () => {
    expect(parseJsonValue('{"name":"rediscat","ok":true}')).toEqual({
      name: 'rediscat',
      ok: true,
    });
  });

  it('takes a document that only looks wrapped in whitespace', () => {
    expect(parseJsonValue('\n  [1,2]  \n')).toEqual([1, 2]);
  });

  it('leaves the replies a terminal already reads on its own', () => {
    for (const text of ['(nil)', '(integer) 12', '1) "a"', 'PONG', '120', '"a"', 'true', 'null']) {
      expect(parseJsonValue(text), text).toBeUndefined();
    }
  });

  it('leaves a truncated document as text rather than half a tree', () => {
    expect(parseJsonValue('{"name":"rediscat"')).toBeUndefined();
    expect(parseJsonValue('{"bad":01}')).toBeUndefined();
  });

  it('refuses to parse a payload too large to be read as a tree', () => {
    const huge = `{"k":"${'x'.repeat(300_000)}"}`;
    expect(parseJsonValue(huge)).toBeUndefined();
  });
});

describe('a JSON reply', () => {
  it('travels as json so the terminal folds it into a tree', () => {
    const replies = replyMessages([
      line({ id: 1, kind: 'reply', text: '{"a":1}', elapsedMs: 3 }),
    ]);
    expect(replies).toEqual([{ type: 'json', content: { a: 1 } }]);
  });

  it('stays text when it is an error carrying json', () => {
    const replies = replyMessages([line({ id: 1, kind: 'error', text: '{"a":1}' })]);
    expect(replies[0]).toMatchObject({ type: 'normal', class: 'error' });
  });

  it('replays as a tree, since json survives the terminal\'s type filter', () => {
    const messages = replayMessages(() => 'db0>', '', [
      line({ id: 1, kind: 'reply', text: '[1,2]', elapsedMs: 1 }),
    ]);
    expect(messages[0]).toEqual({ type: 'json', content: [1, 2] });
  });
});

describe('cellWidth', () => {
  it('counts an ascii name one column to the character', () => {
    expect(cellWidth('redis-prod-01')).toBe(13);
  });

  it('counts a chinese name two columns to the character', () => {
    expect(cellWidth('生产集群')).toBe(8);
  });

  it('counts fullwidth digits and emoji as two, and marks that add nothing', () => {
    expect(cellWidth('１２')).toBe(4);
    expect(cellWidth('😀')).toBe(2);
    expect(cellWidth('e\u0301')).toBe(1);
    expect(cellWidth('a\uFE0F')).toBe(1);
  });
});

describe('clipToCells', () => {
  it('leaves text that already fits untouched, ellipsis included', () => {
    expect(clipToCells('db0', 40)).toBe('db0');
    expect(clipToCells('redis', 5)).toBe('redis');
  });

  it('cuts at the last whole character and stays inside the budget', () => {
    // Eight columns of room left after the ellipsis takes one: four
    // ideographs, and the fifth is dropped rather than shown half.
    const clipped = clipToCells('本地本地本地本地', 9);
    expect(clipped).toBe('本地本地…');
    expect(cellWidth(clipped)).toBe(9);
  });

  it('never splits a pair-width character down a column', () => {
    // Six columns of budget, five of them usable once the ellipsis takes one:
    // the third ideograph does not fit, so it is dropped rather than halved.
    expect(clipToCells('生产集群名称', 6)).toBe('生产…');
  });

  it('holds a chinese and an ascii name to the same width, not the same length', () => {
    const ascii = clipToCells('a'.repeat(60), PROMPT_NAME_CELLS);
    const cjk = clipToCells('本'.repeat(60), PROMPT_NAME_CELLS);
    // The ascii name fills all forty columns; an ideograph cannot be split to
    // reach the last odd one, so a chinese name lands a column short of it.
    expect(cellWidth(ascii)).toBe(PROMPT_NAME_CELLS);
    expect(cellWidth(cjk)).toBe(PROMPT_NAME_CELLS - 1);
    expect(ascii).toHaveLength(PROMPT_NAME_CELLS);
    expect(cjk).toHaveLength(20);
  });
});
