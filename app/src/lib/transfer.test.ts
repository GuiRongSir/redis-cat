import { describe, expect, it } from 'vitest';

import { connectionBundle, readConnectionBundle } from './transfer';
import type { ConnectionGroup, ConnectionProfile } from './types';
import { emptyProfile } from './types';

function group(id: string, name: string, parentId: string | null = null): ConnectionGroup {
  return { id, name, parentId, sort: 0 };
}

function profile(id: string, name: string, groupId: string | null): ConnectionProfile {
  return { ...emptyProfile(), id, name, group: groupId };
}

describe('connectionBundle', () => {
  it('nests groups the way the rail does, with the loose ones beside them', () => {
    const groups = [group('g1', '生产'), group('g2', '腾讯云', 'g1')];
    const profiles = [
      profile('p1', '主库', 'g2'),
      profile('p2', '缓存', 'g1'),
      profile('p3', '本地', null),
    ];
    const text = connectionBundle(profiles, groups, Date.UTC(2026, 10, 10));
    const bundle = JSON.parse(text);

    expect(bundle.kind).toBe('connections');
    expect(bundle.version).toBe(1);
    expect(bundle.exportedAt).toBe('2026-11-10T00:00:00.000Z');
    expect(bundle.connections.map((entry: { name: string }) => entry.name)).toEqual(['本地']);
    expect(bundle.groups[0].name).toBe('生产');
    expect(bundle.groups[0].connections.map((entry: { name: string }) => entry.name)).toEqual([
      '缓存',
    ]);
    expect(bundle.groups[0].groups[0].name).toBe('腾讯云');
    expect(
      bundle.groups[0].groups[0].connections.map((entry: { name: string }) => entry.name),
    ).toEqual(['主库']);
  });

  it('files a connection whose group is gone under the loose heading', () => {
    const bundle = JSON.parse(connectionBundle([profile('p1', '孤儿', 'missing')], []));
    expect(bundle.connections).toHaveLength(1);
    expect(bundle.groups).toEqual([]);
  });

  it('leaves ids and timestamps behind, and writes no secret it was not given', () => {
    const text = connectionBundle([profile('p1', '主库', null)], [], 0);
    expect(text).not.toContain('"id"');
    expect(text).not.toContain('hasPassword');
    expect(text).not.toContain('createdAt');
    expect(text).not.toContain('00000000-0000');
    const bundle = JSON.parse(text);
    expect(bundle.connections[0].password).toBeNull();
    expect(bundle.connections[0].ssh.password).toBeNull();
  });

  it('carries a remembered password as a sealed copy', () => {
    const sealed = new Map([['p1', { password: 'cb1:AAAA', sshSecret: 'cb1:BBBB' }]]);
    const kept = { ...profile('p1', '主库', null), rememberPassword: true };
    const text = connectionBundle([kept], [], 0, sealed);
    expect(text).toContain('cb1:AAAA');

    const read = readConnectionBundle(text);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.connections[0].password).toBe('cb1:AAAA');
    expect(read.connections[0].ssh.password).toBe('cb1:BBBB');
    expect(read.connections[0].rememberPassword).toBe(true);
  });
});

describe('readConnectionBundle', () => {
  it('reads back what it wrote', () => {
    const groups = [group('g1', '生产'), group('g2', '腾讯云', 'g1')];
    const profiles = [
      { ...profile('p1', '主库', 'g2'), username: 'cache', port: 6380, db: 3 },
      profile('p2', '本地', null),
    ];
    const read = readConnectionBundle(connectionBundle(profiles, groups));

    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.skipped).toBe(0);
    expect(read.groups[0].groups[0].connections[0]).toMatchObject({
      name: '主库',
      username: 'cache',
      port: 6380,
      db: 3,
    });
    expect(read.connections.map((entry) => entry.name)).toEqual(['本地']);
  });

  it('names the reason a document cannot be read', () => {
    expect(readConnectionBundle('not json')).toEqual({ ok: false, reason: 'notJson' });
    expect(readConnectionBundle('{"kind":"keys"}')).toEqual({ ok: false, reason: 'notBundle' });
    expect(
      readConnectionBundle(JSON.stringify({ kind: 'connections', version: 9, connections: [] })),
    ).toEqual({ ok: false, reason: 'newerVersion' });
    expect(readConnectionBundle(connectionBundle([], []))).toEqual({
      ok: false,
      reason: 'empty',
    });
  });

  it('drops an entry that could not be opened, and keeps the rest', () => {
    const text = JSON.stringify({
      kind: 'connections',
      version: 1,
      groups: [],
      connections: [
        { name: 'ok', host: '10.0.0.1', port: 6379 },
        { name: '', host: '10.0.0.2' },
        { name: 'socket', endpoint: 'unix' },
      ],
    });
    const read = readConnectionBundle(text);

    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.connections.map((entry) => entry.name)).toEqual(['ok']);
    expect(read.skipped).toBe(2);
  });

  it('fills a sparse entry from the defaults and keeps its databases', () => {
    const text = JSON.stringify({
      kind: 'connections',
      version: 1,
      groups: [],
      connections: [
        {
          name: 'sparse',
          endpoint: 'unix',
          socketPath: '/tmp/redis.sock',
          dbAliases: { '0': '缓存', '9': '队列', '16': '越界' },
          redactRules: [{ id: 'old', pattern: 'session:*', enabled: false }],
        },
      ],
    });
    const read = readConnectionBundle(text);

    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    const [entry] = read.connections;
    expect(entry.endpoint).toBe('unix');
    expect(entry.host).toBe('127.0.0.1');
    expect(entry.port).toBe(6379);
    expect(entry.dbAliases).toEqual({ '0': '缓存', '9': '队列' });
    expect(entry.redactRules).toHaveLength(1);
    expect(entry.redactRules[0].enabled).toBe(false);
    expect(entry.redactRules[0].id).not.toBe('old');
    expect(entry.rememberPassword).toBe(false);
  });

  it('refuses a password that arrived in the clear', () => {
    const text = JSON.stringify({
      kind: 'connections',
      version: 1,
      groups: [],
      connections: [{ name: 'plain', password: 'hunter2', rememberPassword: true }],
    });
    const read = readConnectionBundle(text);

    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.connections[0].password).toBeNull();
    expect(read.connections[0].rememberPassword).toBe(false);
  });
});
