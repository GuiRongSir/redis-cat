export type CommandGroup =
  | 'string'
  | 'hash'
  | 'list'
  | 'set'
  | 'zset'
  | 'stream'
  | 'keyspace'
  | 'pubsub'
  | 'scripting'
  | 'transaction'
  | 'connection'
  | 'server';

export interface RedisCommand {
  name: string;
  group: CommandGroup;
  /** Argument shape, the command name included, in Redis's own wording. */
  usage: string;
  /** One line that can be typed at the prompt as it stands. */
  example: string;
}

const c = (
  name: string,
  group: CommandGroup,
  usage: string,
  example: string,
): RedisCommand => ({ name, group, usage, example });

/**
 * Curated command catalog behind the prompt: it answers the completion list and
 * the `help` table, in the order the table is meant to read. Deliberately not
 * exhaustive — it covers the commands this client can surface in its own UI
 * plus the everyday ones typed by hand, while `COMMAND DOCS` stays the source
 * of truth for anything past the argument shape kept here. What each command
 * does is worded per locale in `console.help.commands`.
 */
export const REDIS_COMMANDS: RedisCommand[] = [
  // string
  c('APPEND', 'string', 'APPEND key value', 'APPEND greet "hello"'),
  c('DECR', 'string', 'DECR key', 'DECR hits'),
  c('DECRBY', 'string', 'DECRBY key n', 'DECRBY stock 3'),
  c('GET', 'string', 'GET key', 'GET user:1'),
  c('GETDEL', 'string', 'GETDEL key', 'GETDEL session:abc'),
  c('GETEX', 'string', 'GETEX key [EX s | PX ms | PERSIST]', 'GETEX token EX 30'),
  c('GETRANGE', 'string', 'GETRANGE key start end', 'GETRANGE greet 0 4'),
  c('GETSET', 'string', 'GETSET key value', 'GETSET hits 0'),
  c('INCR', 'string', 'INCR key', 'INCR hits'),
  c('INCRBY', 'string', 'INCRBY key n', 'INCRBY stock 5'),
  c('INCRBYFLOAT', 'string', 'INCRBYFLOAT key n', 'INCRBYFLOAT price 1.5'),
  c('MGET', 'string', 'MGET key [key ...]', 'MGET user:1 user:2'),
  c('MSET', 'string', 'MSET key value [key value ...]', 'MSET a 1 b 2'),
  c('MSETNX', 'string', 'MSETNX key value [key value ...]', 'MSETNX a 1 b 2'),
  c('PSETEX', 'string', 'PSETEX key ms value', 'PSETEX lock 5000 1'),
  c('SET', 'string', 'SET key value [EX s] [NX | XX]', 'SET user:1 Ada'),
  c('SETEX', 'string', 'SETEX key seconds value', 'SETEX token 60 abc'),
  c('SETNX', 'string', 'SETNX key value', 'SETNX lock 1'),
  c('SETRANGE', 'string', 'SETRANGE key offset value', 'SETRANGE greet 6 world'),
  c('STRLEN', 'string', 'STRLEN key', 'STRLEN greet'),

  // hash
  c('HDEL', 'hash', 'HDEL key field [field ...]', 'HDEL user:1 phone'),
  c('HEXISTS', 'hash', 'HEXISTS key field', 'HEXISTS user:1 name'),
  c('HGET', 'hash', 'HGET key field', 'HGET user:1 name'),
  c('HGETALL', 'hash', 'HGETALL key', 'HGETALL user:1'),
  c('HINCRBY', 'hash', 'HINCRBY key field n', 'HINCRBY stats hits 1'),
  c('HINCRBYFLOAT', 'hash', 'HINCRBYFLOAT key field n', 'HINCRBYFLOAT stats rate 0.5'),
  c('HKEYS', 'hash', 'HKEYS key', 'HKEYS user:1'),
  c('HLEN', 'hash', 'HLEN key', 'HLEN user:1'),
  c('HMGET', 'hash', 'HMGET key field [field ...]', 'HMGET user:1 name age'),
  c('HRANDFIELD', 'hash', 'HRANDFIELD key [count]', 'HRANDFIELD user:1 2'),
  c('HSCAN', 'hash', 'HSCAN key cursor [MATCH p] [COUNT n]', 'HSCAN user:1 0'),
  c('HSET', 'hash', 'HSET key field value [field value ...]', 'HSET user:1 name Ada'),
  c('HSETNX', 'hash', 'HSETNX key field value', 'HSETNX user:1 name Ada'),
  c('HSTRLEN', 'hash', 'HSTRLEN key field', 'HSTRLEN user:1 name'),
  c('HVALS', 'hash', 'HVALS key', 'HVALS user:1'),

  // list
  c('BLMOVE', 'list', 'BLMOVE src dst LEFT RIGHT timeout', 'BLMOVE queue work LEFT RIGHT 5'),
  c('BLPOP', 'list', 'BLPOP key [key ...] timeout', 'BLPOP queue 5'),
  c('BRPOP', 'list', 'BRPOP key [key ...] timeout', 'BRPOP queue 5'),
  c('LINDEX', 'list', 'LINDEX key index', 'LINDEX queue 0'),
  c('LINSERT', 'list', 'LINSERT key BEFORE | AFTER pivot value', 'LINSERT queue AFTER job:1 job:2'),
  c('LLEN', 'list', 'LLEN key', 'LLEN queue'),
  c('LMOVE', 'list', 'LMOVE src dst LEFT | RIGHT', 'LMOVE queue work LEFT RIGHT'),
  c('LPOP', 'list', 'LPOP key [count]', 'LPOP queue'),
  c('LPOS', 'list', 'LPOS key element', 'LPOS queue job:3'),
  c('LPUSH', 'list', 'LPUSH key value [value ...]', 'LPUSH queue job:1'),
  c('LRANGE', 'list', 'LRANGE key start stop', 'LRANGE queue 0 -1'),
  c('LREM', 'list', 'LREM key count value', 'LREM queue 1 job:1'),
  c('LSET', 'list', 'LSET key index value', 'LSET queue 0 job:9'),
  c('LTRIM', 'list', 'LTRIM key start stop', 'LTRIM queue 0 99'),
  c('RPOP', 'list', 'RPOP key [count]', 'RPOP queue'),
  c('RPUSH', 'list', 'RPUSH key value [value ...]', 'RPUSH queue job:2'),

  // set
  c('SADD', 'set', 'SADD key member [member ...]', 'SADD tags redis'),
  c('SCARD', 'set', 'SCARD key', 'SCARD tags'),
  c('SDIFF', 'set', 'SDIFF key [key ...]', 'SDIFF tags:a tags:b'),
  c('SINTER', 'set', 'SINTER key [key ...]', 'SINTER tags:a tags:b'),
  c('SISMEMBER', 'set', 'SISMEMBER key member', 'SISMEMBER tags redis'),
  c('SMEMBERS', 'set', 'SMEMBERS key', 'SMEMBERS tags'),
  c('SMOVE', 'set', 'SMOVE src dst member', 'SMOVE tags:a tags:b redis'),
  c('SPOP', 'set', 'SPOP key [count]', 'SPOP tags'),
  c('SRANDMEMBER', 'set', 'SRANDMEMBER key [count]', 'SRANDMEMBER tags 2'),
  c('SREM', 'set', 'SREM key member [member ...]', 'SREM tags redis'),
  c('SSCAN', 'set', 'SSCAN key cursor [MATCH p] [COUNT n]', 'SSCAN tags 0'),
  c('SUNION', 'set', 'SUNION key [key ...]', 'SUNION tags:a tags:b'),

  // zset
  c('ZADD', 'zset', 'ZADD key score member [score member ...]', 'ZADD board 10 ada'),
  c('ZCARD', 'zset', 'ZCARD key', 'ZCARD board'),
  c('ZCOUNT', 'zset', 'ZCOUNT key min max', 'ZCOUNT board 0 10'),
  c('ZINCRBY', 'zset', 'ZINCRBY key n member', 'ZINCRBY board 5 ada'),
  c('ZLEXCOUNT', 'zset', 'ZLEXCOUNT key min max', 'ZLEXCOUNT board [a [z]'),
  c('ZMSCORE', 'zset', 'ZMSCORE key member [member ...]', 'ZMSCORE board ada bob'),
  c('ZPOPMAX', 'zset', 'ZPOPMAX key [count]', 'ZPOPMAX board'),
  c('ZPOPMIN', 'zset', 'ZPOPMIN key [count]', 'ZPOPMIN board'),
  c('ZRANDMEMBER', 'zset', 'ZRANDMEMBER key [count]', 'ZRANDMEMBER board 2'),
  c('ZRANGE', 'zset', 'ZRANGE key start stop [WITHSCORES]', 'ZRANGE board 0 -1'),
  c('ZRANGEBYSCORE', 'zset', 'ZRANGEBYSCORE key min max', 'ZRANGEBYSCORE board 0 10'),
  c('ZRANK', 'zset', 'ZRANK key member', 'ZRANK board ada'),
  c('ZREM', 'zset', 'ZREM key member [member ...]', 'ZREM board ada'),
  c(
    'ZREMRANGEBYRANK',
    'zset',
    'ZREMRANGEBYRANK key start stop',
    'ZREMRANGEBYRANK board 0 9',
  ),
  c(
    'ZREMRANGEBYSCORE',
    'zset',
    'ZREMRANGEBYSCORE key min max',
    'ZREMRANGEBYSCORE board 0 4',
  ),
  c('ZSCAN', 'zset', 'ZSCAN key cursor [MATCH p] [COUNT n]', 'ZSCAN board 0'),
  c('ZSCORE', 'zset', 'ZSCORE key member', 'ZSCORE board ada'),

  // stream
  c('XACK', 'stream', 'XACK key group id [id ...]', 'XACK events g1 1-0'),
  c('XADD', 'stream', 'XADD key * field value ...', 'XADD events * type login'),
  c(
    'XAUTOCLAIM',
    'stream',
    'XAUTOCLAIM key group consumer min-idle id',
    'XAUTOCLAIM events g1 c1 60000 0-0',
  ),
  c('XDEL', 'stream', 'XDEL key id [id ...]', 'XDEL events 1-0'),
  c('XGROUP', 'stream', 'XGROUP CREATE key group id', 'XGROUP CREATE events g1 $'),
  c('XINFO', 'stream', 'XINFO STREAM key', 'XINFO STREAM events'),
  c('XLEN', 'stream', 'XLEN key', 'XLEN events'),
  c('XPENDING', 'stream', 'XPENDING key group', 'XPENDING events g1'),
  c('XRANGE', 'stream', 'XRANGE key start end', 'XRANGE events - +'),
  c('XREAD', 'stream', 'XREAD COUNT n STREAMS key id', 'XREAD STREAMS events $'),
  c(
    'XREADGROUP',
    'stream',
    'XREADGROUP GROUP group consumer STREAMS key id',
    'XREADGROUP GROUP g1 c1 STREAMS events >',
  ),
  c('XREVRANGE', 'stream', 'XREVRANGE key end start', 'XREVRANGE events + -'),
  c('XTRIM', 'stream', 'XTRIM key MAXLEN n', 'XTRIM events MAXLEN 1000'),

  // keyspace
  c('COPY', 'keyspace', 'COPY src dst [DB n]', 'COPY user:1 user:2'),
  c('DEL', 'keyspace', 'DEL key [key ...]', 'DEL user:1'),
  c('DUMP', 'keyspace', 'DUMP key', 'DUMP user:1'),
  c('EXISTS', 'keyspace', 'EXISTS key [key ...]', 'EXISTS user:1 user:2'),
  c('EXPIRE', 'keyspace', 'EXPIRE key seconds', 'EXPIRE token 60'),
  c('EXPIREAT', 'keyspace', 'EXPIREAT key unix-time', 'EXPIREAT token 1735689600'),
  c('EXPIRETIME', 'keyspace', 'EXPIRETIME key', 'EXPIRETIME token'),
  c('KEYS', 'keyspace', 'KEYS pattern', 'KEYS user:*'),
  c('MOVE', 'keyspace', 'MOVE key db', 'MOVE user:1 2'),
  c('OBJECT', 'keyspace', 'OBJECT ENCODING key', 'OBJECT ENCODING user:1'),
  c('PERSIST', 'keyspace', 'PERSIST key', 'PERSIST token'),
  c('PEXPIRE', 'keyspace', 'PEXPIRE key milliseconds', 'PEXPIRE token 60000'),
  c('PTTL', 'keyspace', 'PTTL key', 'PTTL token'),
  c('RANDOMKEY', 'keyspace', 'RANDOMKEY', 'RANDOMKEY'),
  c('RENAME', 'keyspace', 'RENAME key newkey', 'RENAME user:1 user:2'),
  c('RENAMENX', 'keyspace', 'RENAMENX key newkey', 'RENAMENX user:1 user:2'),
  c('RESTORE', 'keyspace', 'RESTORE key ttl serialized', 'RESTORE user:2 0 "<dump>"'),
  c('SCAN', 'keyspace', 'SCAN cursor [MATCH p] [COUNT n]', 'SCAN 0 MATCH user:*'),
  c('SORT', 'keyspace', 'SORT key [BY p] [LIMIT s c]', 'SORT queue ALPHA'),
  c('TOUCH', 'keyspace', 'TOUCH key [key ...]', 'TOUCH user:1'),
  c('TTL', 'keyspace', 'TTL key', 'TTL token'),
  c('TYPE', 'keyspace', 'TYPE key', 'TYPE user:1'),
  c('UNLINK', 'keyspace', 'UNLINK key [key ...]', 'UNLINK user:1'),

  // pub/sub
  c('PSUBSCRIBE', 'pubsub', 'PSUBSCRIBE pattern [pattern ...]', 'PSUBSCRIBE news:*'),
  c('PUBLISH', 'pubsub', 'PUBLISH channel message', 'PUBLISH news hello'),
  c('PUBSUB', 'pubsub', 'PUBSUB CHANNELS [pattern]', 'PUBSUB CHANNELS news:*'),
  c('PUNSUBSCRIBE', 'pubsub', 'PUNSUBSCRIBE [pattern ...]', 'PUNSUBSCRIBE news:*'),
  c('SPUBLISH', 'pubsub', 'SPUBLISH channel message', 'SPUBLISH shard:1 hi'),
  c('SSUBSCRIBE', 'pubsub', 'SSUBSCRIBE channel [channel ...]', 'SSUBSCRIBE shard:1'),
  c('SUBSCRIBE', 'pubsub', 'SUBSCRIBE channel [channel ...]', 'SUBSCRIBE news'),
  c('UNSUBSCRIBE', 'pubsub', 'UNSUBSCRIBE [channel ...]', 'UNSUBSCRIBE news'),

  // scripting
  c('EVAL', 'scripting', 'EVAL script numkeys key [key ...]', 'EVAL "return 1" 0'),
  c(
    'EVALSHA',
    'scripting',
    'EVALSHA sha1 numkeys key [key ...]',
    'EVALSHA e0e1f9fabfc9d4800c877a703b823ac0578ff8db 0',
  ),
  c('FCALL', 'scripting', 'FCALL function numkeys key [key ...]', 'FCALL myfunc 0'),
  c('FUNCTION', 'scripting', 'FUNCTION LIST', 'FUNCTION LIST'),
  c('SCRIPT', 'scripting', 'SCRIPT LOAD script', 'SCRIPT LOAD "return 1"'),

  // transaction
  c('DISCARD', 'transaction', 'DISCARD', 'DISCARD'),
  c('EXEC', 'transaction', 'EXEC', 'EXEC'),
  c('MULTI', 'transaction', 'MULTI', 'MULTI'),
  c('UNWATCH', 'transaction', 'UNWATCH', 'UNWATCH'),
  c('WATCH', 'transaction', 'WATCH key [key ...]', 'WATCH user:1'),

  // connection
  c('AUTH', 'connection', 'AUTH password', 'AUTH secret'),
  c('ECHO', 'connection', 'ECHO message', 'ECHO hello'),
  c('PING', 'connection', 'PING [message]', 'PING'),
  c('SELECT', 'connection', 'SELECT index', 'SELECT 2'),
  c('QUIT', 'connection', 'QUIT', 'QUIT'),

  // server
  c('BGREWRITEAOF', 'server', 'BGREWRITEAOF', 'BGREWRITEAOF'),
  c('BGSAVE', 'server', 'BGSAVE [SCHEDULE]', 'BGSAVE'),
  c('CLIENT', 'server', 'CLIENT LIST', 'CLIENT LIST'),
  c('COMMAND', 'server', 'COMMAND DOCS [command ...]', 'COMMAND DOCS GET'),
  c('CONFIG', 'server', 'CONFIG GET pattern', 'CONFIG GET maxmemory'),
  c('DBSIZE', 'server', 'DBSIZE', 'DBSIZE'),
  c('FLUSHALL', 'server', 'FLUSHALL [ASYNC | SYNC]', 'FLUSHALL ASYNC'),
  c('FLUSHDB', 'server', 'FLUSHDB [ASYNC | SYNC]', 'FLUSHDB ASYNC'),
  c('INFO', 'server', 'INFO [section]', 'INFO memory'),
  c('LASTSAVE', 'server', 'LASTSAVE', 'LASTSAVE'),
  c('MEMORY', 'server', 'MEMORY USAGE key', 'MEMORY USAGE user:1'),
  c('SAVE', 'server', 'SAVE', 'SAVE'),
  c('SLOWLOG', 'server', 'SLOWLOG GET [n]', 'SLOWLOG GET 10'),
  c('SWAPDB', 'server', 'SWAPDB db1 db2', 'SWAPDB 0 1'),
  c('TIME', 'server', 'TIME', 'TIME'),
];

/** A command the console answers itself instead of sending it to the server. */
export interface ConsoleCommand {
  id: 'clear' | 'history' | 'help';
  /** The lowercase verb typed at the prompt. */
  name: string;
  /** Extra spellings that resolve to the same behaviour. */
  aliases: string[];
  /** Argument shape, the command name included. */
  usage: string;
  /** One line that can be typed at the prompt as it stands. */
  example: string;
}

/**
 * Client-side commands, answered here rather than sent on. `help` is the one
 * that borrows a name the server also knows — `HELP` arrived in Redis 7 — and
 * it is taken on purpose: the table it prints can list every command this
 * client answers, which the server's own one cannot.
 */
export const CONSOLE_COMMANDS: ConsoleCommand[] = [
  { id: 'clear', name: 'clear', aliases: ['cls'], usage: 'clear', example: 'clear' },
  { id: 'history', name: 'history', aliases: [], usage: 'history', example: 'history' },
  { id: 'help', name: 'help', aliases: [], usage: 'help', example: 'help' },
];

/** Resolve a word typed at the prompt against the catalog, case-insensitively. */
export function findCommand(name: string): RedisCommand | undefined {
  const needle = name.toUpperCase();
  return REDIS_COMMANDS.find((command) => command.name === needle);
}
