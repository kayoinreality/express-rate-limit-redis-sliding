import type { Policy } from './types.js';

/**
 * Braces would open a competing hash tag and scatter a client's tiers across
 * different cluster slots, so they never survive into a key.
 */
export function sanitizeIdentifier(identifier: string): string {
  return identifier.replace(/[{}]/g, '_');
}

/**
 * Builds one key per tier.
 *
 * The identifier is wrapped in a hash tag so every tier of a given client lands
 * on the same Redis Cluster slot, which is what makes the multi-key EVALSHA
 * legal there.
 */
export function buildKeys(
  prefix: string,
  identifier: string,
  policies: readonly Policy[],
): string[] {
  const tag = sanitizeIdentifier(identifier);
  return policies.map((policy) => `${prefix}:{${tag}}:${policy.name}`);
}
