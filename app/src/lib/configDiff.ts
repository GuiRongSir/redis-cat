/**
 * One `key:value` line of an `INFO` answer.
 *
 * The value is what the server printed after the first colon, kept as text: the
 * page compares strings, and `# Commandstats` arguments carry colons of their
 * own that must survive.
 */
export interface InfoField {
  param: string;
  value: string;
}

/**
 * One `# Section` of an `INFO` answer, with the fields still in the order the
 * server printed them — that order is the reading order, and it is the same on
 * both instances, so the two columns line up section by section.
 */
export interface InfoSection {
  name: string;
  fields: InfoField[];
}

/** Where the server points at itself, for a field printed before any header —
 *  which `INFO` never does, but `parseInfo` must not then lose the line. */
const DEFAULT_SECTION = 'default';

/**
 * `INFO` split into its sections and fields.
 *
 * A line is a header when it opens with `#`, a field when it carries a colon,
 * and nothing else — blank lines and anything unrecognised are skipped. Only the
 * first colon splits: `config_file:/etc/redis.conf` and the `cmdstat_*` counters
 * both contain colons that belong to the value.
 */
export function parseInfo(raw: string): InfoSection[] {
  const sections: InfoSection[] = [];
  let current: InfoSection | null = null;

  for (const source of raw.split(/\r?\n/)) {
    const line = source.trim();
    if (line.length === 0) {
      continue;
    }
    if (line.startsWith('#')) {
      current = { name: line.slice(1).trim() || DEFAULT_SECTION, fields: [] };
      sections.push(current);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    if (!current) {
      current = { name: DEFAULT_SECTION, fields: [] };
      sections.push(current);
    }
    current.fields.push({
      param: line.slice(0, colon).trim(),
      value: line.slice(colon + 1).trim(),
    });
  }

  return sections;
}

/**
 * One parameter as the two instances report it.
 *
 * `left` is what the first instance says and `right` the second; a `null` means
 * that instance does not carry the parameter at all — which happens between two
 * Redis versions, where one reports a counter or a memory split the other never
 * grew. `kind` is how the two answers read side by side: the same value, a
 * value that changed, or a parameter only one of them has.
 */
export interface ConfigDiffRow {
  param: string;
  left: string | null;
  right: string | null;
  kind: ConfigDiffKind;
}

export type ConfigDiffKind = 'same' | 'changed' | 'onlyLeft' | 'onlyRight';

/** One section of the comparison, every field of it kept in the server's order. */
export interface InfoSectionDiff {
  name: string;
  rows: ConfigDiffRow[];
}

/** One instance's answer, section name -> field name -> value. A section
 *  repeated in the text (which `INFO` does not do) merges into the first. */
function indexSections(sections: InfoSection[]): Map<string, Map<string, string>> {
  const index = new Map<string, Map<string, string>>();
  for (const section of sections) {
    let fields = index.get(section.name);
    if (!fields) {
      fields = new Map<string, string>();
      index.set(section.name, fields);
    }
    for (const field of section.fields) {
      fields.set(field.param, field.value);
    }
  }
  return index;
}

/**
 * Both `INFO` answers, aligned field by field and grouped the way the server
 * groups its own report.
 *
 * Every field is returned, agreements included: the table is where a reader
 * finds a parameter they already have in mind, and a page that hides the
 * agreement cannot answer "does this one match". Each row carries its `kind`
 * instead, so the page can tint the cells that disagree and count them.
 *
 * Sections keep the left instance's order, with any section only the right one
 * reports appended in its own; a section holding no field at all is dropped
 * rather than printed empty. Inside a section the order is likewise the
 * server's, not alphabetical — `# Memory` reads as a breakdown, and sorting it
 * would break the arithmetic.
 */
export function diffInfo(left: InfoSection[], right: InfoSection[]): InfoSectionDiff[] {
  const leftIndex = indexSections(left);
  const rightIndex = indexSections(right);
  const names = [
    ...leftIndex.keys(),
    ...[...rightIndex.keys()].filter((name) => !leftIndex.has(name)),
  ];

  const diffed: InfoSectionDiff[] = [];
  for (const name of names) {
    const a = leftIndex.get(name) ?? new Map<string, string>();
    const b = rightIndex.get(name) ?? new Map<string, string>();
    const params = [...a.keys(), ...[...b.keys()].filter((param) => !a.has(param))];

    const rows: ConfigDiffRow[] = [];
    for (const param of params) {
      const leftValue = a.has(param) ? (a.get(param) as string) : null;
      const rightValue = b.has(param) ? (b.get(param) as string) : null;
      let kind: ConfigDiffKind = 'same';
      if (leftValue === null) {
        kind = 'onlyRight';
      } else if (rightValue === null) {
        kind = 'onlyLeft';
      } else if (leftValue !== rightValue) {
        kind = 'changed';
      }
      rows.push({ param, left: leftValue, right: rightValue, kind });
    }

    if (rows.length > 0) {
      diffed.push({ name, rows });
    }
  }

  return diffed;
}

/** How each kind of row reads, for the head's figures and the group counts. */
export interface ConfigDiffSummary {
  same: number;
  changed: number;
  onlyLeft: number;
  onlyRight: number;
  /** Rows that disagree — the figure the page leads with. */
  differing: number;
  /** Every row, agreements included. */
  total: number;
}

export function summarizeDiff(rows: ConfigDiffRow[]): ConfigDiffSummary {
  const summary: ConfigDiffSummary = {
    same: 0,
    changed: 0,
    onlyLeft: 0,
    onlyRight: 0,
    differing: 0,
    total: rows.length,
  };
  for (const row of rows) {
    summary[row.kind] += 1;
  }
  summary.differing = summary.changed + summary.onlyLeft + summary.onlyRight;
  return summary;
}

/// Whether a row belongs under the chosen kind filter. `all` keeps every row the
/// comparison produced, agreements included; a named kind keeps only that kind.
export function matchesKind(row: ConfigDiffRow, kind: ConfigDiffKind | 'all'): boolean {
  return kind === 'all' || row.kind === kind;
}

/** A case-insensitive substring on the parameter name; blank matches every row. */
export function matchesSearch(row: ConfigDiffRow, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (needle.length === 0) {
    return true;
  }
  return row.param.toLowerCase().includes(needle);
}

/**
 * The sections as the filters leave them, in their original shape so the page
 * can keep printing one group after another.
 *
 * A search that names a section (`memory`, `stats`, `keyspace`) keeps the whole
 * of it, whatever its fields are called: the reader asked for that part of the
 * answer, not for a field inside it. A section with nothing left is dropped —
 * an empty heading would only claim the filter found something there.
 */
export function filterSections(
  sections: InfoSectionDiff[],
  kind: ConfigDiffKind | 'all',
  search: string,
): InfoSectionDiff[] {
  const needle = search.trim().toLowerCase();
  const kept: InfoSectionDiff[] = [];
  for (const section of sections) {
    const wholeSection = needle.length > 0 && section.name.toLowerCase().includes(needle);
    const rows = section.rows.filter(
      (row) => matchesKind(row, kind) && (wholeSection || matchesSearch(row, search)),
    );
    if (rows.length > 0) {
      kept.push({ name: section.name, rows });
    }
  }
  return kept;
}

/** One instance as a file names it: the name the reader picked, and the address
 *  it answers at — a name alone can repeat across profiles. */
export interface DiffInstance {
  name: string;
  address: string;
}

/**
 * The filtered comparison as sheet lines, in the order the table prints them.
 *
 * A workbook has no group headings to hang a section under, so the section
 * travels in a column of its own; the kind does too, because the tint that
 * marks a difference on screen has nowhere to go in a spreadsheet. The kind is
 * spelled by the caller, since the file keeps the language it was read in.
 */
export function diffSheetRows(
  sections: InfoSectionDiff[],
  kindLabel: (kind: ConfigDiffKind) => string,
): (string | number)[][] {
  const rows: (string | number)[][] = [];
  for (const section of sections) {
    for (const row of section.rows) {
      rows.push([section.name, row.param, kindLabel(row.kind), row.left ?? '', row.right ?? '']);
    }
  }
  return rows;
}

/**
 * The same rows as data rather than as a picture of the table: the raw `kind`
 * tokens instead of their translated labels, `null` where an instance does not
 * report the parameter, and the pair named so a file opened away from the
 * window still says which server each column came from.
 */
export function diffJson(
  sections: InfoSectionDiff[],
  left: DiffInstance,
  right: DiffInstance,
): string {
  const document = {
    left,
    right,
    sections: sections.map((section) => ({
      name: section.name,
      rows: section.rows.map((row) => ({
        param: row.param,
        left: row.left,
        right: row.right,
        kind: row.kind,
      })),
    })),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
