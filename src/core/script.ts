import { createHash } from 'node:crypto';

import type { RedisAdapter } from './redis/adapter.js';

/**
 * Sliding-window rate limiter evaluated across every tier in a single atomic pass.
 *
 * ```
 * KEYS[i]   sorted set holding one member per request unit recorded for tier i
 * ARGV[1]   '1' when `now` is supplied by the caller, '0' to read the server clock
 * ARGV[2]   caller supplied `now`, in milliseconds
 * ARGV[3]   unique seed for this request, used to build sorted set members
 * ARGV[4]   cost; 0 inspects the state without writing anything
 * ARGV[5..] windowMs and limit for each tier, in the order of KEYS
 * ```
 *
 * Returns a flat array of integers so that ioredis and node-redis decode it
 * identically: `[allowed, now, retryAfterMs, (used, resetMs, violated) * tiers]`.
 */
export const SLIDING_WINDOW_SCRIPT = `
if redis.replicate_commands then
  pcall(redis.replicate_commands)
end

local tiers = #KEYS
local now
if ARGV[1] == '1' then
  now = tonumber(ARGV[2])
else
  local clock = redis.call('TIME')
  now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
end

local seed = ARGV[3]
local cost = tonumber(ARGV[4])

-- A peek still answers "would the next request pass?", so it weighs as one.
local weight = cost
if weight < 1 then weight = 1 end

local windows = {}
local limits = {}
local used = {}
local violated = {}
local allowed = 1

for i = 1, tiers do
  local window = tonumber(ARGV[3 + i * 2])
  local limit = tonumber(ARGV[4 + i * 2])
  windows[i] = window
  limits[i] = limit
  -- Drop the tail that has slid out of the window before counting it.
  redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', now - window)
  local count = tonumber(redis.call('ZCARD', KEYS[i]))
  used[i] = count
  if count + weight > limit then
    allowed = 0
    violated[i] = 1
  else
    violated[i] = 0
  end
end

-- All or nothing: a request the slow tier rejects must not burn quota on the
-- fast one. Nothing above this point wrote to the keyspace except the tail GC.
if allowed == 1 and cost > 0 then
  for i = 1, tiers do
    local pending = {}
    for unit = 1, cost do
      pending[#pending + 1] = now
      pending[#pending + 1] = seed .. '-' .. unit
      -- unpack() is bounded by the Lua C stack, so commit in batches.
      if #pending >= 1000 or unit == cost then
        redis.call('ZADD', KEYS[i], unpack(pending))
        pending = {}
      end
    end
    -- Renewed on every commit, so the key dies exactly when the window drains.
    redis.call('PEXPIRE', KEYS[i], windows[i])
    used[i] = used[i] + cost
  end
end

local out = { allowed, now, 0 }
local retryAfterMs = 0

for i = 1, tiers do
  local window = windows[i]

  -- Full quota is back once the newest member leaves the window.
  local resetMs = 0
  local newest = redis.call('ZRANGE', KEYS[i], -1, -1, 'WITHSCORES')
  if newest[2] then
    resetMs = tonumber(newest[2]) + window - now
    if resetMs < 0 then resetMs = 0 end
  end

  if violated[i] == 1 then
    -- This many members have to age out before the request would fit.
    local needed = used[i] + weight - limits[i]
    if needed > used[i] then needed = used[i] end
    local wait = window
    if needed > 0 then
      -- The nth oldest member sits at index n-1 and leaves at score + window.
      local nth = redis.call('ZRANGE', KEYS[i], needed - 1, needed - 1, 'WITHSCORES')
      if nth[2] then
        wait = tonumber(nth[2]) + window - now
      end
    end
    if wait < 1 then wait = 1 end
    if wait > retryAfterMs then retryAfterMs = wait end
  end

  out[#out + 1] = used[i]
  out[#out + 1] = resetMs
  out[#out + 1] = violated[i]
end

out[3] = retryAfterMs
return out
`.trim();

/**
 * Pre-computed at module load so the very first call already goes out as
 * EVALSHA. The NOSCRIPT fallback below then covers Redis restarts and cluster
 * failover without any explicit script loading step.
 */
export const SLIDING_WINDOW_SCRIPT_SHA = createHash('sha1')
  .update(SLIDING_WINDOW_SCRIPT)
  .digest('hex');

function isNoScriptError(error: unknown): boolean {
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : String((error as { message?: unknown } | null)?.message ?? '');

  return message.includes('NOSCRIPT');
}

/** Runs the script as EVALSHA, falling back to EVAL when Redis has not cached it. */
export async function runSlidingWindowScript(
  adapter: RedisAdapter,
  keys: string[],
  args: string[],
): Promise<unknown> {
  try {
    return await adapter.evalsha(SLIDING_WINDOW_SCRIPT_SHA, keys, args);
  } catch (error) {
    if (!isNoScriptError(error)) throw error;
    return adapter.eval(SLIDING_WINDOW_SCRIPT, keys, args);
  }
}
