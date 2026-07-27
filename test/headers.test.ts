import { describe, expect, it } from 'vitest';

import {
  buildRateLimitHeaders,
  ConfigurationError,
  pickBinding,
  type ConsumeResult,
  type PolicyState,
} from '../src/index.js';

const NOW = 1_700_000_000_000;

function state(overrides: Partial<PolicyState> & Pick<PolicyState, 'name'>): PolicyState {
  const limit = overrides.limit ?? 10;
  const used = overrides.used ?? 0;
  return {
    limit,
    windowMs: 1_000,
    used,
    remaining: Math.max(0, limit - used),
    resetMs: 0,
    violated: false,
    ...overrides,
  };
}

function result(policies: PolicyState[], overrides: Partial<ConsumeResult> = {}): ConsumeResult {
  const binding = pickBinding(policies);
  return {
    allowed: policies.every((policy) => !policy.violated),
    key: 'client',
    cost: 1,
    now: NOW,
    policies,
    binding,
    limit: binding.limit,
    used: binding.used,
    remaining: binding.remaining,
    resetMs: binding.resetMs,
    retryAfterMs: 0,
    ...overrides,
  };
}

const twoTiers = [
  state({ name: 'burst', limit: 10, windowMs: 1_000, used: 3, resetMs: 900 }),
  state({ name: 'sustained', limit: 100, windowMs: 60_000, used: 36, resetMs: 41_200 }),
];

describe('buildRateLimitHeaders', () => {
  it('carries every tier in the draft-8 lists', () => {
    expect(buildRateLimitHeaders(result(twoTiers), 'draft-8')).toEqual({
      'RateLimit-Policy': '"burst";q=10;w=1, "sustained";q=100;w=60',
      RateLimit: '"burst";r=7;t=1, "sustained";r=64;t=42',
    });
  });

  it('falls back to the binding tier for draft-7', () => {
    expect(buildRateLimitHeaders(result(twoTiers), 'draft-7')).toEqual({
      'RateLimit-Policy': '10;w=1',
      RateLimit: 'limit=10, remaining=7, reset=1',
    });
  });

  it('writes the draft-6 triplet', () => {
    expect(buildRateLimitHeaders(result(twoTiers), 'draft-6')).toEqual({
      'RateLimit-Limit': '10',
      'RateLimit-Remaining': '7',
      'RateLimit-Reset': '1',
    });
  });

  it('writes the legacy triplet with an absolute reset', () => {
    expect(buildRateLimitHeaders(result(twoTiers), 'legacy')).toEqual({
      'X-RateLimit-Limit': '10',
      'X-RateLimit-Remaining': '7',
      'X-RateLimit-Reset': String(Math.ceil((NOW + 900) / 1000)),
    });
  });

  it('emits several formats at once', () => {
    const headers = buildRateLimitHeaders(result(twoTiers), ['draft-8', 'legacy']);
    expect(Object.keys(headers).sort()).toEqual([
      'RateLimit',
      'RateLimit-Policy',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ]);
  });

  it('adds Retry-After only on a rejection, rounded up to a whole second', () => {
    const rejected = result(
      [state({ name: 't0', limit: 2, used: 2, resetMs: 640, violated: true })],
      { allowed: false, retryAfterMs: 1_400 },
    );
    expect(buildRateLimitHeaders(rejected, 'draft-6')['Retry-After']).toBe('2');

    const barelyRejected = result(
      [state({ name: 't0', limit: 2, used: 2, resetMs: 40, violated: true })],
      { allowed: false, retryAfterMs: 40 },
    );
    // Never advertise a zero-second wait.
    expect(buildRateLimitHeaders(barelyRejected, 'draft-6')['Retry-After']).toBe('1');

    expect(buildRateLimitHeaders(result(twoTiers), 'draft-6')['Retry-After']).toBeUndefined();
  });

  it('rounds a sub-second window up so a policy never advertises w=0', () => {
    const headers = buildRateLimitHeaders(
      result([state({ name: 't0', limit: 5, windowMs: 250, used: 1, resetMs: 250 })]),
      'draft-8',
    );
    expect(headers['RateLimit-Policy']).toBe('"t0";q=5;w=1');
  });

  it('writes nothing when disabled', () => {
    expect(buildRateLimitHeaders(result(twoTiers), false)).toEqual({});
  });

  it('refuses an unknown format and the draft-7/draft-8 clash', () => {
    expect(() => buildRateLimitHeaders(result(twoTiers), 'draft-9' as 'draft-8')).toThrow(
      ConfigurationError,
    );
    expect(() => buildRateLimitHeaders(result(twoTiers), ['draft-8', 'draft-7'])).toThrow(
      ConfigurationError,
    );
  });
});

describe('pickBinding', () => {
  it('prefers a violated tier over a merely tight one', () => {
    const binding = pickBinding([
      state({ name: 'burst', limit: 10, used: 10, remaining: 0, violated: true, resetMs: 500 }),
      state({ name: 'sustained', limit: 100, used: 99, remaining: 1, resetMs: 30_000 }),
    ]);
    expect(binding.name).toBe('burst');
  });

  it('otherwise takes the lowest remaining quota', () => {
    const binding = pickBinding([
      state({ name: 'sustained', limit: 100, used: 36 }),
      state({ name: 'burst', limit: 10, used: 3 }),
    ]);
    expect(binding.name).toBe('burst');
  });

  it('breaks a tie on the tier that takes longest to replenish', () => {
    const binding = pickBinding([
      state({ name: 'fast', limit: 10, used: 5, resetMs: 800 }),
      state({ name: 'slow', limit: 10, used: 5, resetMs: 45_000 }),
    ]);
    expect(binding.name).toBe('slow');
  });
});
