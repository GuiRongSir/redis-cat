import { describe, expect, it } from 'vitest';

import {
  baseName,
  joinFolder,
  exportFileName,
  historyJson,
  historySheetRows,
  taskSheetRows,
  tasksJson,
  type ExportableTask,
} from './export';
import type { OperationRecord, OperationStatus } from './types';

/** Local timestamps: an export is written in the clock the user reads. */
function at(day: number, hour = 9, minute = 5, second = 0): number {
  return new Date(2026, 9, day, hour, minute, second, 0).getTime();
}

function record(id: string, patch: Partial<OperationRecord> = {}): OperationRecord {
  return {
    id,
    connId: 'conn-1',
    connName: 'Local',
    db: 2,
    kind: 'setString',
    key: `key:${id}`,
    detail: null,
    status: 'ok',
    createdAt: at(21, 14, 22),
    ...patch,
  };
}

const labels = {
  header: ['操作', '状态', '键名', '详情', '连接', '库', '时间'],
  kind: (kind: string) => (kind === 'setString' ? '设置值' : kind),
  status: (status: OperationStatus) => (status === 'ok' ? '成功' : '失败'),
};

describe('exported sheet', () => {
  it('lays the records out column for column as the grid does', () => {
    const [row] = historySheetRows([record('1')], labels);
    expect(row).toEqual(['设置值', '成功', 'key:1', '', 'Local', 2, '2026-10-21 14:22:00']);
  });

  it('makes the database the only numeric column in the sheet', () => {
    const [row] = historySheetRows([record('1')], labels);
    expect(typeof row[5]).toBe('number');
    expect(typeof row[1]).toBe('string');
  });

  it('leaves a record with no key or detail as empty cells rather than null', () => {
    const [row] = historySheetRows([record('1', { key: null, detail: null })], labels);
    expect(row[2]).toBe('');
    expect(row[3]).toBe('');
  });

  it('writes the time fixed-width, which is what lets a sheet sort it as text', () => {
    const [early, late] = historySheetRows(
      [record('1', { createdAt: at(9, 8, 5, 3) }), record('2', { createdAt: at(21, 14, 22) })],
      labels,
    );
    expect(early[6]).toBe('2026-10-09 08:05:03');
    expect(early[6] < (late[6] as string)).toBe(true);
  });
});

describe('exported document', () => {
  it('keeps the raw kind and status tokens a script would match on', () => {
    const [entry] = JSON.parse(historyJson([record('1', { status: 'error' })])) as Array<
      Record<string, unknown>
    >;
    expect(entry).toMatchObject({ kind: 'setString', status: 'error', connName: 'Local', db: 2 });
  });

  it('carries both the epoch stamp and an ISO one, and leaves an absent key null', () => {
    const [entry] = JSON.parse(
      historyJson([record('1', { key: null, detail: '{"code":1}' })]),
    ) as Array<Record<string, unknown>>;
    expect(entry.key).toBeNull();
    expect(entry.detail).toBe('{"code":1}');
    expect(typeof entry.createdAt).toBe('number');
    expect(String(entry.createdAtIso)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('prints one record per entry, indented, and ends the file with a newline', () => {
    const text = historyJson([record('1'), record('2')]);
    expect(text.startsWith('[\n  {\n')).toBe(true);
    expect(text.endsWith(']\n')).toBe(true);
    expect(text.split('\n').filter((line) => line === '    "id": "1",')).toHaveLength(1);
  });
});

function task(patch: Partial<ExportableTask> = {}): ExportableTask {
  return {
    id: 'task-1',
    kind: 'migrate',
    status: 'running',
    label: '运行中',
    title: 'Orders',
    from: 'Local · db0',
    to: 'Remote · db3',
    total: 200,
    done: 50,
    startedAt: at(21, 14, 22),
    finishedAt: null,
    ...patch,
  };
}

const taskLabels = {
  header: [
    '类型',
    '状态',
    '任务',
    '来源',
    '目标',
    '进度',
    '开始时间',
    '结束时间',
  ],
  kind: (kind: string) => (kind === 'migrate' ? '键迁移' : kind),
};

describe('exported task sheet', () => {
  it('lays the rows out as the task grid reads them', () => {
    const [row] = taskSheetRows([task()], taskLabels);
    expect(row).toEqual([
      '键迁移',
      '运行中',
      'Orders',
      'Local · db0',
      'Remote · db3',
      25,
      '2026-10-21 14:22:00',
      '',
    ]);
  });

  it('keeps progress a number, capped, and leaves a missing figure empty', () => {
    const [settled, idle] = taskSheetRows(
      [task({ done: 400, total: 200 }), task({ done: 0, total: 0 })],
      taskLabels,
    );
    expect(settled[5]).toBe(100);
    expect(idle[5]).toBe('');
  });

  it('writes the end it already has beside the one still open', () => {
    const [row] = taskSheetRows([task({ finishedAt: at(21, 15, 30) })], taskLabels);
    expect(row[7]).toBe('2026-10-21 15:30:00');
  });
});

describe('exported task document', () => {
  it('keeps the raw tokens and leaves an open end null, with both stamps', () => {
    const [entry] = JSON.parse(tasksJson([task()])) as Array<Record<string, unknown>>;
    expect(entry).toMatchObject({
      id: 'task-1',
      kind: 'migrate',
      status: 'running',
      source: 'Local · db0',
      target: 'Remote · db3',
      total: 200,
      done: 50,
      finishedAt: null,
      finishedAtIso: null,
    });
    expect(String(entry.startedAtIso)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('leaves a row with nowhere to go with a null target', () => {
    const [entry] = JSON.parse(tasksJson([task({ to: null })])) as Array<
      Record<string, unknown>
    >;
    expect(entry.target).toBeNull();
  });
});

describe('export file name', () => {
  it('carries the local day and second so two runs on one day differ', () => {
    expect(exportFileName(at(21, 14, 22), 'xlsx')).toBe('rediscat-history-2026-10-21-142200.xlsx');
    expect(exportFileName(at(21, 14, 22), 'json')).toBe('rediscat-history-2026-10-21-142200.json');
    expect(exportFileName(at(21, 14, 22, 3), 'json')).toBe('rediscat-history-2026-10-21-142203.json');
  });

  it('adds the connection when one is known', () => {
    expect(exportFileName(at(21, 14, 22, 3), 'xlsx', 'slowlog', 'Production')).toBe(
      'rediscat-slowlog-Production-2026-10-21-142203.xlsx',
    );
  });

  it('keeps unicode names but drops characters a file cannot hold', () => {
    expect(exportFileName(at(21, 14, 22, 3), 'csv', 'clients', '本地/测试:库')).toBe(
      'rediscat-clients-本地测试库-2026-10-21-142203.csv',
    );
    expect(exportFileName(at(21, 14, 22, 3), 'csv', 'clients', '***')).toBe(
      'rediscat-clients-2026-10-21-142203.csv',
    );
  });
});

describe('saved path', () => {
  it('shows a toast the file name and not the whole path', () => {
    expect(baseName('/Users/guirong/Downloads/rediscat-history-2026-10-21.xlsx')).toBe(
      'rediscat-history-2026-10-21.xlsx',
    );
    expect(baseName('C:\\Users\\guirong\\Desktop\\log.json')).toBe('log.json');
  });

  it('keeps a name whole when the panel gave back only one', () => {
    expect(baseName('log.json')).toBe('log.json');
  });

  it('moves a name under the folder the picker answered', () => {
    expect(joinFolder('/Users/guirong/Downloads', 'rediscat-keys.json')).toBe(
      '/Users/guirong/Downloads/rediscat-keys.json',
    );
    expect(joinFolder('/Users/guirong/Downloads/', 'rediscat-keys.json')).toBe(
      '/Users/guirong/Downloads/rediscat-keys.json',
    );
  });

  it('keeps the separator a Windows path arrived with', () => {
    expect(joinFolder('C:\\Users\\guirong\\Desktop', 'log.csv')).toBe(
      'C:\\Users\\guirong\\Desktop\\log.csv',
    );
  });
});
