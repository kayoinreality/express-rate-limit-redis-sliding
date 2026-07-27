import type IORedis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SlidingWindowLimiter } from '../src/index.js';
import { createIoRedis, fakeClock, uniquePrefix } from './helpers.js';

/**
 * The reference implementation this package exists to replace: a counter keyed
 * by `floor(now / windowMs)`, which resets the moment the bucket rolls over.
 */
async function fixedWindowAllows(
  redis: IORedis,
  key: string,
  limit: number,
  windowMs: number,
  now: number,
): Promise<boolean> {
  const bucket = `${key}:${Math.floor(now / windowMs)}`;
  const count = await redis.incr(bucket);
  if (count === 1) await redis.pexpire(bucket, windowMs);
  return count <= limit;
}

describe('sliding window versus fixed window', () => {
  let redis: IORedis;

  beforeAll(() => {
    redis = createIoRedis();
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('refuses the burst that a fixed window lets through at the boundary', async () => {
    const limit = 5;
    const windowMs = 1_000;
    const clock = fakeClock();
    const prefix = uniquePrefix('boundary');

    const limiter = new SlidingWindowLimiter({
      redis,
      limit,
      windowMs,
      prefix,
      clock: 'local',
      timeProvider: clock.now,
    });

    const fixedKey = `${prefix}:fixed`;
    const sliding: boolean[] = [];
    const fixed: boolean[] = [];

    // 100ms before the boundary: both are happy to serve the full quota.
    clock.advance(900);
    for (let i = 0; i < limit; i += 1) {
      sliding.push((await limiter.consume('client')).allowed);
      fixed.push(await fixedWindowAllows(redis, fixedKey, limit, windowMs, clock.now()));
    }
    expect(sliding).toEqual([true, true, true, true, true]);
    expect(fixed).toEqual([true, true, true, true, true]);

    // 100ms later, on the far side of the boundary. The fixed window has rolled
    // its bucket and hands out a second full quota: 10 requests in 100ms.
    clock.advance(100);
    const slidingAfter: boolean[] = [];
    const fixedAfter: boolean[] = [];
    for (let i = 0; i < limit; i += 1) {
      slidingAfter.push((await limiter.consume('client')).allowed);
      fixedAfter.push(await fixedWindowAllows(redis, fixedKey, limit, windowMs, clock.now()));
    }

    expect(fixedAfter).toEqual([true, true, true, true, true]);
    expect(slidingAfter).toEqual([false, false, false, false, false]);
  });

  it('lets the client back in only once the tail leaves the window', async () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({
      redis,
      limit: 2,
      windowMs: 1_000,
      prefix: uniquePrefix('tail'),
      clock: 'local',
      timeProvider: clock.now,
    });

    clock.advance(900);
    await limiter.consume('client');
    await limiter.consume('client');

    const blocked = await limiter.consume('client');
    expect(blocked.allowed).toBe(false);
    // Both entries sit at t=900 and leave at t=1900, one second out.
    expect(blocked.retryAfterMs).toBe(1_000);

    // One millisecond short of the tail ageing out.
    clock.advance(999);
    expect((await limiter.consume('client')).allowed).toBe(false);

    clock.advance(1);
    expect((await limiter.consume('client')).allowed).toBe(true);
  });
});
