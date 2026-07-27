import { ConfigurationError } from '../errors.js';

/**
 * The whole surface this package needs from Redis.
 *
 * Implement it to plug in a client we do not detect — Upstash over HTTP, a
 * connection pool wrapper, a test double.
 */
export interface RedisAdapter {
  evalsha(sha: string, keys: string[], args: string[]): Promise<unknown>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
  del(keys: string[]): Promise<unknown>;
}

interface IoRedisLike {
  evalsha(...args: unknown[]): Promise<unknown>;
  eval(...args: unknown[]): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  defineCommand: unknown;
}

interface NodeRedisLike {
  evalSha(sha: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  del(keys: string[]): Promise<unknown>;
}

function isFunction(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === 'function';
}

/** True when the value already speaks our adapter interface. */
export function isRedisAdapter(value: unknown): value is RedisAdapter {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<RedisAdapter>;
  return (
    isFunction(candidate.evalsha) && isFunction(candidate.eval) && isFunction(candidate.del)
  );
}

/**
 * Wraps a supported client.
 *
 * Detection is duck-typed because the two mainstream clients disagree on both
 * the method name and the argument shape: ioredis takes `evalsha(sha, numKeys,
 * ...keys, ...args)`, node-redis takes `evalSha(sha, { keys, arguments })`.
 */
export function createRedisAdapter(client: unknown): RedisAdapter {
  if (typeof client !== 'object' || client === null) {
    throw new ConfigurationError(
      'options.redis must be an ioredis client, a node-redis client, or a RedisAdapter.',
    );
  }

  const candidate = client as Partial<IoRedisLike & NodeRedisLike>;

  // ioredis (and ioredis.Cluster) — defineCommand tells it apart from a
  // hand-rolled adapter that also happens to expose a lowercase `evalsha`.
  if (isFunction(candidate.evalsha) && isFunction(candidate.defineCommand)) {
    const io = client as IoRedisLike;
    return {
      evalsha: (sha, keys, args) => io.evalsha(sha, keys.length, ...keys, ...args),
      eval: (script, keys, args) => io.eval(script, keys.length, ...keys, ...args),
      del: (keys) => (keys.length === 0 ? Promise.resolve(0) : io.del(...keys)),
    };
  }

  // node-redis v4, v5 and v6.
  if (isFunction(candidate.evalSha)) {
    const node = client as NodeRedisLike;
    return {
      evalsha: (sha, keys, args) => node.evalSha(sha, { keys, arguments: args }),
      eval: (script, keys, args) => node.eval(script, { keys, arguments: args }),
      del: (keys) => (keys.length === 0 ? Promise.resolve(0) : node.del(keys)),
    };
  }

  if (isRedisAdapter(client)) return client;

  throw new ConfigurationError(
    'Unrecognised Redis client. Pass an ioredis client, a node-redis client, ' +
      'or an object implementing the RedisAdapter interface.',
  );
}
