import { test, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/frontdoor/server.ts';
import type { FactoryTools } from '../src/frontdoor/tools.ts';

const SECRET = 'super-secret-value-123';
const tools = {} as FactoryTools;
let server: Server;
let url: string;

beforeAll(async () => {
  const app = createApp({
    secret: SECRET,
    tools,
    status: () => ({ ok: true, name: 'trp2-harness', version: '0.2.0', commit: 'abc1234', contract_version: '1', live_products: 1 }),
  });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

test('the landing page is served at / as HTML with a strict content security policy', async () => {
  const res = await fetch(`${url}/`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toMatch(/text\/html/);
  expect(res.headers.get('content-security-policy')).toMatch(/default-src 'self'/);
  const html = await res.text();
  expect(html).toMatch(/Verified Delivery Harness/);
  expect(html).toMatch(/href="\/docs"/);
});

test('the docs page is served at /docs and covers the four contract tools', async () => {
  const res = await fetch(`${url}/docs`);
  expect(res.status).toBe(200);
  const html = await res.text();
  for (const t of ['describe', 'submit_order', 'order_status', 'deliver', 'X-SimHours-Signature']) expect(html).toContain(t);
});

test('/status answers public facts only', async () => {
  const s = await (await fetch(`${url}/status`)).json();
  expect(s).toMatchObject({ ok: true, commit: 'abc1234', contract_version: '1' });
});

test('no page or asset contains the secret, and /mcp still refuses GET', async () => {
  for (const p of ['/', '/docs', '/status', '/site.css', '/site.js']) {
    const res = await fetch(`${url}${p}`);
    expect(res.status, p).toBe(200);
    expect(await res.text()).not.toContain(SECRET);
  }
  expect((await fetch(`${url}/mcp`)).status).toBe(405);
  expect((await fetch(`${url}/healthz`)).status).toBe(200);
});
