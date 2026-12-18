import { beforeEach, describe, expect, it } from 'vitest';

import { useRedactStore } from './redact';

describe('redaction reveals', () => {
  beforeEach(() => {
    useRedactStore.setState({ revealed: {} });
  });

  it('remembers a reveal for the one entry it was opened on', () => {
    useRedactStore.getState().reveal('conn\u00000\u0000session:1');
    expect(useRedactStore.getState().revealed['conn\u00000\u0000session:1']).toBe(true);
    expect(useRedactStore.getState().revealed['conn\u00000\u0000session:2']).toBeUndefined();
  });

  it('closes one gate without touching the others', () => {
    const first = 'conn\u00000\u0000session:1';
    const second = 'conn\u00000\u0000session:2';
    useRedactStore.getState().reveal(first);
    useRedactStore.getState().reveal(second);

    useRedactStore.getState().conceal(first);

    expect(useRedactStore.getState().revealed[first]).toBeUndefined();
    expect(useRedactStore.getState().revealed[second]).toBe(true);
  });

  it('keeps the record identity when there was no gate to close', () => {
    const before = useRedactStore.getState().revealed;
    useRedactStore.getState().conceal('conn\u00000\u0000session:9');
    expect(useRedactStore.getState().revealed).toBe(before);
  });
});
