/**
 * Proves the published entry points actually load, in both module systems.
 * An exports map can pass publint and still hand a consumer a broken import.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const esm = await import('../dist/index.js');
assert.equal(typeof esm.rateLimit, 'function', 'ESM: named rateLimit export');
assert.equal(typeof esm.default, 'function', 'ESM: default export');
assert.equal(typeof esm.SlidingWindowLimiter, 'function', 'ESM: SlidingWindowLimiter');
assert.equal(typeof esm.ipKeyGenerator, 'function', 'ESM: ipKeyGenerator');
assert.equal(esm.SLIDING_WINDOW_SCRIPT_SHA.length, 40, 'ESM: script sha1');

const esmCore = await import('../dist/core/index.js');
assert.equal(typeof esmCore.SlidingWindowLimiter, 'function', 'ESM: ./core subpath');
assert.equal(esmCore.rateLimit, undefined, 'ESM: ./core stays framework free');

const cjs = require('../dist/index.cjs');
assert.equal(typeof cjs.rateLimit, 'function', 'CJS: named rateLimit export');
assert.equal(typeof cjs.default, 'function', 'CJS: default export');
assert.equal(typeof cjs.SlidingWindowLimiter, 'function', 'CJS: SlidingWindowLimiter');

const cjsCore = require('../dist/core/index.cjs');
assert.equal(typeof cjsCore.SlidingWindowLimiter, 'function', 'CJS: ./core subpath');

// The two builds must agree on the script, or a mixed deployment would keep
// invalidating the other one's EVALSHA cache entry.
assert.equal(esm.SLIDING_WINDOW_SCRIPT_SHA, cjs.SLIDING_WINDOW_SCRIPT_SHA, 'sha parity');

console.log('smoke: dist loads cleanly from ESM and CJS');
