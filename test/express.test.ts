import express, { type ErrorRequestHandler, type Express } from 'express';
import type IORedis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { rateLimit, SlidingWindowLimiter, type RateLimitOptions } from '../src/index.js';
import { createIoRedis, failingAdapter, fakeClock, uniquePrefix } from './helpers.js';

describe('rateLimit middleware', () => {
  let redis: IORedis;

  beforeAll(() => {
    redis = createIoRedis();
  });

  afterAll(async () => {
    await redis.quit();
  });

  function buildApp(options: Partial<RateLimitOptions> = {}): Express {
    const app = express();
    app.use(
      rateLimit({
        redis,
        limit: 2,
        windowMs: 60_000,
        prefix: uniquePrefix('express'),
        keyGenerator: () => 'client',
        ...options,
      } as RateLimitOptions),
    );
    app.get('/', (req, res) => {
      res.json({ ok: true, remaining: req.rateLimit?.remaining });
    });
    const onError: ErrorRequestHandler = (error, _req, res, _next) => {
      res.status(500).json({ error: (error as Error).message });
    };
    app.use(onError);
    return app;
  }

  it('serves the quota, then rejects with 429 and Retry-After', async () => {
    const app = buildApp();

    const first = await request(app).get('/').expect(200);
    expect(first.body).toEqual({ ok: true, remaining: 1 });
    expect(first.headers['ratelimit-policy']).toBe('"t0";q=2;w=60');
    expect(first.headers['ratelimit']).toBe('"t0";r=1;t=60');
    expect(first.headers['retry-after']).toBeUndefined();

    await request(app).get('/').expect(200);

    const rejected = await request(app).get('/').expect(429);
    expect(rejected.text).toBe('Too many requests, please try again later.');
    expect(rejected.headers['content-type']).toMatch(/text\/plain/);
    expect(rejected.headers['ratelimit']).toBe('"t0";r=0;t=60');
    expect(Number(rejected.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('honours statusCode, a JSON message and a custom header format', async () => {
    const app = buildApp({
      limit: 1,
      statusCode: 503,
      message: { error: 'slow down' },
      headers: 'legacy',
    });

    await request(app).get('/').expect(200);
    const rejected = await request(app).get('/').expect(503);
    expect(rejected.body).toEqual({ error: 'slow down' });
    expect(rejected.headers['x-ratelimit-limit']).toBe('1');
    expect(rejected.headers['x-ratelimit-remaining']).toBe('0');
    expect(rejected.headers['ratelimit']).toBeUndefined();
  });

  it('writes no headers at all when they are disabled', async () => {
    const app = buildApp({ limit: 1, headers: false });
    const response = await request(app).get('/').expect(200);
    expect(response.headers['ratelimit']).toBeUndefined();
    expect(response.headers['ratelimit-policy']).toBeUndefined();
  });

  it('hands the rejection to a custom handler', async () => {
    const app = buildApp({
      limit: 1,
      handler: (_req, res, _next, result) => {
        res.status(418).json({ retryAfterMs: result.retryAfterMs, tier: result.binding.name });
      },
    });

    await request(app).get('/').expect(200);
    const rejected = await request(app).get('/').expect(418);
    expect(rejected.body.tier).toBe('t0');
    expect(rejected.body.retryAfterMs).toBeGreaterThan(0);
  });

  it('lets skip bypass the limiter entirely', async () => {
    const app = buildApp({ limit: 1, skip: (req) => req.path === '/' });
    for (let i = 0; i < 5; i += 1) {
      const response = await request(app).get('/').expect(200);
      // Skipped requests never touch Redis, so nothing is attached.
      expect(response.body.remaining).toBeUndefined();
    }
  });

  it('separates clients by the generated key', async () => {
    const app = buildApp({
      limit: 1,
      keyGenerator: (req) => String(req.headers['x-api-key'] ?? 'anonymous'),
    });

    await request(app).get('/').set('x-api-key', 'alice').expect(200);
    await request(app).get('/').set('x-api-key', 'alice').expect(429);
    await request(app).get('/').set('x-api-key', 'bob').expect(200);
  });

  it('charges a per-request cost', async () => {
    const app = buildApp({ limit: 10, cost: (req) => (req.path === '/' ? 4 : 1) });

    expect((await request(app).get('/').expect(200)).body.remaining).toBe(6);
    expect((await request(app).get('/').expect(200)).body.remaining).toBe(2);
    await request(app).get('/').expect(429);
  });

  it('shares one limiter across routes', async () => {
    const limiter = new SlidingWindowLimiter({
      redis,
      limit: 2,
      windowMs: 60_000,
      prefix: uniquePrefix('shared'),
    });

    const app = express();
    app.use(rateLimit({ limiter, keyGenerator: () => 'client' }));
    app.get('/a', (_req, res) => void res.send('a'));
    app.get('/b', (_req, res) => void res.send('b'));

    await request(app).get('/a').expect(200);
    await request(app).get('/b').expect(200);
    await request(app).get('/a').expect(429);
  });

  it('exposes the full result on req.rateLimit', async () => {
    const clock = fakeClock();
    const app = express();
    app.use(
      rateLimit({
        redis,
        prefix: uniquePrefix('inspect'),
        clock: 'local',
        timeProvider: clock.now,
        keyGenerator: () => 'client',
        limits: [
          { name: 'burst', limit: 5, windowMs: 1_000 },
          { name: 'sustained', limit: 50, windowMs: 60_000 },
        ],
      }),
    );
    app.get('/', (req, res) => void res.json(req.rateLimit));

    const response = await request(app).get('/').expect(200);
    expect(response.body.allowed).toBe(true);
    expect(response.body.now).toBe(clock.now());
    expect(response.body.policies.map((policy: { name: string }) => policy.name)).toEqual([
      'burst',
      'sustained',
    ]);
    expect(response.body.binding.name).toBe('burst');
  });

  describe('when Redis is unreachable', () => {
    it('lets the request through by default', async () => {
      const onStoreError = vi.fn();
      const app = buildApp({ redis: failingAdapter(), onStoreError });

      await request(app).get('/').expect(200);
      expect(onStoreError).toHaveBeenCalledTimes(1);
      expect(onStoreError.mock.calls[0]![0]).toBeInstanceOf(Error);
    });

    it('answers 503 when told to fail closed', async () => {
      const app = buildApp({ redis: failingAdapter(), onError: 'deny' });
      const response = await request(app).get('/').expect(503);
      expect(response.text).toBe('Rate limiter unavailable, please try again later.');
    });

    it('defers to a custom error handler', async () => {
      const app = buildApp({
        redis: failingAdapter(),
        onError: (_error, _req, res) => {
          res.status(200).json({ degraded: true });
        },
      });
      const response = await request(app).get('/').expect(200);
      expect(response.body).toEqual({ degraded: true });
    });

    it('still routes a real disconnected client through the same path', async () => {
      const dead = createIoRedis();
      await dead.quit();

      const app = buildApp({ redis: dead, onError: 'deny' });
      await request(app).get('/').expect(503);
    });
  });

  it('sends a broken keyGenerator to the Express error handler', async () => {
    const app = buildApp({
      keyGenerator: () => {
        throw new Error('bad key');
      },
    });

    const response = await request(app).get('/').expect(500);
    expect(response.body).toEqual({ error: 'bad key' });
  });

  it('validates its options up front', () => {
    expect(() => rateLimit({ limit: 1, windowMs: 1_000 })).toThrow(/options.redis/);
    expect(() => rateLimit({ redis, limit: 1, windowMs: 1, headers: 'draft-9' as 'draft-8' })).toThrow(
      /Unknown header format/,
    );
    expect(() =>
      rateLimit({ redis, limit: 1, windowMs: 1, onError: 'shrug' as 'allow' }),
    ).toThrow(/options.onError/);
  });
});
