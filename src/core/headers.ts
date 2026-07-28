import { ConfigurationError } from './errors.js';
import type { ConsumeResult, PolicyState } from './types.js';

/**
 * - `draft-8` — `RateLimit` / `RateLimit-Policy` as structured field lists.
 *   The only format that can carry every tier at once.
 * - `draft-7` — `RateLimit: limit=…, remaining=…, reset=…`.
 * - `draft-6` — the `RateLimit-Limit` / `-Remaining` / `-Reset` triplet.
 * - `legacy`  — the `X-RateLimit-*` triplet, with an absolute reset timestamp.
 */
export type HeadersFormat = 'draft-8' | 'draft-7' | 'draft-6' | 'legacy';

export type HeadersOption = HeadersFormat | false | readonly HeadersFormat[];

export const HEADER_FORMATS: readonly HeadersFormat[] = [
  'draft-8',
  'draft-7',
  'draft-6',
  'legacy',
];

const secondsUntil = (ms: number): number => Math.max(0, Math.ceil(ms / 1000));

/** A window rounds up so that a sub-second tier never advertises `w=0`. */
const windowSeconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

function quote(name: string): string {
  // Names are validated on the way in, so this only guards against a hand-built
  // PolicyState smuggling a quote into a header.
  return `"${name.replace(/[\\"]/g, '')}"`;
}

function draft8Policy(policy: PolicyState): string {
  return `${quote(policy.name)};q=${policy.limit};w=${windowSeconds(policy.windowMs)}`;
}

function draft8State(policy: PolicyState): string {
  return `${quote(policy.name)};r=${policy.remaining};t=${secondsUntil(policy.resetMs)}`;
}

export function normalizeHeadersOption(option: HeadersOption): HeadersFormat[] {
  if (option === false) return [];
  const formats = Array.isArray(option) ? [...option] : [option as HeadersFormat];

  const seen = new Set<HeadersFormat>();
  for (const format of formats) {
    if (!HEADER_FORMATS.includes(format)) {
      throw new ConfigurationError(
        `Unknown header format ${JSON.stringify(format)}. Expected one of ${HEADER_FORMATS.join(', ')}, or false.`,
      );
    }
    seen.add(format);
  }

  if (seen.has('draft-8') && seen.has('draft-7')) {
    throw new ConfigurationError(
      'draft-8 and draft-7 both define RateLimit and RateLimit-Policy with different syntax; pick one.',
    );
  }

  return [...seen];
}

/**
 * Renders the headers for a result. Keys are returned in canonical casing, and
 * the caller decides how to write them onto the response.
 */
export function buildRateLimitHeaders(
  result: ConsumeResult,
  option: HeadersOption = 'draft-8',
): Record<string, string> {
  const formats = normalizeHeadersOption(option);
  if (formats.length === 0) return {};

  const headers: Record<string, string> = {};
  const binding = result.binding;

  for (const format of formats) {
    switch (format) {
      case 'draft-8':
        headers['RateLimit-Policy'] = result.policies.map(draft8Policy).join(', ');
        headers['RateLimit'] = result.policies.map(draft8State).join(', ');
        break;
      case 'draft-7':
        headers['RateLimit-Policy'] = `${binding.limit};w=${windowSeconds(binding.windowMs)}`;
        headers['RateLimit'] =
          `limit=${binding.limit}, remaining=${binding.remaining}, reset=${secondsUntil(binding.resetMs)}`;
        break;
      case 'draft-6':
        headers['RateLimit-Limit'] = String(binding.limit);
        headers['RateLimit-Remaining'] = String(binding.remaining);
        headers['RateLimit-Reset'] = String(secondsUntil(binding.resetMs));
        break;
      case 'legacy':
        headers['X-RateLimit-Limit'] = String(binding.limit);
        headers['X-RateLimit-Remaining'] = String(binding.remaining);
        // The legacy triplet reports an absolute unix timestamp, not a delta.
        headers['X-RateLimit-Reset'] = String(
          Math.ceil((result.now + binding.resetMs) / 1000),
        );
        break;
    }
  }

  if (!result.allowed) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil(result.retryAfterMs / 1000)));
  }

  return headers;
}
