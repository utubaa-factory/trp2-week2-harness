import { test, expect, beforeAll, afterAll } from 'vitest';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/frontdoor/server.ts';
import type { CaptureRecord, FactoryTools } from '../src/frontdoor/tools.ts';

const SECRET = 'test-secret';
const captured: CaptureRecord[] = [];
const tools: FactoryTools = {
  describe: async () => ({ contract_version: '1', name: 'trp2-harness', version: '0.1.0', repo_url: 'x', harnesses: ['h'], models: ['m'] }),
  submitOrder: async (i) => ({ accepted: true, product_id: i.product_id ?? 'p1', message: 'queued' }),
  orderStatus: async () => ({ state: 'queued', stage: 'none', note: '' }),
  deliver: async (i) => ({ request_id: i.request_id, status: 'deferred', served_by_version: 'none', summary: 'stub' }),
};
let server: Server;
let url: string;

/** fetch that signs every request the way Sim Hours does. */
export function signingFetch(secret: string): typeof fetch {
  return async (input, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const t = Math.floor(Date.now() / 1000);
    const mac = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${secret}`);
    headers.set('x-simhours-signature', `t=${t},v1=${mac}`);
    return fetch(input, { ...init, headers });
  };
}

async function connect(): Promise<Client> {
  const client = new Client({ name: 'simhours-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: signingFetch(SECRET) }));
  return client;
}

beforeAll(async () => {
  const app = createApp({ secret: SECRET, tools, capture: (r) => captured.push(r) });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterAll(() => server.close());

test('unsigned POST /mcp is rejected with 401', async () => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(res.status).toBe(401);
});

test('signed tools/list exposes the four contract tools', async () => {
  const client = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  expect(names).toEqual(['deliver', 'describe', 'order_status', 'submit_order']);
  await client.close();
});

test('describe answers contract_version "1" as structured content', async () => {
  const client = await connect();
  const res = await client.callTool({ name: 'describe', arguments: {} });
  expect(res.structuredContent).toMatchObject({ contract_version: '1' });
  await client.close();
});

test('deliver with extra fields is accepted, answered and captured', async () => {
  const client = await connect();
  const res = await client.callTool({
    name: 'deliver',
    arguments: { product_id: 'p1', request_id: 'r1', kind: 'ticket.created', virtual_now: '2026-12-14T09:00:00Z', payload: { a: 1 }, extra_field: 'kept' },
  });
  expect(res.structuredContent).toMatchObject({ request_id: 'r1', status: 'deferred' });
  const rec = captured.find((c) => c.tool === 'deliver');
  expect(rec?.args).toMatchObject({ request_id: 'r1', extra_field: 'kept' });
  expect(JSON.stringify(rec)).not.toContain(SECRET);
  await client.close();
});

test('healthz is open', async () => {
  const res = await fetch(url.replace('/mcp', '/healthz'));
  expect(await res.json()).toEqual({ ok: true });
});

test('a retried MCP call with the same webhook-id but a new timestamp and signature is accepted', async () => {
  const SECRET_KEY = Buffer.from(SECRET, 'utf8');
  let skew = 0;
  const stdFetch: typeof fetch = async (input, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const ts = String(Math.floor(Date.now() / 1000) - skew);
    const sig = createHmac('sha256', SECRET_KEY).update(`wh_same.${ts}.${body}`).digest('base64');
    const headers = new Headers(init?.headers);
    headers.set('webhook-id', 'wh_same');
    headers.set('webhook-timestamp', ts);
    headers.set('webhook-signature', `v1,${sig}`);
    return fetch(input, { ...init, headers });
  };
  const call = async () => {
    const client = new Client({ name: 'simhours-retry', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: stdFetch }));
    const res = await client.callTool({ name: 'deliver', arguments: { product_id: 'p1', request_id: 'r-retry', kind: 'ticket.created', payload: {} } });
    await client.close();
    return res.structuredContent;
  };
  const a = await call();
  skew = 9;
  const b = await call();
  expect(b).toEqual(a);
  expect(a).toMatchObject({ request_id: 'r-retry' });
});
