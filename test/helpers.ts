import IORedis from 'ioredis';
import { createClient } from 'redis';

import type { RedisAdapter } from '../src/index.js';

export const REDIS_HOST = process.env.SLIDING_TEST_REDIS_HOST ?? '127.0.0.1';

export function redisPort(): number {
  const port = Number(process.env.SLIDING_TEST_REDIS_PORT);
  if (!Number.isInteger(port)) throw new Error('Test Redis port was never provided.');
  return port;
}

export function createIoRedis(): IORedis {
  return new IORedis({ host: REDIS_HOST, port: redisPort(), maxRetriesPerRequest: 2 });
}

export async function createNodeRedis() {
  const client = createClient({ url: `redis://${REDIS_HOST}:${redisPort()}` });
  await client.connect();
  return client;
}

let counter = 0;

/** Namespaces every test so files can share one server without colliding. */
export function uniquePrefix(label: string): string {
  counter += 1;
  return `test.${label}.${Date.now().toString(36)}.${counter}`;
}

export interface FakeClock {
  now: () => number;
  advance: (ms: number) => void;
}

/**
 * Drives `clock: 'local'` so window arithmetic is exact and the suite never
 * sleeps. Starts on a window boundary to keep fixed-window comparisons honest.
 */
export function fakeClock(start = 1_700_000_000_000): FakeClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

/** A client that always fails, for exercising the Redis-outage paths. */
export function failingAdapter(error = new Error('redis is down')): RedisAdapter {
  return {
    evalsha: () => Promise.reject(error),
    eval: () => Promise.reject(error),
    del: () => Promise.reject(error),
  };
}
