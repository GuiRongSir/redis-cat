import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KEEP_TASKS, unmeteredRun, useTaskStore, type TaskRun } from './tasks';

const tasksOf = (connectionId: string) => useTaskStore.getState().byConn[connectionId] ?? [];
const first = (connectionId: string) => tasksOf(connectionId)[0];

function begin(connectionId = 'a', total = 100): string {
  return useTaskStore.getState().begin({
    connectionId,
    db: 0,
    kind: 'delete',
    label: 'delete',
    total,
  });
}

/** Run one step and let its yield land. */
async function step(run: TaskRun, done: number, affected = done): Promise<void> {
  await run.step(done, affected);
}

describe('task store', () => {
  beforeEach(() => {
    useTaskStore.setState({ byConn: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a begun task shows as running with nothing done yet', () => {
    const id = begin('a', 500);

    expect(first('a')).toMatchObject({
      id,
      connectionId: 'a',
      db: 0,
      kind: 'delete',
      total: 500,
      done: 0,
      affected: 0,
      running: true,
      stopping: false,
      error: null,
    });
  });

  it('a quiet run keeps its row and paints nothing until it settles', async () => {
    const id = useTaskStore.getState().begin({
      connectionId: 'a',
      db: 0,
      kind: 'delete',
      label: 'delete',
      total: 500,
      quiet: true,
    });
    const run = useTaskStore.getState().run(id);

    // The row must say the work is under way even though steps land nowhere.
    await unmeteredRun(run).step(100, 100);
    expect(first('a')).toMatchObject({ quiet: true, done: 0, affected: 0, running: true });

    useTaskStore.getState().settle(id, { done: 500, affected: 500 });
    expect(first('a')).toMatchObject({
      quiet: true,
      running: false,
      done: 500,
      affected: 500,
    });
  });

  it('a quiet reporter still answers the stop', () => {
    const id = begin('a', 500);
    const run = unmeteredRun(useTaskStore.getState().run(id));

    expect(run.stopped()).toBe(false);
    useTaskStore.getState().cancel(id);
    expect(run.stopped()).toBe(true);
  });

  it('a step records the tally', async () => {
    const id = begin('a', 500);
    await step(useTaskStore.getState().run(id), 100, 98);

    expect(first('a')).toMatchObject({ done: 100, affected: 98, running: true });
  });

  it('paints at most one step per interval, then paints again', async () => {
    vi.useFakeTimers();
    const id = begin('a', 500);
    const run = useTaskStore.getState().run(id);
    // One step as a writer does it: schedule, let the yielded frame land.
    const paintStep = async (done: number) => {
      const pending = step(run, done);
      await vi.advanceTimersByTimeAsync(0);
      await pending;
    };

    await paintStep(100);
    expect(first('a')!.done).toBe(100);

    // Too soon: the strip would spend a frame on a number nobody reads.
    await paintStep(200);
    expect(first('a')!.done).toBe(100);

    await vi.advanceTimersByTimeAsync(200);
    await paintStep(300);
    expect(first('a')!.done).toBe(300);
  });

  it('a cancel stops the run and shows it winding down', () => {
    const id = begin('a', 500);
    const run = useTaskStore.getState().run(id);
    expect(run.stopped()).toBe(false);

    useTaskStore.getState().cancel(id);

    expect(run.stopped()).toBe(true);
    expect(first('a')!.stopping).toBe(true);
  });

  it('a settled run reports stopped, so a loop never writes past it', () => {
    const id = begin('a', 500);
    const run = useTaskStore.getState().run(id);

    useTaskStore.getState().settle(id, { affected: 12 });

    expect(run.stopped()).toBe(true);
    expect(first('a')).toMatchObject({
      running: false,
      stopping: false,
      affected: 12,
      error: null,
    });
  });

  it('a settle states the final tally, whatever the last paint said', () => {
    const id = begin('a', 500);

    useTaskStore.getState().settle(id, { done: 500, affected: 480 });

    // 480 of 500 is a complete run with skips, not a stop at 96%.
    expect(first('a')).toMatchObject({ done: 500, affected: 480, running: false });
  });

  it('a settle keeps the failure for the strip to report', () => {
    const id = begin('a', 500);
    useTaskStore.getState().settle(id, { affected: 0, error: 'boom' });

    expect(first('a')).toMatchObject({ running: false, affected: 0, error: 'boom' });
  });

  it('a rename keeps the targets whose names were taken', () => {
    const id = useTaskStore.getState().begin({
      connectionId: 'a',
      db: 0,
      kind: 'rename',
      label: 'rename',
      total: 10,
    });

    useTaskStore.getState().settle(id, {
      done: 10,
      affected: 8,
      conflicts: ['app:new:1', 'app:new:2'],
    });

    expect(first('a')).toMatchObject({
      done: 10,
      affected: 8,
      conflicts: ['app:new:1', 'app:new:2'],
    });
  });

  it('finished rows are the ones dropped once the strip is full', () => {
    const ids = Array.from({ length: KEEP_TASKS }, () => begin('a'));
    useTaskStore.getState().settle(ids[0], { affected: 0 });

    begin('a');

    expect(tasksOf('a')).toHaveLength(KEEP_TASKS);
    expect(tasksOf('a').map((task) => task.id)).not.toContain(ids[0]);
  });

  it('a strip of running rows is never trimmed', () => {
    Array.from({ length: KEEP_TASKS + 2 }, () => begin('a'));

    // Dropping a running row would hide work that is still going.
    expect(tasksOf('a')).toHaveLength(KEEP_TASKS + 2);
  });

  it('a dismissed row leaves and its steps are ignored', async () => {
    const id = begin('a');
    const run = useTaskStore.getState().run(id);

    useTaskStore.getState().dismiss(id);
    await step(run, 10);

    expect(tasksOf('a')).toEqual([]);
  });

  it('forgetting a connection stops its runs and keeps the others', () => {
    const mine = begin('a');
    begin('b');
    const run = useTaskStore.getState().run(mine);

    useTaskStore.getState().forget('a');

    // A walk whose connection is gone cannot write, and its row has no panel.
    expect(run.stopped()).toBe(true);
    expect(useTaskStore.getState().byConn.a).toBeUndefined();
    expect(tasksOf('b')).toHaveLength(1);
  });
});