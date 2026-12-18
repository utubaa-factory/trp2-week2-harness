import { test, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { Registry } from '../src/deploy/registry.ts';
import { TrafficChannel } from '../src/traffic/channel.ts';

type FakeApp = { port: number; hits: string[]; server: Server };
const apps: FakeApp[] = [];

/** A stand-in app version that records every request_id it serves. */
async function fakeApp(o: { delayMs?: number; status?: string } = {}): Promise<FakeApp> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { request_id } = JSON.parse(body) as { request_id: string };
      hits.push(request_id);
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ status: o.status ?? 'handled', summary: `ok ${request_id}` }));
      }, o.delayMs ?? 1);
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const app = { port: (server.address() as AddressInfo).port, hits, server };
  apps.push(app);
  return app;
}
afterEach(() => {
  for (const a of apps.splice(0)) a.server.close();
});

function setup(o: { deadlineMs?: number; guardCapMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'traffic-'));
  const db = openDb(join(dir, 'h.sqlite'));
  const retired: string[] = [];
  const registry = new Registry(db, { onRetire: async (pid, v) => void retired.push(`${pid}@${v}`), drainMs: 2000 });
  const channel = new TrafficChannel(db, registry, { recordsDir: dir, deadlineMs: o.deadlineMs ?? 120_000, guardCapMs: o.guardCapMs ?? 90_000 });
  return { dir, db, registry, channel, retired };
}
const req = (id: string) => ({ product_id: 'p1', request_id: id, kind: 'ticket.created', virtual_now: '2026-12-14T10:00:00Z', payload: { n: id }, run_id: 'run-1' });

test('a delivery is forwarded to the live version and attributed to it', async () => {
  const { registry, channel } = setup();
  const blue = await fakeApp();
  registry.setLive('p1', '1.0.0', blue.port);
  expect(await channel.deliver(req('r1'))).toEqual({ request_id: 'r1', status: 'handled', served_by_version: '1.0.0', summary: 'ok r1' });
});

test('same request_id twice returns the stored result and the app is hit once', async () => {
  const { registry, channel } = setup();
  const blue = await fakeApp();
  registry.setLive('p1', '1.0.0', blue.port);
  const a = await channel.deliver(req('r1'));
  const b = await channel.deliver({ ...req('r1'), payload: { changed: true } });
  expect(b).toEqual(a);
  expect(blue.hits).toEqual(['r1']);
});

test('concurrent duplicates join the first call', async () => {
  const { registry, channel } = setup();
  const blue = await fakeApp({ delayMs: 150 });
  registry.setLive('p1', '1.0.0', blue.port);
  const [a, b] = await Promise.all([channel.deliver(req('r1')), channel.deliver(req('r1'))]);
  expect(a).toEqual(b);
  expect(blue.hits).toEqual(['r1']);
});

test('switch under load: every delivery answered once, by exactly one version', async () => {
  const { registry, channel, retired } = setup();
  const blue = await fakeApp({ delayMs: 20 });
  const green = await fakeApp({ delayMs: 20 });
  registry.setLive('p1', '1.0.0', blue.port);
  const pending: Array<Promise<unknown>> = [];
  let switched: Promise<void> | undefined;
  for (let i = 0; i < 200; i++) {
    if (i === 100) switched = registry.switchLive('p1', '1.1.0', green.port);
    pending.push(channel.deliver(req(`r${i}`)));
    await new Promise((r) => setTimeout(r, 5));
  }
  const results = (await Promise.all(pending)) as Array<{ request_id: string; served_by_version: string; status: string }>;
  await switched;
  expect(results).toHaveLength(200);
  expect(results.every((r) => r.status === 'handled')).toBe(true);
  const both = blue.hits.filter((id) => green.hits.includes(id));
  expect(both).toEqual([]);
  expect(blue.hits.length + green.hits.length).toBe(200);
  for (const r of results) {
    expect(r.served_by_version).toBe(blue.hits.includes(r.request_id) ? '1.0.0' : '1.1.0');
  }
  expect(results.slice(0, 100).every((r) => r.served_by_version === '1.0.0')).toBe(true);
  expect(results.slice(100).every((r) => r.served_by_version === '1.1.0')).toBe(true);
  expect(retired).toEqual(['p1@1.0.0']);
  expect(registry.live('p1')).toEqual({ version: '1.1.0', port: green.port });
});

test('a slow app is answered deferred before the guard, and the deferred answer is stored', async () => {
  const { registry, channel } = setup({ deadlineMs: 1500, guardCapMs: 90_000 });
  const slow = await fakeApp({ delayMs: 3000 });
  registry.setLive('p1', '1.0.0', slow.port);
  const t0 = Date.now();
  const r = await channel.deliver(req('r1'));
  expect(Date.now() - t0).toBeLessThan(1400);
  expect(r).toMatchObject({ status: 'deferred', served_by_version: '1.0.0' });
  expect(await channel.deliver(req('r1'))).toEqual(r);
});

test('the guard never exceeds the Cloudflare-safe cap', () => {
  const { channel } = setup({ deadlineMs: 120_000, guardCapMs: 90_000 });
  expect(channel.guardMs()).toBe(90_000);
});

test('no live version: rejected and not stored, so a retry after deploy is served', async () => {
  const { registry, channel } = setup();
  expect(await channel.deliver(req('r1'))).toMatchObject({ status: 'rejected', served_by_version: 'none' });
  const blue = await fakeApp();
  registry.setLive('p1', '1.0.0', blue.port);
  expect(await channel.deliver(req('r1'))).toMatchObject({ status: 'handled', served_by_version: '1.0.0' });
});

test('an app that is down raises (not stored) so Sim Hours retries the same request_id', async () => {
  const { registry, channel } = setup();
  registry.setLive('p1', '1.0.0', 1); // nothing listens on port 1
  await expect(channel.deliver(req('r1'))).rejects.toThrow();
  const blue = await fakeApp();
  registry.setLive('p1', '1.0.0', blue.port);
  expect(await channel.deliver(req('r1'))).toMatchObject({ status: 'handled' });
});

test('every served delivery is appended to deliveries/<run_id>.jsonl', async () => {
  const { registry, channel, dir } = setup();
  const blue = await fakeApp();
  registry.setLive('p1', '1.0.0', blue.port);
  await channel.deliver(req('r1'));
  await channel.deliver(req('r1'));
  const lines = readFileSync(join(dir, 'deliveries', 'run-1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ request_id: 'r1', kind: 'ticket.created', version: '1.0.0', status: 'handled', virtual_now: '2026-12-14T10:00:00Z' });
  expect(lines[0].latency_ms).toBeGreaterThanOrEqual(0);
});

test('a failed delivery is recorded too (status error, with the reason), and its successful retry follows', async () => {
  const { registry, channel, dir } = setup();
  registry.setLive('p1', '1.0.0', 1); // nothing listens on port 1
  await expect(channel.deliver(req('r1'))).rejects.toThrow();
  const blue = await fakeApp();
  registry.setLive('p1', '1.0.0', blue.port);
  await channel.deliver(req('r1'));
  const lines = readFileSync(join(dir, 'deliveries', 'run-1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(lines.map((l) => l.status)).toEqual(['error', 'handled']);
  expect(lines[0]).toMatchObject({ request_id: 'r1', version: '1.0.0' });
  expect(String(lines[0].error)).toMatch(/fetch failed/);
});
