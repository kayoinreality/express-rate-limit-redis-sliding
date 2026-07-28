import type IORedis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ConfigurationError, SlidingWindowLimiter, StoreError } from '../src/index.js';
import { createIoRedis, failingAdapter, fakeClock, uniquePrefix } from './helpers.js';

describe('SlidingWindowLimiter', () => {
  let redis: IORedis;

  beforeAll(() => {
    redis = createIoRedis();
  });

  afterAll(async () => {
    await redis.quit();
  });

  function build(
    prefix: string,
    overrides: Partial<ConstructorParameters<typeof SlidingWindowLimiter>[0]> = {},
  ): SlidingWindowLimiter {
    return new SlidingWindowLimiter({
      redis,
      limit: 3,
      windowMs: 1_000,
      prefix,
      ...overrides,
    });
  }

  it('counts down remaining and reports a reset', async () => {
    const limiter = build(uniquePrefix('basic'));

    const first = await limiter.consume('client');
    expect(first).toMatchObject({ allowed: true, used: 1, remaining: 2, retryAfterMs: 0 });
    expect(first.resetMs).toBeGreaterThan(0);
    expect(first.resetMs).toBeLessThanOrEqual(1_000);
    expect(first.policies).toHaveLength(1);
    expect(first.binding.name).toBe('t0');
  });

  it('peek reports the state without recording anything', async () => {
    const prefix = uniquePrefix('peek');
    const limiter = build(prefix);

    const empty = await limiter.peek('client');
    expect(empty).toMatchObject({ allowed: true, used: 0, remaining: 3, cost: 0 });
    expect(await redis.exists(...limiter.keysFor('client'))).toBe(0);

    await limiter.consume('client');
    expect((await limiter.peek('client')).used).toBe(1);
    expect((await limiter.peek('client')).used).toBe(1);
  });

  it('peek at the limit answers for the next request, not the last one', async () => {
    const limiter = build(uniquePrefix('peek-full'));
    for (let i = 0; i < 3; i += 1) await limiter.consume('client');

    const peeked = await limiter.peek('client');
    expect(peeked.allowed).toBe(false);
    expect(peeked.remaining).toBe(0);
    expect(peeked.retryAfterMs).toBeGreaterThan(0);
    // Still a read: the rejection did not add a fourth entry.
    expect(await redis.zcard(limiter.keysFor('client')[0]!)).toBe(3);
  });

  it('spends several units at once', async () => {
    const clock = fakeClock();
    const limiter = build(uniquePrefix('cost'), {
      limit: 5,
      clock: 'local',
      timeProvider: clock.now,
    });

    expect(await limiter.consume('client', 3)).toMatchObject({ used: 3, remaining: 2 });
    const rejected = await limiter.consume('client', 3);
    expect(rejected.allowed).toBe(false);
    expect(rejected.used).toBe(3);
    // One entry has to age out before three more would fit.
    expect(rejected.retryAfterMs).toBe(1_000);
  });

  it('rejects a cost that could never fit', async () => {
    const limiter = build(uniquePrefix('cost-range'));
    await expect(limiter.consume('client', 4)).rejects.toThrow(RangeError);
    await expect(limiter.consume('client', -1)).rejects.toThrow(RangeError);
    await expect(limiter.consume('client', 1.5)).rejects.toThrow(RangeError);
  });

  it('expires keys when the window drains', async () => {
    const limiter = build(uniquePrefix('ttl'), { windowMs: 2_000 });
    await limiter.consume('client');

    const ttl = await redis.pttl(limiter.keysFor('client')[0]!);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(2_000);
  });

  it('reset clears every tier', async () => {
    const limiter = new SlidingWindowLimiter({
      redis,
      prefix: uniquePrefix('reset'),
      limits: [
        { name: 'burst', limit: 2, windowMs: 1_000 },
        { name: 'sustained', limit: 5, windowMs: 60_000 },
      ],
    });

    await limiter.consume('client');
    await limiter.consume('client');
    expect((await limiter.consume('client')).allowed).toBe(false);

    await limiter.reset('client');
    expect(await redis.exists(...limiter.keysFor('client'))).toBe(0);
    expect((await limiter.consume('client')).allowed).toBe(true);
  });

  it('keeps every tier of a client in one cluster slot', () => {
    const limiter = new SlidingWindowLimiter({
      redis,
      prefix: 'srl',
      limits: [
        { name: 'burst', limit: 2, windowMs: 1_000 },
        { name: 'sustained', limit: 5, windowMs: 60_000 },
      ],
    });

    expect(limiter.keysFor('user:42')).toEqual(['srl:{user:42}:burst', 'srl:{user:42}:sustained']);
    // Braces in the identifier would open a competing hash tag.
    expect(limiter.keysFor('a{b}c')).toEqual(['srl:{a_b_c}:burst', 'srl:{a_b_c}:sustained']);
  });

  it('isolates identifiers from one another', async () => {
    const limiter = build(uniquePrefix('isolation'), { limit: 1 });

    expect((await limiter.consume('alice')).allowed).toBe(true);
    expect((await limiter.consume('alice')).allowed).toBe(false);
    expect((await limiter.consume('bob')).allowed).toBe(true);
  });

  it('wraps Redis failures in StoreError', async () => {
    const limiter = new SlidingWindowLimiter({
      redis: failingAdapter(),
      limit: 1,
      windowMs: 1_000,
    });

    await expect(limiter.consume('client')).rejects.toThrow(StoreError);
    await expect(limiter.reset('client')).rejects.toThrow(StoreError);
  });

  describe('option validation', () => {
    it('needs at least one limit', () => {
      expect(() => new SlidingWindowLimiter({ redis })).toThrow(ConfigurationError);
    });

    it('refuses the shorthand and the array together', () => {
      expect(
        () =>
          new SlidingWindowLimiter({
            redis,
            limit: 1,
            windowMs: 1_000,
            limits: [{ limit: 1, windowMs: 1_000 }],
          }),
      ).toThrow(ConfigurationError);
    });

    it('refuses duplicate, malformed and non-positive tiers', () => {
      expect(
        () =>
          new SlidingWindowLimiter({
            redis,
            limits: [
              { name: 'a', limit: 1, windowMs: 1_000 },
              { name: 'a', limit: 2, windowMs: 2_000 },
            ],
          }),
      ).toThrow(/Duplicate limit name/);

      expect(
        () => new SlidingWindowLimiter({ redis, limits: [{ name: 'a b', limit: 1, windowMs: 1 }] }),
      ).toThrow(ConfigurationError);

      expect(() => new SlidingWindowLimiter({ redis, limit: 0, windowMs: 1_000 })).toThrow(
        ConfigurationError,
      );
      expect(() => new SlidingWindowLimiter({ redis, limit: 1, windowMs: 0 })).toThrow(
        ConfigurationError,
      );
    });

    it('refuses a prefix that would break the hash tag', () => {
      expect(() => new SlidingWindowLimiter({ redis, limit: 1, windowMs: 1, prefix: 'a{b' })).toThrow(
        ConfigurationError,
      );
    });

    it('refuses an unknown clock source and an unusable client', () => {
      expect(
        () =>
          new SlidingWindowLimiter({
            redis,
            limit: 1,
            windowMs: 1,
            clock: 'wall' as 'redis',
          }),
      ).toThrow(ConfigurationError);

      expect(() => new SlidingWindowLimiter({ redis: {}, limit: 1, windowMs: 1 })).toThrow(
        /Unrecognised Redis client/,
      );
    });

    it('refuses an empty identifier', async () => {
      const limiter = build(uniquePrefix('identifier'));
      await expect(limiter.consume('')).rejects.toThrow(ConfigurationError);
    });
  });
});
