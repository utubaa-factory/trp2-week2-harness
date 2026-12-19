import { test, expect, beforeAll, afterAll } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpWorldClient, WorldError, withRetry } from '../src/index.ts';

let server: Server;
let url: string;
let flaky = 0;
let inits = 0;
/** While inits equals this, every request but initialize goes unanswered: a session the world stopped serving. */
let stallSession = -1;
const seenAuth: string[] = [];

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post('/mcp', async (req, res) => {
    seenAuth.push(req.header('authorization') ?? '');
    if (req.body?.method === 'initialize') inits++;
    else if (inits === stallSession) {
      setTimeout(() => res.destroy(), 5000);
      return;
    }
    const mcp = new McpServer({ name: 'fake-world', version: '1' });
    mcp.registerTool('helpdesk_get_ticket', { inputSchema: { ticket_id: z.string() } }, async ({ ticket_id }) => ({
      content: [{ type: 'text', text: JSON.stringify({ ticket_id, subject: 'hi' }) }],
    }));
    mcp.registerTool('structured', { inputSchema: {} }, async () => ({
      content: [{ type: 'text', text: 'ignored' }],
      structuredContent: { ok: 1 },
    }));
    mcp.registerTool('flaky', { inputSchema: {} }, async () => {
      flaky++;
      return flaky <= 2
        ? { isError: true, content: [{ type: 'text', text: '503 Service Unavailable: help desk is down' }] }
        : { content: [{ type: 'text', text: '{"done":true}' }] };
    });
    mcp.registerTool('hangs', { inputSchema: {} }, async () => {
      await new Promise((r) => setTimeout(r, 3000));
      return { content: [{ type: 'text', text: '{"late":true}' }] };
    });
    mcp.registerTool('slowish', { inputSchema: {} }, async () => {
      await new Promise((r) => setTimeout(r, 350));
      return { content: [{ type: 'text', text: '{"slow":true}' }] };
    });
    mcp.registerTool('refuses', { inputSchema: {} }, async () => ({
      isError: true,
      content: [{ type: 'text', text: 'refund exceeds remaining paid amount' }],
    }));
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => void t.close());
    await mcp.connect(t);
    await t.handleRequest(req, res, req.body);
  });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterAll(() => server.close());

test('calls a world tool with the bearer token and parses JSON text', async () => {
  const c = new McpWorldClient(url, 'app-token-1');
  expect(await c.call('helpdesk_get_ticket', { ticket_id: 'T1' })).toEqual({ ticket_id: 'T1', subject: 'hi' });
  expect(seenAuth.at(-1)).toBe('Bearer app-token-1');
  await c.close();
});

test('prefers structuredContent when present', async () => {
  const c = new McpWorldClient(url, 't');
  expect(await c.call('structured', {})).toEqual({ ok: 1 });
  await c.close();
});

test('a tool error mentioning 503 is retriable; other tool errors are not', async () => {
  const c = new McpWorldClient(url, 't');
  const e1 = (await c.call('flaky', {}).catch((e) => e)) as WorldError;
  expect(e1).toBeInstanceOf(WorldError);
  expect(e1.retriable).toBe(true);
  const e2 = (await c.call('refuses', {}).catch((e) => e)) as WorldError;
  expect(e2.retriable).toBe(false);
  await c.close();
});

test('withRetry gets through two 503s with one effect', async () => {
  flaky = 0;
  const c = new McpWorldClient(url, 't');
  const r = await withRetry(() => c.call('flaky', {}), { deadlineAt: Date.now() + 10_000, baseMs: 10 });
  expect(r).toEqual({ done: true });
  expect(flaky).toBe(3);
  await c.close();
});

test('withRetry gives up before the deadline when the error keeps coming', async () => {
  let n = 0;
  const started = Date.now();
  const err = await withRetry(
    async () => {
      n++;
      throw new WorldError('503', { retriable: true, status: 503 });
    },
    { deadlineAt: Date.now() + 2600, baseMs: 50, maxMs: 200 },
  ).catch((e) => e);
  expect(err).toBeInstanceOf(WorldError);
  expect(n).toBeGreaterThan(1);
  expect(Date.now() - started).toBeLessThan(2600);
});

test('withRetry does not retry a non-retriable error', async () => {
  let n = 0;
  await withRetry(
    async () => {
      n++;
      throw new WorldError('refused', { retriable: false });
    },
    { deadlineAt: Date.now() + 5000, baseMs: 10 },
  ).catch(() => undefined);
  expect(n).toBe(1);
});

test('a hung call fails fast as a retriable error when timeoutMs is set', async () => {
  const c = new McpWorldClient(url, 't', { timeoutMs: 300 });
  const started = Date.now();
  const e = (await c.call('hangs', {}).catch((x) => x)) as WorldError;
  expect(Date.now() - started).toBeLessThan(2000);
  expect(e).toBeInstanceOf(WorldError);
  expect(e.retriable).toBe(true);
  expect(await c.call('helpdesk_get_ticket', { ticket_id: 'T2' })).toEqual({ ticket_id: 'T2', subject: 'hi' });
  await c.close();
});

test('one call that times out does not break the calls running beside it (Larkspur run 01a28da7)', async () => {
  const c = new McpWorldClient(url, 't', { timeoutMs: 400 });
  const results = await Promise.all([
    c.call('hangs', {}).then(() => 'ok', (e) => `err ${(e as Error).message}`),
    ...Array.from({ length: 6 }, (_, i) =>
      new Promise((r) => setTimeout(r, 50 + i * 120)).then(() => c.call('helpdesk_get_ticket', { ticket_id: `T${i}` })).then(() => 'ok', (e) => `err ${(e as Error).message}`),
    ),
  ]);
  expect(results[0]).toMatch(/^err /);
  expect(results.slice(1)).toEqual(Array(6).fill('ok'));
  expect(await c.call('helpdesk_get_ticket', { ticket_id: 'after' })).toMatchObject({ ticket_id: 'after' });
  await c.close();
});

test('calls that keep timing out on a dead session reconnect instead of hanging for the rest of the run (Larkspur attempt 2)', async () => {
  const c = new McpWorldClient(url, 't', { timeoutMs: 300 });
  expect(await c.call('helpdesk_get_ticket', { ticket_id: 'before' })).toMatchObject({ ticket_id: 'before' });
  stallSession = inits;
  const outcomes: string[] = [];
  for (let i = 0; i < 4 && outcomes.at(-1) !== 'ok'; i++)
    outcomes.push(await c.call('helpdesk_get_ticket', { ticket_id: `T${i}` }).then(() => 'ok', () => 'timeout'));
  stallSession = -1;
  expect(outcomes).toEqual(['timeout', 'timeout', 'ok']);
  await c.close();
});

test('dropping a dead session does not cut off the calls still running on it (Larkspur attempt 3)', async () => {
  const c = new McpWorldClient(url, 't', { timeoutMs: 400 });
  await c.call('helpdesk_get_ticket', { ticket_id: 'warm' });
  const results = await Promise.all([
    c.call('hangs', {}).then(() => 'ok', () => 'timeout'),
    c.call('hangs', {}).then(() => 'ok', () => 'timeout'),
    new Promise((r) => setTimeout(r, 150)).then(() => c.call('slowish', {})).then(() => 'ok', (e) => `err ${(e as Error).message}`),
  ]);
  expect(results).toEqual(['timeout', 'timeout', 'ok']);
  expect(await c.call('helpdesk_get_ticket', { ticket_id: 'after' })).toMatchObject({ ticket_id: 'after' });
  await c.close();
});
