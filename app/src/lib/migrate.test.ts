import { describe, expect, it } from 'vitest';

import {
  buildRequest,
  formatDuration,
  formToTask,
  migrateOutcome,
  migratePercent,
  migrateRunMarkdown,
  normalizeGlob,
  normalizeLimit,
  parkedRate,
  runElapsed,
  sameDatabase,
  skipMovesNothing,
  splitConflicts,
  targetTooOld,
  taskToForm,
  versionVerdict,
  EMPTY_UUID,
  type MigrationForm,
} from './migrate';
import type {
  MigrateRun,
  MigrateTask,
  MigrationEstimate,
  MigrationSettledEvent,
} from './types';

function form(over: Partial<MigrationForm> = {}): MigrationForm {
  return {
    sourceId: 'source-1',
    sourceDb: 0,
    targetId: 'target-1',
    targetDb: 1,
    pattern: '',
    conflict: 'skip',
    mode: 'payload',
    keepTtl: true,
    keysPerSecond: 2000,
    verify: true,
    limit: 0,
    allDbs: false,
    ...over,
  };
}

function estimate(sourceVersion: string, targetVersion: string): MigrationEstimate {
  return {
    keys: 10,
    bytes: 20,
    occupied: 0,
    sampled: 10,
    sourceVersion,
    targetVersion,
  };
}

function settled(over: Partial<MigrationSettledEvent> = {}): MigrationSettledEvent {
  return {
    job: 'job-1',
    taskId: 'task-1',
    total: 30,
    scanned: 30,
    moved: 30,
    skipped: 0,
    failed: 0,
    bytes: 100,
    conflicts: [],
    failures: [],
    failuresTruncated: false,
    done: true,
    cancelled: false,
    cursor: 0,
    resumable: false,
    error: null,
    ...over,
  };
}

function task(over: Partial<MigrateTask> = {}): MigrateTask {
  return {
    id: 'task-1',
    name: 'orders',
    sourceId: 'source-1',
    sourceName: 'A',
    sourceDb: 3,
    targetId: 'target-1',
    targetName: 'B',
    targetDb: 7,
    pattern: 'user:*',
    conflict: 'replace',
    mode: 'rebuild',
    keepTtl: false,
    keysPerSecond: 500,
    verify: false,
    limit: 2000,
    allDbs: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...over,
  };
}

function run(over: Partial<MigrateRun> = {}): MigrateRun {
  return {
    id: 'job-1',
    taskId: 'task-1',
    status: 'partial',
    startedAt: 1_700_000_200_000,
    finishedAt: 1_700_000_265_000,
    total: 120,
    scanned: 120,
    moved: 110,
    skipped: 5,
    failed: 5,
    bytes: 8192,
    cursor: 0,
    resumedFrom: 'job-0',
    error: null,
    conflicts: ['user:7'],
    failures: [{ key: 'user:9', reason: 'WRONGTYPE' }],
    failuresTruncated: false,
    ...over,
  };
}

describe('glob and limit normalization', () => {
  it('treats a blank glob as the whole database', () => {
    expect(normalizeGlob('')).toBeNull();
    expect(normalizeGlob('   ')).toBeNull();
    expect(normalizeGlob(' user:* ')).toBe('user:*');
  });

  it('treats a zero limit as no limit', () => {
    expect(normalizeLimit(0)).toBeNull();
    expect(normalizeLimit(-5)).toBeNull();
    expect(normalizeLimit(500)).toBe(500);
  });

  it('carries the form into a request with the agreed total', () => {
    const request = buildRequest(form({ pattern: ' log:* ', limit: 0 }), 1200);
    expect(request.pattern).toBe('log:*');
    expect(request.limit).toBeNull();
    expect(request.expectedKeys).toBe(1200);
    expect(request.mode).toBe('payload');
    expect(request.allDbs).toBe(false);
    expect(buildRequest(form({ allDbs: true }), 0).allDbs).toBe(true);
    expect(buildRequest(form({ mode: 'rebuild' }), 0).mode).toBe('rebuild');
  });
});

describe('ends a walk can move between', () => {
  it('refuses to read and write one database', () => {
    expect(sameDatabase(form({ sourceId: 'same', targetId: 'same', sourceDb: 3, targetDb: 3 }))).toBe(
      true,
    );
    expect(sameDatabase(form({ sourceId: 'same', targetId: 'same', sourceDb: 3, targetDb: 5 }))).toBe(
      false,
    );
    expect(
      sameDatabase(
        form({ sourceId: 'same', targetId: 'same', sourceDb: 3, targetDb: 5, allDbs: true }),
      ),
    ).toBe(true);
  });

  it('calls skipping across two databases on one server a no-op', () => {
    const across = form({ sourceId: 'same', targetId: 'same', sourceDb: 3, targetDb: 5 });
    expect(skipMovesNothing(across)).toBe(true);
    expect(skipMovesNothing({ ...across, conflict: 'replace' })).toBe(false);
  });

  it('refuses a parked rate and lets zero through', () => {
    expect(parkedRate(form({ keysPerSecond: 5 }))).toBe(true);
    expect(parkedRate(form({ keysPerSecond: 0 }))).toBe(false);
    expect(parkedRate(form({ keysPerSecond: 10 }))).toBe(false);
  });
});

describe('cross-version risk', () => {
  it('names a destination older than the source', () => {
    expect(targetTooOld(estimate('7.2.4', '6.2.0'))).toBe(true);
    expect(targetTooOld(estimate('8.0.0', '7.4.1'))).toBe(true);
  });

  it('leaves a destination as new or newer alone', () => {
    expect(targetTooOld(estimate('7.2.4', '7.2.4'))).toBe(false);
    expect(targetTooOld(estimate('7.2.4', '8.0.0'))).toBe(false);
  });

  it('refuses to guess when a version is not three numbers', () => {
    expect(targetTooOld(estimate('', '7.2.0'))).toBe(false);
    expect(targetTooOld(estimate('7.2', '7'))).toBe(false);
    expect(targetTooOld(estimate('8.0.1', '7.2'))).toBe(false);
  });

  it('still reads a build suffix as a version', () => {
    expect(targetTooOld(estimate('7.2.4-rc1', '6.2.0'))).toBe(true);
    expect(targetTooOld(estimate('7.2.4', '7.2.4-1'))).toBe(false);
  });

  it('reads a patch difference as the same format', () => {
    expect(targetTooOld(estimate('7.4.3', '7.4.0'))).toBe(false);
    expect(targetTooOld(estimate('7.4.0', '7.4.3'))).toBe(false);
    expect(targetTooOld(estimate('7.4.3', '6.2.6'))).toBe(true);
  });

  it('tells an unknown version apart from a compatible one', () => {
    expect(versionVerdict(null, '7.2.0')).toBe('unknown');
    expect(versionVerdict('7.4.3', '')).toBe('unknown');
    expect(versionVerdict('7.4.3', '7.2.0')).toBe('tooOld');
    expect(versionVerdict('7.4.3', '7.4.0')).toBe('ok');
    expect(versionVerdict('7.4.3', '8.0.0')).toBe('ok');
  });
});

describe('progress and outcome', () => {
  it('clamps the meter to its own total', () => {
    expect(migratePercent(0, 0)).toBe(0);
    expect(migratePercent(5, 10)).toBe(50);
    expect(migratePercent(30, 10)).toBe(100);
  });

  it('reads each settled walk as its own line', () => {
    expect(migrateOutcome(settled())).toBe('done');
    expect(migrateOutcome(settled({ error: 'boom' }))).toBe('error');
    expect(migrateOutcome(settled({ conflicts: ['user:7'] }))).toBe('partial');
    expect(
      migrateOutcome(settled({ done: false, cancelled: true, resumable: true, cursor: 4096 })),
    ).toBe('stopped');
    expect(migrateOutcome(settled({ done: false, cancelled: true }))).toBe('cancelled');
  });

  it('bounds the conflicts it lists', () => {
    const { shown, hidden } = splitConflicts(['a', 'b', 'c', 'd', 'e']);
    expect(shown).toEqual(['a', 'b', 'c']);
    expect(hidden).toBe(2);
  });
});

describe('a saved task', () => {
  it('opens as the form it was written from', () => {
    const form = taskToForm(task());
    expect(form.pattern).toBe('user:*');
    expect(form.limit).toBe(2000);
    expect(form.mode).toBe('rebuild');
    expect(taskToForm(task({ pattern: null, limit: null })).pattern).toBe('');
    expect(taskToForm(task({ pattern: null, limit: null })).limit).toBe(0);
    expect(taskToForm(task({ allDbs: true })).allDbs).toBe(true);
  });

  it('is written back trimmed, with the ends named as they are now', () => {
    const saved = formToTask(
      '  orders  ',
      form({ pattern: '  log:* ', limit: 0, mode: 'payload' }),
      { sourceName: 'A', targetName: 'B' },
    );
    expect(saved.name).toBe('orders');
    expect(saved.pattern).toBe('log:*');
    expect(saved.limit).toBeNull();
    expect(saved.mode).toBe('payload');
    expect(saved.id).toBe(EMPTY_UUID);
    expect(saved.createdAt).toBe(0);
  });

  it('keeps its id and stamps when it is only being edited', () => {
    const base = task();
    const saved = formToTask(
      base.name,
      taskToForm(base),
      { sourceName: 'A', targetName: 'B' },
      base,
    );
    expect(saved.id).toBe(base.id);
    expect(saved.createdAt).toBe(base.createdAt);
    expect(saved.updatedAt).toBe(base.updatedAt);
  });
});

describe('a run report', () => {
  it('measures a settled run and leaves a walking one open', () => {
    expect(runElapsed(run())).toBe(65_000);
    expect(runElapsed(run({ finishedAt: null }))).toBeNull();
    expect(runElapsed(run({ finishedAt: 1_700_000_199_000 }))).toBe(0);
  });

  it('reads a duration in the shortest form that still says how long', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(42_000)).toBe('42s');
    expect(formatDuration(185_000)).toBe('3m 05s');
    expect(formatDuration(7_800_000)).toBe('2h 10m');
  });

  it('carries the task, the run and every key that failed into one document', () => {
    const text = migrateRunMarkdown(task(), run(), words, 'zh-CN');
    expect(text).toContain('# 迁移报告：orders');
    expect(text).toContain('- 来源实例：A · db 3');
    expect(text).toContain('- 目标实例：B · db 7');
    expect(text).toContain('- 状态：部分完成');
    expect(text).toContain('- 用时：1m 05s');
    expect(text).toContain('- 键模式：user:*');
    expect(text).toContain('- 遇到同名键时：覆盖');
    expect(text).toContain('- 迁移方式：按值重建');
    expect(text).toContain('## 迁移结果');
    expect(text).toContain('- 已迁移：110');
    expect(text).toContain('## 失败明细（1）');
    expect(text).toContain('- `user:9` — WRONGTYPE');
    expect(text).toContain('## 同名冲突（1）');
    expect(text).toContain('- `user:7`');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('names every database as the end it is', () => {
    const text = migrateRunMarkdown(task({ allDbs: true }), run(), words, 'zh-CN');
    expect(text).toContain('- 来源实例：A · 所有库');
    expect(text).toContain('- 目标实例：B · 所有库');
  });
});

/** The locale files' own words, for a report built outside a React tree. */
function words(key: string, vars?: Record<string, string | number>): string {
  const table: Record<string, string> = {
    'migrate.report.title': '迁移报告：{{name}}',
    'migrate.report.sep': '：',
    'migrate.report.source': '来源实例',
    'migrate.report.target': '目标实例',
    'migrate.report.status': '状态',
    'migrate.report.started': '开始时间',
    'migrate.report.finished': '完成时间',
    'migrate.report.rules': '迁移规则',
    'migrate.report.result': '迁移结果',
    'migrate.report.total': '预计总数',
    'migrate.report.scanned': '已扫描',
    'migrate.report.failures': '失败明细（{{n}}）',
    'migrate.report.conflicts': '同名冲突（{{n}}）',
    'migrate.report.none': '无',
    'migrate.report.resumed': '接续自运行',
    'migrate.report.error': '错误',
    'migrate.report.fastest': '不限（最快）',
    'migrate.runStatus.partial': '部分完成',
    'migrate.conflict.replace': '覆盖',
    'migrate.pattern': '键模式',
    'migrate.conflictLabel': '遇到同名键时',
    'migrate.mode': '迁移方式',
    'migrate.rebuild': '按值重建',
    'migrate.payload': '原样负载',
    'migrate.rate': '每秒键数',
    'migrate.rateValue': '{{n}} 键/秒',
    'migrate.limit': '最多迁移',
    'migrate.unlimited': '不限',
    'migrate.keepTtl': '携带过期时间',
    'migrate.verify': '写入后逐个校验',
    'migrate.on': '开',
    'migrate.off': '关',
    'migrate.moved': '已迁移',
    'migrate.skipped': '跳过',
    'migrate.failedCount': '失败',
    'migrate.bytes': '数据量',
    'migrate.duration': '用时',
    'migrate.allKeys': '所有键',
    'migrate.allDbs': '所有库',
    'migrate.failuresTruncated': '只保留前 {{n}} 个',
  };
  const template = table[key] ?? key;
  return vars
    ? Object.entries(vars).reduce(
        (out, [name, value]) => out.replace(`{{${name}}}`, String(value)),
        template,
      )
    : template;
}
