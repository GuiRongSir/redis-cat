import { describe, expect, it } from 'vitest';

import { formatStreamTime, streamFieldsJson, streamFieldsPrettyJson, streamIdKey } from './stream';

describe('stream fields', () => {
  it('renders fields as one JSON object string', () => {
    expect(streamFieldsJson([{ field: 'f1', value: '2' }])).toBe('{"f1":"2"}');
    expect(
      streamFieldsJson([
        { field: 'f1', value: 'say "hi"' },
        { field: 'f2', value: 'plain' },
      ]),
    ).toBe('{"f1":"say \\"hi\\"","f2":"plain"}');
  });

  it('keeps repeated field names', () => {
    expect(
      streamFieldsJson([
        { field: 'f', value: 'one' },
        { field: 'f', value: 'two' },
      ]),
    ).toBe('{"f":"one","f":"two"}');
  });

  it('indents the same object for the detail pane', () => {
    expect(
      streamFieldsPrettyJson([
        { field: 'f1', value: '2' },
        { field: 'f2', value: 'plain' },
      ]),
    ).toBe('{\n  "f1": "2",\n  "f2": "plain"\n}');
    expect(streamFieldsPrettyJson([])).toBe('{}');
  });
});

describe('stream ids', () => {
  it('reads the clock part into a local date and time', () => {
    const ms = new Date(2026, 10, 26, 21, 23, 55, 407).getTime();
    expect(formatStreamTime(`${ms}-0`)).toBe('2026-11-26 21:23:55.407');
  });

  it('keeps an id that is not a clock blank', () => {
    expect(formatStreamTime('not-an-id')).toBe('');
  });

  it('orders by milliseconds and then by sequence', () => {
    expect(streamIdKey('1000-2') > streamIdKey('1000-1')).toBe(true);
    expect(streamIdKey('1001-0') > streamIdKey('1000-99')).toBe(true);
    expect(streamIdKey('not-an-id')).toBe('');
  });
});
