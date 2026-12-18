import { CONSOLE_COMMANDS, REDIS_COMMANDS, type CommandGroup, type RedisCommand } from './commands';

/** Column heads and rows, the shape the terminal's `table` message carries. */
export interface HelpTable {
  head: string[];
  rows: string[][];
}

/** The console's own verbs and the server's catalog, in one namespace. */
export type HelpGroup = CommandGroup | 'console';

/** One command: what to type, what it takes, what it means, what it looks like. */
export interface HelpEntry {
  /** What to type. A console verb keeps its aliases on the same line. */
  name: string;
  usage: string;
  description: string;
  example: string;
}

/** A group of commands under one heading. */
export interface HelpSection {
  group: HelpGroup;
  label: string;
  entries: HelpEntry[];
}

/** Groups in the order the catalog lists them, without repeating one. */
function groupsOf(commands: RedisCommand[]): CommandGroup[] {
  const found: CommandGroup[] = [];
  for (const command of commands) {
    if (!found.includes(command.group)) {
      found.push(command.group);
    }
  }
  return found;
}

/**
 * Everything the console answers, cut into its groups: the console's own verbs
 * first, then each group of the server's catalog in its own order. Both the
 * transcript table and the reference window are drawn from this one list, so
 * the two can never come to disagree about what the console supports.
 *
 * The wording comes in as a translate function: the command names and argument
 * shapes are the server's, but what each command does is prose, and prose is
 * per locale.
 */
export function helpSections(t: (key: string) => string): HelpSection[] {
  const sections: HelpSection[] = [
    {
      group: 'console',
      label: t('console.help.groups.console'),
      entries: CONSOLE_COMMANDS.map((command) => ({
        name: [command.name, ...command.aliases].join(', '),
        usage: command.usage,
        description: t(`console.help.locals.${command.id}`),
        example: command.example,
      })),
    },
  ];
  for (const group of groupsOf(REDIS_COMMANDS)) {
    sections.push({
      group,
      label: t(`console.help.groups.${group}`),
      entries: REDIS_COMMANDS.filter((command) => command.group === group).map((command) => ({
        name: command.name,
        usage: command.usage,
        description: t(`console.help.commands.${command.name}`),
        example: command.example,
      })),
    });
  }
  return sections;
}

/**
 * The sections cut down to what a search finds. Every cell is searched, because
 * a reader may remember a command's shape or what it does rather than its name.
 * A section with nothing left in it is dropped, so the headings drawn from this
 * list are only ever the ones that hold a match.
 */
export function searchHelp(sections: HelpSection[], query: string): HelpSection[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return sections;
  }
  return sections
    .map((section) => ({
      ...section,
      entries: section.entries.filter((entry) =>
        [entry.name, entry.usage, entry.description, entry.example].some((cell) =>
          cell.toLowerCase().includes(needle),
        ),
      ),
    }))
    .filter((section) => section.entries.length > 0);
}

/** How many commands a set of sections holds. */
export function countHelp(sections: HelpSection[]): number {
  return sections.reduce((count, section) => count + section.entries.length, 0);
}

/**
 * The catalog as the rows of a terminal table. The `help` verb opens the window
 * instead of printing this, but a table is still a reply the transcript can
 * hold and the terminal can draw, so the builder stays as the way to make one.
 *
 * A group leads its commands as a row that fills only the first cell — the
 * terminal draws that one as a heading rather than as a command with three
 * empty columns.
 */
export function helpTable(t: (key: string) => string): HelpTable {
  const rows: string[][] = [];
  for (const section of helpSections(t)) {
    rows.push([section.label, '', '', '']);
    for (const entry of section.entries) {
      rows.push([entry.name, entry.usage, entry.description, entry.example]);
    }
  }
  return {
    head: [
      t('console.help.head.command'),
      t('console.help.head.usage'),
      t('console.help.head.description'),
      t('console.help.head.example'),
    ],
    rows,
  };
}
