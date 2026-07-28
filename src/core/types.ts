/** A single rate limit tier, after defaults have been applied. */
export interface Policy {
  /** Stable identifier, surfaced in Redis keys and in `RateLimit-Policy`. */
  readonly name: string;
  /** Maximum number of request units allowed inside `windowMs`. */
  readonly limit: number;
  /** Width of the sliding window, in milliseconds. */
  readonly windowMs: number;
}

/** How one tier looked at the moment the request was evaluated. */
export interface PolicyState extends Policy {
  /** Units recorded inside the window, including the request just consumed. */
  readonly used: number;
  /** `limit - used`, floored at zero. */
  readonly remaining: number;
  /** Milliseconds until this tier is back to full quota. */
  readonly resetMs: number;
  /** True when this tier is the reason the request was rejected. */
  readonly violated: boolean;
}

/** The outcome of a `consume` or `peek` call. */
export interface ConsumeResult {
  /** False when at least one tier had no room for the request. */
  readonly allowed: boolean;
  /** Identifier the limits were evaluated against. */
  readonly key: string;
  /** Units the request asked for. Zero for `peek`. */
  readonly cost: number;
  /** Epoch milliseconds as seen by the configured clock source. */
  readonly now: number;
  /** Every tier, in declaration order. */
  readonly policies: readonly PolicyState[];
  /** The tier the single-value headers should describe. */
  readonly binding: PolicyState;
  /** Shorthand for `binding.limit`. */
  readonly limit: number;
  /** Shorthand for `binding.used`. */
  readonly used: number;
  /** Shorthand for `binding.remaining`. */
  readonly remaining: number;
  /** Shorthand for `binding.resetMs`. */
  readonly resetMs: number;
  /** Milliseconds until a retry could succeed. Zero when allowed. */
  readonly retryAfterMs: number;
}

/**
 * Where `now` comes from.
 *
 * `redis` reads the server clock, which keeps every application instance on the
 * same timeline. `local` uses `timeProvider`, which makes tests deterministic.
 */
export type ClockSource = 'redis' | 'local';

/** One tier as the caller declares it. */
export interface LimitSpec {
  /** Defaults to `t0`, `t1`, ... in declaration order. */
  readonly name?: string;
  readonly limit: number;
  readonly windowMs: number;
}

export interface SlidingWindowLimiterOptions {
  /** An `ioredis` client, a `node-redis` client, or your own `RedisAdapter`. */
  readonly redis: unknown;
  /** Tiers to evaluate together. Mutually exclusive with `limit`/`windowMs`. */
  readonly limits?: readonly LimitSpec[];
  /** Shorthand for a single tier. */
  readonly limit?: number;
  /** Shorthand for a single tier. */
  readonly windowMs?: number;
  /** Key namespace. Defaults to `srl`. */
  readonly prefix?: string;
  /** Defaults to `redis`. */
  readonly clock?: ClockSource;
  /** Used only when `clock` is `local`. Defaults to `Date.now`. */
  readonly timeProvider?: () => number;
}
