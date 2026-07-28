import { randomBytes } from 'node:crypto';

import { pickBinding } from './binding.js';
import { ConfigurationError, StoreError } from './errors.js';
import { buildKeys } from './keys.js';
import { createRedisAdapter, type RedisAdapter } from './redis/adapter.js';
import { runSlidingWindowScript } from './script.js';
import type {
  ConsumeResult,
  LimitSpec,
  Policy,
  PolicyState,
  SlidingWindowLimiterOptions,
} from './types.js';

/** Kept tight so a name is always a safe structured-field token and key segment. */
const POLICY_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Members have to be unique per request, or two requests landing on the same
 * millisecond would collapse into one sorted set entry. A per-process random
 * prefix plus a counter is enough, and far cheaper than a UUID per call.
 */
const SEED_PREFIX = randomBytes(6).toString('hex');
let seedCounter = 0;

function nextSeed(): string {
  seedCounter += 1;
  if (seedCounter >= Number.MAX_SAFE_INTEGER) seedCounter = 1;
  return `${SEED_PREFIX}${seedCounter.toString(36)}`;
}

function assertPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ConfigurationError(`${label} must be a positive integer, received ${String(value)}.`);
  }
  return value;
}

function normalizePolicies(options: SlidingWindowLimiterOptions): Policy[] {
  const { limits, limit, windowMs } = options;
  const hasShorthand = limit !== undefined || windowMs !== undefined;

  if (limits !== undefined && hasShorthand) {
    throw new ConfigurationError(
      'Pass either options.limits or the options.limit/options.windowMs shorthand, not both.',
    );
  }

  const specs: readonly LimitSpec[] = limits ?? (hasShorthand ? [{ limit: limit!, windowMs: windowMs! }] : []);

  if (specs.length === 0) {
    throw new ConfigurationError(
      'At least one limit is required. Pass options.limits, or options.limit with options.windowMs.',
    );
  }

  const seen = new Set<string>();
  return specs.map((spec, index) => {
    if (typeof spec !== 'object' || spec === null) {
      throw new ConfigurationError(`limits[${index}] must be an object.`);
    }

    const name = spec.name ?? `t${index}`;
    if (typeof name !== 'string' || !POLICY_NAME.test(name)) {
      throw new ConfigurationError(
        `limits[${index}].name must match ${String(POLICY_NAME)}, received ${JSON.stringify(name)}.`,
      );
    }
    if (seen.has(name)) {
      throw new ConfigurationError(`Duplicate limit name ${JSON.stringify(name)}.`);
    }
    seen.add(name);

    return {
      name,
      limit: assertPositiveInteger(spec.limit, `limits[${index}].limit`),
      windowMs: assertPositiveInteger(spec.windowMs, `limits[${index}].windowMs`),
    };
  });
}

/**
 * Exact sliding-window rate limiting on Redis sorted sets.
 *
 * Every tier is evaluated and committed inside one Lua script, so a request the
 * slowest tier rejects never consumes quota from the fastest one.
 */
export class SlidingWindowLimiter {
  /** Every tier, in declaration order. */
  readonly policies: readonly Policy[];
  /** Key namespace in use. */
  readonly prefix: string;

  readonly #adapter: RedisAdapter;
  readonly #useLocalClock: boolean;
  readonly #timeProvider: () => number;
  readonly #smallestLimit: number;
  readonly #tierArgs: string[];

  constructor(options: SlidingWindowLimiterOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new ConfigurationError('SlidingWindowLimiter requires an options object.');
    }

    this.policies = normalizePolicies(options);

    const prefix = options.prefix ?? 'srl';
    if (typeof prefix !== 'string' || prefix.length === 0 || /[{}]/.test(prefix)) {
      throw new ConfigurationError(
        `options.prefix must be a non-empty string without braces, received ${JSON.stringify(prefix)}.`,
      );
    }
    this.prefix = prefix;

    const clock = options.clock ?? 'redis';
    if (clock !== 'redis' && clock !== 'local') {
      throw new ConfigurationError(
        `options.clock must be 'redis' or 'local', received ${JSON.stringify(clock)}.`,
      );
    }
    this.#useLocalClock = clock === 'local';

    if (options.timeProvider !== undefined && typeof options.timeProvider !== 'function') {
      throw new ConfigurationError('options.timeProvider must be a function.');
    }
    this.#timeProvider = options.timeProvider ?? Date.now;

    this.#adapter = createRedisAdapter(options.redis);
    this.#smallestLimit = Math.min(...this.policies.map((policy) => policy.limit));
    this.#tierArgs = this.policies.flatMap((policy) => [
      String(policy.windowMs),
      String(policy.limit),
    ]);
  }

  /** The Redis keys this limiter touches for an identifier. */
  keysFor(identifier: string): string[] {
    return buildKeys(this.prefix, this.#assertIdentifier(identifier), this.policies);
  }

  /** Records `cost` units against every tier, atomically. */
  async consume(identifier: string, cost = 1): Promise<ConsumeResult> {
    if (!Number.isInteger(cost) || cost < 0) {
      throw new RangeError(`cost must be a non-negative integer, received ${String(cost)}.`);
    }
    if (cost > this.#smallestLimit) {
      throw new RangeError(
        `cost ${cost} exceeds the smallest configured limit (${this.#smallestLimit}) and can never succeed.`,
      );
    }
    return this.#run(identifier, cost);
  }

  /**
   * Reads the current state without recording anything.
   *
   * `allowed` answers "would a single unit pass right now?", so a client sitting
   * exactly at its limit peeks as rejected.
   */
  async peek(identifier: string): Promise<ConsumeResult> {
    return this.#run(identifier, 0);
  }

  /** Clears every tier for an identifier. */
  async reset(identifier: string): Promise<void> {
    const keys = this.keysFor(identifier);
    try {
      await this.#adapter.del(keys);
    } catch (error) {
      throw new StoreError(`Failed to reset rate limit for ${identifier}.`, { cause: error });
    }
  }

  #assertIdentifier(identifier: string): string {
    if (typeof identifier !== 'string' || identifier.length === 0) {
      throw new ConfigurationError('identifier must be a non-empty string.');
    }
    return identifier;
  }

  async #run(identifier: string, cost: number): Promise<ConsumeResult> {
    const key = this.#assertIdentifier(identifier);
    const keys = buildKeys(this.prefix, key, this.policies);
    const args = [
      this.#useLocalClock ? '1' : '0',
      this.#useLocalClock ? String(Math.floor(this.#timeProvider())) : '0',
      nextSeed(),
      String(cost),
      ...this.#tierArgs,
    ];

    let raw: unknown;
    try {
      raw = await runSlidingWindowScript(this.#adapter, keys, args);
    } catch (error) {
      throw new StoreError(`Rate limit check failed for ${key}.`, { cause: error });
    }

    return this.#decode(raw, key, cost);
  }

  #decode(raw: unknown, key: string, cost: number): ConsumeResult {
    const expected = 3 + this.policies.length * 3;
    if (!Array.isArray(raw) || raw.length !== expected) {
      throw new StoreError(
        `Unexpected reply from the rate limit script: expected ${expected} values, received ${
          Array.isArray(raw) ? raw.length : typeof raw
        }.`,
      );
    }

    const at = (index: number, label: string): number => {
      const value = raw[index];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string') {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) return parsed;
      }
      throw new StoreError(`Rate limit script returned a non-numeric ${label}.`);
    };

    const allowed = at(0, 'allowed') === 1;
    const now = at(1, 'now');
    const retryAfterMs = at(2, 'retryAfterMs');

    const policies: PolicyState[] = this.policies.map((policy, index) => {
      const base = 3 + index * 3;
      const used = at(base, `used for ${policy.name}`);
      return {
        ...policy,
        used,
        remaining: Math.max(0, policy.limit - used),
        resetMs: at(base + 1, `resetMs for ${policy.name}`),
        violated: at(base + 2, `violated for ${policy.name}`) === 1,
      };
    });

    const binding = pickBinding(policies);

    return {
      allowed,
      key,
      cost,
      now,
      policies,
      binding,
      limit: binding.limit,
      used: binding.used,
      remaining: binding.remaining,
      resetMs: binding.resetMs,
      retryAfterMs: allowed ? 0 : retryAfterMs,
    };
  }
}
