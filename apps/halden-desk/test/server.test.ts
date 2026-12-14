import { test, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createDeskServer } from '../src/server.ts';
import { createDesk } from '../src/handlers.ts';
import { DeskState } from '../src/state.ts';
import { POLICY_V1 } from '../src/policy.ts';
import { FakeDeskWorld } from './fake-world.ts';

test('serves /health with its version and /deliver through the desk', async () => {
  const world = new FakeDeskWorld();
  const desk = createDesk({ world, policy: POLICY_V1, state: new DeskState(join(mkdtempSync(join(tmpdir(), 'srv-')), 'd.sqlite')), deadlineMs: 5000 });
  const server = createDeskServer(desk, '1.0.0').listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  expect(await (await fetch(`${base}/health`)).json()).toEqual({ ok: true, version: '1.0.0', policy: '1' });
  const r = await fetch(`${base}/deliver`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ request_id: 'q1', kind: 'schedule.nightly', virtual_now: '2026-12-14T10:00:00Z', payload: {} }),
  });
  expect(await r.json()).toMatchObject({ status: 'rejected' });
  const bad = await fetch(`${base}/deliver`, { method: 'POST', body: 'not json' });
  expect(bad.status).toBe(400);
  server.close();
});
