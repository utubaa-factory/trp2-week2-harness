import { test, expect, beforeAll, afterAll } from 'vitest';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/frontdoor/server.ts';
import type { DeliverIn, DeliverOut, FactoryTools } from '../src/frontdoor/tools.ts';

const KEY = Buffer.from('run-webhook-key-run-webhook-key!');
const RUN_SECRET = `whsec_${KEY.toString('base64')}`;
const OTHER_SECRET = `whsec_${Buffer.from('some-other-key-some-other-key-!!').toString('base64')}`; // checked first, must not block the right one
const delivered: DeliverIn[] = [];
let server: Server;
let url: string;

beforeAll(async () => {
  const app = createApp({
    secret: 'front-door-secret',
    tools: {} as FactoryTools,
    hooks: {
      secretsFor: (pid) => (pid === 'halden-1' ? [OTHER_SECRET, RUN_SECRET] : []),
      deliver: async (i): Promise<DeliverOut> => {
        delivered.push(i);
        return { request_id: i.request_id, status: 'handled', served_by_version: '1.0.0', summary: 'ok' };
      },
    },
    appHealth: async (pid) => (pid === 'halden-1' ? { status: 200, body: { ok: true, version: '1.0.0' } } : { status: 503, body: { ok: false } }),
  });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

function signed(body: string, id = 'msg_1', key = KEY) {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  return { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` };
}

test('a signed approval.decided webhook reaches the live app as a delivery, keyed by webhook id', async () => {
  const body = JSON.stringify({ type: 'approval.decided', data: { approval_id: 'AP-1', status: 'approved' } });
  const res = await fetch(`${url}/hooks/halden-1`, { method: 'POST', headers: signed(body, 'msg_7'), body });
  expect(res.status).toBe(200);
  expect(delivered.at(-1)).toEqual({ product_id: 'halden-1', request_id: 'hook:msg_7', kind: 'approval.decided', payload: { approval_id: 'AP-1', status: 'approved' } });
});

test('a webhook with a bad signature or for an unknown product is refused and not delivered', async () => {
  const n = delivered.length;
  const body = JSON.stringify({ type: 'approval.decided', data: { approval_id: 'AP-2', status: 'approved' } });
  const bad = await fetch(`${url}/hooks/halden-1`, { method: 'POST', headers: signed(body, 'msg_8', Buffer.from('wrong-key-wrong-key-wrong-key-!!')), body });
  expect(bad.status).toBe(401);
  const unknown = await fetch(`${url}/hooks/other`, { method: 'POST', headers: signed(body, 'msg_9'), body });
  expect(unknown.status).toBe(404);
  expect(delivered.length).toBe(n);
});

test('the public health endpoint answers for the live app', async () => {
  const ok = await fetch(`${url}/apps/halden-1/health`);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ ok: true, version: '1.0.0' });
  expect((await fetch(`${url}/apps/none/health`)).status).toBe(503);
});

test('a retry re-sends the same webhook-id with a new timestamp and signature: accepted, same request id', async () => {
  const body = JSON.stringify({ type: 'ticket.created', data: { ticket_id: 'TK-9' } });
  const first = signed(body, 'msg_9');
  const ts2 = String(Number(first['webhook-timestamp']) - 7);
  const sig2 = createHmac('sha256', KEY).update(`msg_9.${ts2}.${body}`).digest('base64');
  const a = await fetch(`${url}/hooks/halden-1`, { method: 'POST', headers: first, body });
  const b = await fetch(`${url}/hooks/halden-1`, { method: 'POST', headers: { ...first, 'webhook-timestamp': ts2, 'webhook-signature': `v1,${sig2}` }, body });
  expect([a.status, b.status]).toEqual([200, 200]);
  expect(await b.json()).toEqual(await a.json());
  // Both reach the channel under one request id, which stores the first result and replays it.
  expect(delivered.slice(-2).map((d) => d.request_id)).toEqual(['hook:msg_9', 'hook:msg_9']);
});
