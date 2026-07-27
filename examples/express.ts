/**
 * Run with:
 *
 *   redis-server --port 6399 --save '' --daemonize yes
 *   npx tsx examples/express.ts
 *
 * Then watch the window slide:
 *
 *   for i in $(seq 1 7); do curl -s -o /dev/null -w '%{http_code} ' localhost:3000/; done
 *   curl -sD- -o /dev/null localhost:3000/ | grep -i '^ratelimit'
 */
import express from 'express';
import IORedis from 'ioredis';

import { rateLimit } from '../src/index.js';

const redis = new IORedis({ port: Number(process.env.REDIS_PORT ?? 6399) });
const app = express();

// Behind a load balancer this is what makes req.ip the real client address.
// Leave it off when the app is exposed directly, or clients can spoof it.
// app.set('trust proxy', 1);

app.use(
  rateLimit({
    redis,
    limit: 5,
    windowMs: 2_000,
    onStoreError: (error) => console.error('[rate-limit] redis failed:', error),
  }),
);

app.get('/', (req, res) => {
  res.json({ ok: true, remaining: req.rateLimit?.remaining });
});

// Two limits at once, evaluated in a single round trip: a burst ceiling for
// scrapers and an hourly budget for the expensive endpoint.
app.post(
  '/reports',
  rateLimit({
    redis,
    prefix: 'reports',
    limits: [
      { name: 'burst', limit: 2, windowMs: 10_000 },
      { name: 'hourly', limit: 20, windowMs: 3_600_000 },
    ],
    keyGenerator: (req) => String(req.headers['x-api-key'] ?? req.ip ?? 'anonymous'),
    message: { error: 'Report generation is rate limited.' },
  }),
  (_req, res) => {
    res.status(202).json({ queued: true });
  },
);

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`listening on http://localhost:${port} (5 requests per 2s)`);
});
