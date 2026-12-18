import { describe, expect, it } from 'vitest';

import { detachedKey, detachedRow, detachedTarget, detachedView } from './windowTarget';

describe('detached window target', () => {
  it('names the connection and the page in the query string', () => {
    expect(detachedTarget('?conn=abc&view=keys')).toEqual({ connectionId: 'abc', view: 'keys' });
  });

  it('is the tabbed window when no connection is named', () => {
    expect(detachedTarget('')).toBeNull();
    expect(detachedTarget('?view=keys')).toBeNull();
    expect(detachedTarget('?conn=')).toBeNull();
    expect(detachedTarget('?conn=%20')).toBeNull();
  });

  it('lands a window on the status page when the page is missing or unknown', () => {
    expect(detachedTarget('?conn=abc')).toEqual({ connectionId: 'abc', view: 'status' });
    expect(detachedTarget('?conn=abc&view=nope')).toEqual({ connectionId: 'abc', view: 'status' });
  });

  it('accepts every page the tab strip knows', () => {
    for (const view of ['info', 'pubsub', 'notify', 'monitor', 'slowlog', 'acl', 'cluster']) {
      expect(detachedTarget(`?conn=abc&view=${view}`)?.view).toBe(view);
    }
  });

  it('keeps a connection id that only looks like a page name', () => {
    expect(detachedTarget('?conn=keys&view=info')).toEqual({ connectionId: 'keys', view: 'info' });
  });
});

describe('detached page target', () => {
  it('names the connection, the page and the database', () => {
    expect(detachedView('?conn=abc&view=console&alone=1&db=3')).toEqual({
      connectionId: 'abc',
      view: 'console',
      db: 3,
    });
  });

  it('is a connection window unless the page is marked as standing alone', () => {
    expect(detachedView('?conn=abc&view=console&db=3')).toBeNull();
    expect(detachedTarget('?conn=abc&view=console&db=3')).toEqual({
      connectionId: 'abc',
      view: 'console',
    });
  });

  it('is a connection window when the page is missing or unknown', () => {
    expect(detachedView('?conn=abc&view=nope&alone=1&db=0')).toBeNull();
    expect(detachedView('?conn=abc&alone=1&db=0')).toBeNull();
    expect(detachedView('?conn=&view=keys&alone=1&db=0')).toBeNull();
  });

  it('rejects a database that is missing or not a whole, non-negative number', () => {
    expect(detachedView('?conn=abc&view=keys&alone=1')).toBeNull();
    expect(detachedView('?conn=abc&view=keys&alone=1&db=-1')).toBeNull();
    expect(detachedView('?conn=abc&view=keys&alone=1&db=1.5')).toBeNull();
    expect(detachedView('?conn=abc&view=keys&alone=1&db=one')).toBeNull();
  });

  it('does not read a key window as a page window', () => {
    expect(detachedView('?conn=abc&db=0&key=k&view=keys&alone=1')).toBeNull();
  });
});

describe('detached key target', () => {
  it('names the connection, the database and the key', () => {
    expect(detachedKey('?conn=abc&db=2&key=pipe%3Alist')).toEqual({
      connectionId: 'abc',
      db: 2,
      key: 'pipe:list',
    });
  });

  it('reads a key whose name carries a separator', () => {
    expect(detachedKey('?conn=abc&db=0&key=a%26b%20c')?.key).toBe('a&b c');
  });

  it('accepts an empty key name, which Redis allows', () => {
    expect(detachedKey('?conn=abc&db=0&key=')).toEqual({ connectionId: 'abc', db: 0, key: '' });
  });

  it('is the tabbed window when the connection, database or key is missing', () => {
    expect(detachedKey('')).toBeNull();
    expect(detachedKey('?conn=abc&key=one')).toBeNull();
    expect(detachedKey('?conn=abc&db=0')).toBeNull();
    expect(detachedKey('?db=0&key=one')).toBeNull();
  });

  it('rejects a database that is not a whole, non-negative number', () => {
    expect(detachedKey('?conn=abc&db=-1&key=one')).toBeNull();
    expect(detachedKey('?conn=abc&db=1.5&key=one')).toBeNull();
    expect(detachedKey('?conn=abc&db=two&key=one')).toBeNull();
  });
});

describe('detached row target', () => {
  it('names the connection, the database, the key and the row', () => {
    expect(detachedRow('?conn=abc&db=2&key=list&row=12&rowKind=list&offset=10')).toEqual({
      connectionId: 'abc',
      db: 2,
      key: 'list',
      kind: 'list',
      address: '12',
      offset: 10,
    });
  });

  it('accepts a stream entry ID as a row address', () => {
    expect(
      detachedRow('?conn=abc&db=0&key=events&row=1795699435407-0&rowKind=stream'),
    ).toEqual({
      connectionId: 'abc',
      db: 0,
      key: 'events',
      kind: 'stream',
      address: '1795699435407-0',
      offset: 0,
    });
  });

  it('reads a member whose address carries a separator', () => {
    expect(detachedRow('?conn=abc&db=0&key=k&row=a%26b%20c&rowKind=set')?.address).toBe('a&b c');
  });

  it('accepts an empty address, which a set member may be', () => {
    expect(detachedRow('?conn=abc&db=0&key=k&row=&rowKind=set')?.address).toBe('');
  });

  it('opens the first page when no offset is named', () => {
    expect(detachedRow('?conn=abc&db=0&key=k&row=name&rowKind=hash')?.offset).toBe(0);
  });

  it('is the tabbed window when the row, its kind or the key is missing', () => {
    expect(detachedRow('?conn=abc&db=0&key=k&rowKind=hash')).toBeNull();
    expect(detachedRow('?conn=abc&db=0&key=k&row=name')).toBeNull();
    expect(detachedRow('?conn=abc&db=0&key=k&row=name&rowKind=map')).toBeNull();
    expect(detachedRow('?conn=abc&db=0&row=name&rowKind=hash')).toBeNull();
  });

  it('rejects an offset that is not a whole, non-negative number', () => {
    expect(detachedRow('?conn=abc&db=0&key=k&row=name&rowKind=hash&offset=-5')).toBeNull();
    expect(detachedRow('?conn=abc&db=0&key=k&row=name&rowKind=hash&offset=1.5')).toBeNull();
  });

  it('does not read a key window as a row window', () => {
    expect(detachedRow('?conn=abc&db=0&key=k')).toBeNull();
    expect(detachedKey('?conn=abc&db=0&key=k&row=name&rowKind=hash')).toMatchObject({ key: 'k' });
  });
});
