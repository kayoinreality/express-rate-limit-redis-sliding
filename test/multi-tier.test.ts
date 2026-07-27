import type IORedis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SlidingWindowLimiter } from '../src/index.js';
import { createIoRedis, fakeClock, uniquePrefix } from './helpers.js';

describe('multiple tiers', () => {
  let redis: IORedis;

  beforeAll(() => {
    redis = createIoRedis();
  });

  afterAll(async () => {
    await redis.quit();
  });

  function build(prefix: string, timeProvider: () => number): SlidingWindowLimiter {
    return new SlidingWindowLimiter({
      redis,
      prefix,
      clock: 'local',
      timeProvider,
      limits: [
        { name: 'burst', limit: 3, windowMs: 1_000 },
        { name: 'sustained', limit: 10, windowMs: 60_000 },
      ],
    });
  }

  it('does not spend the slow tier on a request the fast tier rejects', async () => {
    const clock = fakeClock();
    const limiter = build(uniquePrefix('atomic'), clock.now);

    for (let i = 0; i < 3; i += 1) {
      expect((await limiter.consume('client')).allowed).toBe(true);
      clock.advance(1);
    }

    const rejected = await limiter.consume('client');
    expect(rejected.allowed).toBe(false);

    const burst = rejected.policies.find((policy) => policy.name === 'burst')!;
    const sustained = rejected.policies.find((policy) => policy.name === 'sustained')!;

    expect(burst.violated).toBe(true);
    expect(burst.used).toBe(3);
    // The whole point of the all-or-nothing commit: the minute-long tier still
    // shows three, not four.
    expect(sustained.violated).toBe(false);
    expect(sustained.used).toBe(3);
    expect(sustained.remaining).toBe(7);
  });

  it('reports the tier that actually blocks the request', async () => {
    const clock = fakeClock();
    const limiter = build(uniquePrefix('binding'), clock.now);

    // Spend the whole sustained quota, one burst-sized batch per second.
    for (let batch = 0; batch < 3; batch += 1) {
      for (let i = 0; i < 3; i += 1) {
        expect((await limiter.consume('client')).allowed).toBe(true);
        clock.advance(1);
      }
      clock.advance(1_000);
    }
    expect((await limiter.consume('client')).allowed).toBe(true);

    const rejected = await limiter.consume('client');
    expect(rejected.allowed).toBe(false);
    expect(rejected.binding.name).toBe('sustained');
    expect(rejected.binding.remaining).toBe(0);

    // The burst window has long since drained, so only the slow tier is angry.
    expect(rejected.policies.find((policy) => policy.name === 'burst')!.violated).toBe(false);
    // Retry-After follows the slowest violated tier: the oldest of ten entries
    // sits at t=0 and leaves a minute later, with 3009ms already elapsed.
    expect(rejected.retryAfterMs).toBe(60_000 - 3_009);
  });

  it('takes the longest wait when several tiers are violated at once', async () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({
      redis,
      prefix: uniquePrefix('both'),
      clock: 'local',
      timeProvider: clock.now,
      limits: [
        { name: 'fast', limit: 2, windowMs: 1_000 },
        { name: 'slow', limit: 2, windowMs: 5_000 },
      ],
    });

    await limiter.consume('client');
    await limiter.consume('client');

    const rejected = await limiter.consume('client');
    expect(rejected.allowed).toBe(false);
    expect(rejected.policies.every((policy) => policy.violated)).toBe(true);
    expect(rejected.retryAfterMs).toBe(5_000);
  });
});
