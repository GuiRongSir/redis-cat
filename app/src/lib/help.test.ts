import { describe, expect, it } from 'vitest';

import { CONSOLE_COMMANDS, REDIS_COMMANDS } from './commands';
import { countHelp, helpSections, helpTable, searchHelp } from './help';
import { en } from '../i18n/locales/en';
import { zh } from '../i18n/locales/zh';

/** A translate that answers with the key, so a row shows where its text comes from. */
const keys = (key: string) => key;

/** A heading fills its first cell and leaves the other three empty. */
const isHeading = (row: string[]) => row[0] !== '' && row.slice(1).every((cell) => cell === '');

describe('helpTable', () => {
  it('heads the table with the four columns, in the console\'s order', () => {
    expect(helpTable(keys).head).toEqual([
      'console.help.head.command',
      'console.help.head.usage',
      'console.help.head.description',
      'console.help.head.example',
    ]);
  });

  it('opens on the console verbs, aliases on their own row', () => {
    const { rows } = helpTable(keys);
    expect(rows[0]).toEqual(['console.help.groups.console', '', '', '']);
    expect(rows[1][0]).toBe('clear, cls');
    expect(rows[2][0]).toBe('history');
    expect(rows[3][0]).toBe('help');
    // The console's verbs are followed by the first heading of the catalog.
    expect(rows[4][0]).toBe('console.help.groups.string');
    expect(rows[5][0]).toBe('APPEND');
  });

  it('gives every command one four-cell row and every group one heading', () => {
    const { rows } = helpTable(keys);
    const commands = rows.filter((row) => !isHeading(row));
    expect(commands).toHaveLength(REDIS_COMMANDS.length + CONSOLE_COMMANDS.length);
    expect(commands.every((row) => row.length === 4 && row.every((cell) => cell !== ''))).toBe(
      true,
    );
    const groups = rows.filter(isHeading).map((row) => row[0]);
    expect(groups[0]).toBe('console.help.groups.console');
    expect(new Set(groups).size).toBe(groups.length);
  });

  it('lists the catalog in its own order inside the groups', () => {
    const { rows } = helpTable(keys);
    const names = rows.filter((row) => !isHeading(row)).map((row) => row[0]);
    const catalog = REDIS_COMMANDS.map((command) => command.name);
    expect(names.slice(CONSOLE_COMMANDS.length)).toEqual(catalog);
    // GET and SET are in the table, one row each.
    expect(names.filter((name) => name === 'GET')).toHaveLength(1);
    expect(names.filter((name) => name === 'SET')).toHaveLength(1);
  });
});

describe('help sections', () => {
  const groups = [...new Set(REDIS_COMMANDS.map((command) => command.group))];

  it('cuts the catalog into the console verbs and the server groups', () => {
    const sections = helpSections(keys);
    expect(sections.map((section) => section.group)).toEqual(['console', ...groups]);
    expect(sections[0].entries[0]).toEqual({
      name: 'clear, cls',
      usage: 'clear',
      description: 'console.help.locals.clear',
      example: 'clear',
    });
    expect(countHelp(sections)).toBe(CONSOLE_COMMANDS.length + REDIS_COMMANDS.length);
  });
});

describe('searchHelp', () => {
  const sections = helpSections(keys);

  it('leaves the catalog alone when nothing is asked', () => {
    expect(searchHelp(sections, '   ')).toBe(sections);
  });

  it('matches a command by its name, whatever the case', () => {
    const names = searchHelp(sections, 'get').flatMap((section) =>
      section.entries.map((entry) => entry.name),
    );
    expect(names).toContain('GET');
    expect(names).not.toContain('SET');
  });

  it('reads the other columns, and drops the groups left empty', () => {
    // A full translation key matches one command's wording and no other cell.
    const found = searchHelp(sections, 'console.help.commands.SETEX');
    expect(found).toHaveLength(1);
    expect(found[0].group).toBe('string');
    expect(found[0].entries.map((entry) => entry.name)).toEqual(['SETEX']);
    expect(searchHelp(sections, 'nothing-here')).toEqual([]);
  });
});

describe('help wording', () => {
  const locales = [
    ['en', en],
    ['zh', zh],
  ] as const;

  it('describes every catalog command, and nothing else', () => {
    const names = REDIS_COMMANDS.map((command) => command.name).sort();
    for (const [locale, dictionary] of locales) {
      const words = dictionary.console.help.commands as Record<string, string>;
      expect(Object.keys(words).sort(), locale).toEqual(names);
      expect(Object.values(words).every((word) => word.trim() !== ''), locale).toBe(true);
    }
  });

  it('describes every console verb', () => {
    const ids = CONSOLE_COMMANDS.map((command) => command.id).sort();
    for (const [locale, dictionary] of locales) {
      const words = dictionary.console.help.locals as Record<string, string>;
      expect(Object.keys(words).sort(), locale).toEqual(ids);
    }
  });

  it('names every group the table draws', () => {
    const groups = ['console', ...new Set(REDIS_COMMANDS.map((command) => command.group))].sort();
    for (const [locale, dictionary] of locales) {
      const words = dictionary.console.help.groups as Record<string, string>;
      expect(Object.keys(words).sort(), locale).toEqual(groups);
    }
  });
});
