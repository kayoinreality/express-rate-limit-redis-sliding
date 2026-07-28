import type IORedis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createRedisAdapter,
  isRedisAdapter,
  SlidingWindowLimiter,
  SLIDING_WINDOW_SCRIPT_SHA,
} from '../src/index.js';
import { createIoRedis, createNodeRedis, fakeClock, uniquePrefix } from './helpers.js';

interface Handle {
  client: unknown;
  close: () => Promise<void>;
}

const clients: Array<[string, () => Promise<Handle>]> = [
  [
    'ioredis',
    async () => {
      const client = createIoRedis();
      return {
        client,
        close: async () => {
          await client.quit();
        },
      };
    },
  ],
  [
    'node-redis',
    async () => {
      const client = await createNodeRedis();
      return {
        client,
        close: async () => {
          await client.quit();
        },
      };
    },
  ],
];

describe.each(clients)('%s client', (name, open) => {
  let handle: Handle;
  let admin: IORedis;

  beforeAll(async () => {
    handle = await open();
    admin = createIoRedis();
  });

  afterAll(async () => {
    await handle.close();
    await admin.quit();
  });

  function build(prefix: string, timeProvider: () => number): SlidingWindowLimiter {
    return new SlidingWindowLimiter({
      redis: handle.client,
      prefix,
      clock: 'local',
      timeProvider,
      limits: [
        { name: 'burst', limit: 2, windowMs: 1_000 },
        { name: 'sustained', limit: 5, windowMs: 60_000 },
      ],
    });
  }

  it('decodes the script reply identically', async () => {
    const clock = fakeClock();
    const limiter = build(uniquePrefix(`adapter.${name}`), clock.now);

    const first = await limiter.consume('client');
    expect(first).toMatchObject({ allowed: true, retryAfterMs: 0 });
    expect(first.now).toBe(clock.now());
    expect(first.policies).toEqual([
      {
        name: 'burst',
        limit: 2,
        windowMs: 1_000,
        used: 1,
        remaining: 1,
        resetMs: 1_000,
        violated: false,
      },
      {
        name: 'sustained',
        limit: 5,
        windowMs: 60_000,
        used: 1,
        remaining: 4,
        resetMs: 60_000,
        violated: false,
      },
    ]);

    await limiter.consume('client');
    const rejected = await limiter.consume('client');
    expect(rejected.allowed).toBe(false);
    expect(rejected.retryAfterMs).toBe(1_000);
    expect(rejected.binding.name).toBe('burst');
  });

  it('reads the Redis clock when asked to', async () => {
    const limiter = new SlidingWindowLimiter({
      redis: handle.client,
      prefix: uniquePrefix(`clock.${name}`),
      limit: 1,
      windowMs: 1_000,
    });

    const before = Date.now();
    const result = await limiter.consume('client');
    const after = Date.now();

    // Server and test share a machine here, so the server clock has to land
    // inside the window we just measured.
    expect(result.now).toBeGreaterThanOrEqual(before - 1_000);
    expect(result.now).toBeLessThanOrEqual(after + 1_000);
  });

  it('peeks and resets', async () => {
    const clock = fakeClock();
    const limiter = build(uniquePrefix(`reset.${name}`), clock.now);

    await limiter.consume('client');
    await limiter.consume('client');
    expect((await limiter.peek('client')).allowed).toBe(false);

    await limiter.reset('client');
    expect((await limiter.peek('client')).allowed).toBe(true);
    expect((await limiter.consume('client')).allowed).toBe(true);
  });

  it('falls back to EVAL after the script cache is flushed', async () => {
    const clock = fakeClock();
    const limiter = build(uniquePrefix(`noscript.${name}`), clock.now);

    await admin.script('FLUSH');
    expect(await admin.script('EXISTS', SLIDING_WINDOW_SCRIPT_SHA)).toEqual([0]);

    expect((await limiter.consume('client')).allowed).toBe(true);

    // EVAL caches the script, so the next call is an EVALSHA hit again.
    expect(await admin.script('EXISTS', SLIDING_WINDOW_SCRIPT_SHA)).toEqual([1]);
    expect((await limiter.consume('client')).allowed).toBe(true);
  });

  it('is recognised by createRedisAdapter', () => {
    const adapter = createRedisAdapter(handle.client);
    expect(isRedisAdapter(adapter)).toBe(true);
  });
});

describe('custom adapters', () => {
  it('accepts anything that implements the interface', async () => {
    const io = createIoRedis();
    const inner = createRedisAdapter(io);
    const calls: string[] = [];

    const limiter = new SlidingWindowLimiter({
      redis: {
        evalsha: (sha: string, keys: string[], args: string[]) => {
          calls.push('evalsha');
          return inner.evalsha(sha, keys, args);
        },
        eval: (script: string, keys: string[], args: string[]) => {
          calls.push('eval');
          return inner.eval(script, keys, args);
        },
        del: (keys: string[]) => {
          calls.push('del');
          return inner.del(keys);
        },
      },
      prefix: uniquePrefix('custom'),
      limit: 1,
      windowMs: 1_000,
    });

    expect((await limiter.consume('client')).allowed).toBe(true);
    await limiter.reset('client');
    expect(calls).toEqual(['evalsha', 'del']);

    await io.quit();
  });
});
