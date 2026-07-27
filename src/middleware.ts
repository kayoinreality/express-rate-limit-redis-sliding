import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { ConfigurationError, StoreError } from './core/errors.js';
import { buildRateLimitHeaders, normalizeHeadersOption, type HeadersOption } from './core/headers.js';
import { ipKeyGenerator } from './core/ip.js';
import { SlidingWindowLimiter } from './core/limiter.js';
import type { ConsumeResult, SlidingWindowLimiterOptions } from './core/types.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by `rateLimit()` once the limiter has run for this request. */
      rateLimit?: ConsumeResult;
    }
  }
}

export type RateLimitKeyGenerator = (req: Request, res: Response) => string | Promise<string>;
export type RateLimitSkip = (req: Request, res: Response) => boolean | Promise<boolean>;
export type RateLimitCost = (req: Request, res: Response) => number | Promise<number>;

export type RateLimitHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
  result: ConsumeResult,
) => void | Promise<void>;

export type RateLimitErrorHandler = (
  error: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
) => void | Promise<void>;

export type RateLimitMessage =
  | string
  | Record<string, unknown>
  | ((req: Request, res: Response, result: ConsumeResult) => unknown | Promise<unknown>);

export interface RateLimitOptions extends Partial<SlidingWindowLimiterOptions> {
  /**
   * Reuse a limiter instead of building one. Handy when several routes share
   * the same policy, or when you also call `consume` outside of Express.
   */
  readonly limiter?: SlidingWindowLimiter;
  /** Defaults to the masked client IP. */
  readonly keyGenerator?: RateLimitKeyGenerator;
  /** Return true to let the request through untouched. */
  readonly skip?: RateLimitSkip;
  /** Units this request consumes. Defaults to 1. */
  readonly cost?: number | RateLimitCost;
  /** Defaults to `draft-8`. Pass `false` to write no headers at all. */
  readonly headers?: HeadersOption;
  /** Status for a rejected request. Defaults to 429. */
  readonly statusCode?: number;
  /** Body for a rejected request. Strings are sent as text, objects as JSON. */
  readonly message?: RateLimitMessage;
  /** Takes over the rejection response entirely. */
  readonly handler?: RateLimitHandler;
  /**
   * What to do when Redis is unreachable. Defaults to `allow`, so an outage in
   * the limiter does not take the API down with it.
   */
  readonly onError?: 'allow' | 'deny' | RateLimitErrorHandler;
  /** Status used by `onError: 'deny'`. Defaults to 503. */
  readonly errorStatusCode?: number;
  /** Observability hook, called for every Redis failure before `onError`. */
  readonly onStoreError?: (error: unknown) => void;
}

const DEFAULT_MESSAGE = 'Too many requests, please try again later.';
const DEFAULT_ERROR_MESSAGE = 'Rate limiter unavailable, please try again later.';

function resolveLimiter(options: RateLimitOptions): SlidingWindowLimiter {
  if (options.limiter !== undefined) {
    if (!(options.limiter instanceof SlidingWindowLimiter)) {
      throw new ConfigurationError('options.limiter must be a SlidingWindowLimiter instance.');
    }
    return options.limiter;
  }
  if (options.redis === undefined) {
    throw new ConfigurationError('Pass options.redis, or an existing options.limiter.');
  }
  return new SlidingWindowLimiter(options as SlidingWindowLimiterOptions);
}

function sendBody(res: Response, status: number, body: unknown): void {
  res.status(status);
  if (typeof body === 'string') {
    res.type('text/plain').send(body);
    return;
  }
  res.json(body);
}

/**
 * Express middleware enforcing one or more sliding windows per request.
 *
 * ```ts
 * app.use(rateLimit({ redis, limit: 100, windowMs: 60_000 }));
 * ```
 */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  if (typeof options !== 'object' || options === null) {
    throw new ConfigurationError('rateLimit() requires an options object.');
  }

  const limiter = resolveLimiter(options);
  const headersOption: HeadersOption = options.headers ?? 'draft-8';
  // Surfaces a bad header format at wiring time rather than on first request.
  normalizeHeadersOption(headersOption);

  const statusCode = options.statusCode ?? 429;
  const errorStatusCode = options.errorStatusCode ?? 503;
  const message = options.message ?? DEFAULT_MESSAGE;
  const onError = options.onError ?? 'allow';
  const costOption = options.cost ?? 1;
  const keyGenerator: RateLimitKeyGenerator =
    options.keyGenerator ?? ((req) => ipKeyGenerator(req.ip ?? req.socket?.remoteAddress));

  if (onError !== 'allow' && onError !== 'deny' && typeof onError !== 'function') {
    throw new ConfigurationError(
      `options.onError must be 'allow', 'deny', or a function, received ${JSON.stringify(onError)}.`,
    );
  }

  const applyHeaders = (res: Response, result: ConsumeResult): void => {
    if (res.headersSent) return;
    for (const [name, value] of Object.entries(buildRateLimitHeaders(result, headersOption))) {
      res.setHeader(name, value);
    }
  };

  const reject: RateLimitHandler = async (req, res, next, result) => {
    if (options.handler !== undefined) {
      await options.handler(req, res, next, result);
      return;
    }
    const body = typeof message === 'function' ? await message(req, res, result) : message;
    sendBody(res, statusCode, body);
  };

  const onStoreFailure = async (
    error: unknown,
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    if (options.onStoreError !== undefined) {
      try {
        options.onStoreError(error);
      } catch {
        // A broken observability hook must not decide the fate of the request.
      }
    }

    if (typeof onError === 'function') {
      await onError(error, req, res, next);
      return;
    }
    if (onError === 'deny') {
      sendBody(res, errorStatusCode, DEFAULT_ERROR_MESSAGE);
      return;
    }
    next();
  };

  const run = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (options.skip !== undefined && (await options.skip(req, res))) {
      next();
      return;
    }

    const key = await keyGenerator(req, res);
    const cost = typeof costOption === 'function' ? await costOption(req, res) : costOption;

    // Only a Redis failure follows the onError policy. Anything else is a bug in
    // the wiring and belongs on the Express error path. next() stays out of the
    // try block so a downstream throw is never mistaken for a limiter failure.
    let result: ConsumeResult;
    try {
      result = await limiter.consume(key, cost);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      await onStoreFailure(error, req, res, next);
      return;
    }

    req.rateLimit = result;
    applyHeaders(res, result);

    if (result.allowed) {
      next();
      return;
    }
    await reject(req, res, next, result);
  };

  // `.catch(next)` rather than an async middleware, so this works unchanged on
  // Express 4, which does not await rejected handlers.
  return function slidingRateLimit(req, res, next) {
    void run(req, res, next).catch(next);
  };
}
