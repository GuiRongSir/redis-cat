import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useKeyspaceStore } from '../store/keyspace';
import { KEYSPACE_CHANGED_EVENT, applyKeyspaceChange } from './keyspaceChange';
import type { KeyspaceChangedEvent } from './types';

/** The label the mocked window reports; `null` stands for a browser preview. */
const windowLabel = vi.hoisted(() => ({ value: 'main' as string | null }));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => {
    if (windowLabel.value === null) {
      throw new TypeError('window metadata is unavailable');
    }
    return { label: windowLabel.value };
  },
}));

const applyRemoteChange = vi.fn(async () => {});

const change = (overrides: Partial<KeyspaceChangedEvent> = {}): KeyspaceChangedEvent => ({
  id: 'a',
  db: 0,
  key: 'cache:1',
  kind: 'removed',
  source: 'key-1',
  ...overrides,
});

describe('keyspace change bridge', () => {
  beforeEach(() => {
    applyRemoteChange.mockClear();
    windowLabel.value = 'main';
    useKeyspaceStore.setState({ applyRemoteChange });
  });

  it('names the event the backend broadcasts', () => {
    expect(KEYSPACE_CHANGED_EVENT).toBe('keyspace://changed');
  });

  it('hands another window change to the store', () => {
    const event = change();

    applyKeyspaceChange(event);

    expect(applyRemoteChange).toHaveBeenCalledWith(event);
  });

  it('ignores a change its own window landed', () => {
    windowLabel.value = 'key-1';

    applyKeyspaceChange(change());

    // The writer refreshed its own list before the event went out; taking it
    // here too would repeat that refresh for every local delete.
    expect(applyRemoteChange).not.toHaveBeenCalled();
  });

  it('takes the change where there is no window metadata', () => {
    windowLabel.value = null;

    applyKeyspaceChange(change());

    expect(applyRemoteChange).toHaveBeenCalled();
  });
});