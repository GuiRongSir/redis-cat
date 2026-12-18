import { describe, expect, it } from 'vitest';

import { formatConnectionText, parseConnectionText, type ConnectionLink } from './connectionText';

const tcp = (
  host: string,
  port: number | null,
  extra: Partial<{
    username: string | null;
    password: string | null;
    tls: boolean;
  }> = {},
) => ({
  endpoint: 'tcp',
  host,
  port,
  socketPath: null,
  username: null,
  password: null,
  tls: false,
  ...extra,
});

/** What a text read as, without the wrapper the dialog needs. */
const read = (text: string) => parseConnectionText(text).connection;

describe('reading a connection out of pasted text', () => {
  it('reads a link with its host and port', () => {
    expect(read('redis://127.0.0.1:6379')).toEqual(tcp('127.0.0.1', 6379));
  });

  it('leaves the port open when the link names none', () => {
    expect(read('redis://cache.example.com')?.port).toBeNull();
  });

  it('splits the userinfo into the user and the secret', () => {
    expect(read('redis://:s3cret@10.0.0.5:6380')).toEqual(
      tcp('10.0.0.5', 6380, { password: 's3cret' }),
    );
    expect(read('redis://app:hunter2@10.0.0.5')).toEqual(
      tcp('10.0.0.5', null, { username: 'app', password: 'hunter2' }),
    );
  });

  it('reads a lone userinfo as the user, the way the scheme defines it', () => {
    expect(read('redis://app@cache.internal')?.username).toBe('app');
  });

  it('decodes an escaped secret rather than writing the escape down', () => {
    expect(read('redis://default:p%40ss%2Fword@h.example.com')?.password).toBe('p@ss/word');
  });

  it('takes the secure scheme as TLS', () => {
    const parsed = read('rediss://default:pw@cache.example.com');
    expect(parsed?.tls).toBe(true);
    expect(parsed?.username).toBe('default');
  });

  it('reads an IPv6 address without its brackets', () => {
    expect(read('redis://[::1]:6380')).toEqual(tcp('::1', 6380));
  });

  it('reads a socket file, however the scheme splits it', () => {
    expect(read('unix:///tmp/redis.sock')).toEqual({
      endpoint: 'unix',
      host: '',
      port: null,
      socketPath: '/tmp/redis.sock',
      username: null,
      password: null,
      tls: false,
    });
    expect(read('redis-socket://var/run/redis.sock')?.socketPath).toBe('/var/run/redis.sock');
  });

  it('reads a plain address', () => {
    expect(read('10.0.0.5:6379')).toEqual(tcp('10.0.0.5', 6379));
    expect(read('localhost')).toEqual(tcp('localhost', null));
  });

  it('finds an address inside a sentence, and not the clock beside it', () => {
    expect(read('server 10.0.0.5:6380 answered at 22:46:37')).toEqual(tcp('10.0.0.5', 6380));
    expect(read('it moved at 22:46:37')).toBeNull();
  });

  it('reads a redis-cli line, flags and all', () => {
    expect(read('redis-cli -h 10.0.0.5 -p 6380 -a s3cret --user app')).toEqual(
      tcp('10.0.0.5', 6380, { username: 'app', password: 's3cret' }),
    );
    expect(read('redis-cli -h 10.0.0.5:6380')).toEqual(tcp('10.0.0.5', 6380));
  });

  it('follows a redis-cli line to the link it carries', () => {
    expect(read('redis-cli -u redis://:pw@10.0.0.5:6380')).toEqual(
      tcp('10.0.0.5', 6380, { password: 'pw' }),
    );
  });
});

describe('saying why a text gave no connection', () => {
  it('names an empty text as such', () => {
    expect(parseConnectionText('').problem).toBe('empty');
    expect(parseConnectionText('   ').problem).toBe('empty');
  });

  it('names a port no server can listen on', () => {
    expect(parseConnectionText('10.0.0.5:99999').problem).toBe('port');
    expect(parseConnectionText('redis://10.0.0.5:99999').problem).toBe('port');
    expect(parseConnectionText('redis-cli -h 10.0.0.5 -p 70000').problem).toBe('port');
  });

  it('names a socket scheme with no path behind it', () => {
    expect(parseConnectionText('unix://').problem).toBe('path');
    expect(read('unix:///tmp/redis.sock')?.endpoint).toBe('unix');
  });

  it('names text that describes no server at all', () => {
    expect(parseConnectionText('hello world').problem).toBe('unknown');
    expect(parseConnectionText('hello').problem).toBe('unknown');
    expect(parseConnectionText('sentinel monitor mymaster').problem).toBe('unknown');
  });

  it('hands back a connection only when there is one', () => {
    const found = parseConnectionText('redis://127.0.0.1:6379');
    expect(found.problem).toBeNull();
    expect(found.connection?.host).toBe('127.0.0.1');
  });
});

describe('writing a connection out for the clipboard', () => {
  const link = (extra: Partial<ConnectionLink> = {}): ConnectionLink => ({
    endpoint: 'tcp',
    host: '127.0.0.1',
    port: 6379,
    socketPath: null,
    username: null,
    tls: false,
    ...extra,
  });

  it('leaves a link the dialog reads back unchanged', () => {
    expect(formatConnectionText(link())).toBe('redis://127.0.0.1:6379');
    expect(read(formatConnectionText(link()))).toEqual(tcp('127.0.0.1', 6379));
  });

  it('carries the user and the encrypted scheme', () => {
    const text = formatConnectionText(
      link({ host: 'cache.example.com', port: 6380, username: 'app', tls: true }),
    );
    expect(text).toBe('rediss://app@cache.example.com:6380');
    expect(read(text)).toEqual(tcp('cache.example.com', 6380, { username: 'app', tls: true }));
  });

  it('brackets an IPv6 host so it reads as one address', () => {
    const text = formatConnectionText(link({ host: '::1', port: 6380 }));
    expect(text).toBe('redis://[::1]:6380');
    expect(read(text)).toEqual(tcp('::1', 6380));
  });

  it('writes a socket as the file it opens', () => {
    const text = formatConnectionText(
      link({ endpoint: 'unix', host: '', port: 0, socketPath: '/tmp/redis.sock' }),
    );
    expect(text).toBe('unix:///tmp/redis.sock');
    expect(read(text)?.socketPath).toBe('/tmp/redis.sock');
  });

  it('carries the sealed secret in the slot the scheme keeps it in', () => {
    const sealed = 'cb1:Rk9PMTIzNDU2Nzg5MA==';
    const text = formatConnectionText(link({ secret: sealed }));
    // Escaped, so the colon inside the sealed text cannot split the authority.
    expect(text).toBe(`redis://:${encodeURIComponent(sealed)}@127.0.0.1:6379`);
    expect(read(text)).toEqual(tcp('127.0.0.1', 6379, { password: sealed }));
  });

  it('keeps the user ahead of the secret', () => {
    const text = formatConnectionText(link({ username: 'app', secret: 'cb1:abc' }));
    expect(read(text)).toEqual(
      tcp('127.0.0.1', 6379, { username: 'app', password: 'cb1:abc' }),
    );
  });

  it('leaves the secret out of a socket link, which has no slot for one', () => {
    const text = formatConnectionText(
      link({
        endpoint: 'unix',
        host: '',
        port: 0,
        socketPath: '/tmp/redis.sock',
        secret: 'cb1:abc',
      }),
    );
    expect(text).toBe('unix:///tmp/redis.sock');
  });
});
