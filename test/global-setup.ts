import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, Socket } from 'node:net';

let server: ChildProcess | undefined;

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (typeof address === 'string' || address === null) {
        probe.close(() => reject(new Error('Could not determine a free port.')));
        return;
      }
      probe.close(() => resolve(address.port));
    });
  });
}

async function ping(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    const finish = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500);
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
    socket.connect(port, '127.0.0.1', () => socket.write('PING\r\n'));
    socket.once('data', (chunk) => finish(chunk.toString().startsWith('+PONG')));
  });
}

async function waitForRedis(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await ping(port)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`redis-server on port ${port} never became ready.`);
}

export async function setup(): Promise<void> {
  // A service container or an already running server wins, so CI can supply one.
  if (process.env.SLIDING_TEST_REDIS_PORT !== undefined) {
    await waitForRedis(Number(process.env.SLIDING_TEST_REDIS_PORT));
    return;
  }

  const port = await findFreePort();
  const child = spawn(
    'redis-server',
    ['--port', String(port), '--save', '', '--appendonly', 'no', '--bind', '127.0.0.1'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.once('error', (error) => {
    throw new Error(`Could not start redis-server: ${error.message}`);
  });
  server = child;

  await waitForRedis(port);
  process.env.SLIDING_TEST_REDIS_PORT = String(port);
}

export async function teardown(): Promise<void> {
  if (server === undefined) return;
  server.kill('SIGTERM');
  server = undefined;
}
