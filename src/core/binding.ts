import type { PolicyState } from './types.js';

/**
 * Picks the tier that single-value header formats should describe.
 *
 * Only draft-8 can carry every tier at once. Everything older has room for one,
 * so we surface the tightest constraint: a tier that actually rejected the
 * request first, then the lowest remaining quota, then the one that takes
 * longest to replenish.
 */
export function pickBinding(policies: readonly PolicyState[]): PolicyState {
  let binding = policies[0];
  if (binding === undefined) {
    throw new RangeError('pickBinding requires at least one policy.');
  }

  for (let i = 1; i < policies.length; i += 1) {
    const candidate = policies[i]!;
    if (candidate.violated !== binding.violated) {
      if (candidate.violated) binding = candidate;
      continue;
    }
    if (candidate.remaining !== binding.remaining) {
      if (candidate.remaining < binding.remaining) binding = candidate;
      continue;
    }
    if (candidate.resetMs > binding.resetMs) binding = candidate;
  }

  return binding;
}
