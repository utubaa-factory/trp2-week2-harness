import { test, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { Supervisor } from '../src/deploy/supervisor.ts';

const sup = new Supervisor();
const fixture = join(import.meta.dirname, 'fixtures');
afterEach(async () => {
  await sup.stopAll();
});

test('starts a version on a free port and waits until /health answers', async () => {
  const { port } = await sup.start({ productId: 'p1', version: '1.0.0', dir: fixture, entry: 'tiny-app.mjs', env: { APP_VERSION: '1.0.0' } });
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  expect(await res.json()).toEqual({ version: '1.0.0' });
});

test('two versions of one product run side by side on different ports', async () => {
  const a = await sup.start({ productId: 'p1', version: '1.0.0', dir: fixture, entry: 'tiny-app.mjs', env: { APP_VERSION: '1.0.0' } });
  const b = await sup.start({ productId: 'p1', version: '1.1.0', dir: fixture, entry: 'tiny-app.mjs', env: { APP_VERSION: '1.1.0' } });
  expect(a.port).not.toBe(b.port);
  expect(sup.running()).toEqual(expect.arrayContaining(['p1@1.0.0', 'p1@1.1.0']));
});

test('a version that dies on start is reported, not left half-running', async () => {
  await expect(
    sup.start({ productId: 'p1', version: 'bad', dir: fixture, entry: 'tiny-app.mjs', env: { CRASH_ON_START: '1' }, healthTimeoutMs: 3000 }),
  ).rejects.toThrow(/exited|health/);
  expect(sup.running()).not.toContain('p1@bad');
});

test('stop ends the process and frees the port', async () => {
  const { port } = await sup.start({ productId: 'p1', version: '1.0.0', dir: fixture, entry: 'tiny-app.mjs', env: {} });
  await sup.stop('p1', '1.0.0');
  expect(sup.running()).toEqual([]);
  await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
});
