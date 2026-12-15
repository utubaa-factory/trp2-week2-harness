import { test, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { OrderStore } from '../src/orders/store.ts';
import type { SubmitOrderIn } from '../src/frontdoor/tools.ts';

const store = () => new OrderStore(openDb(join(mkdtempSync(join(tmpdir(), 'orders-')), 'h.sqlite')));
const order: SubmitOrderIn = {
  order_id: 'ord-1',
  run_id: 'run-1',
  kind: 'new_product',
  client_name: 'Halden Trail',
  request_text: 'refund desk',
  world: { mcp_url: 'https://w/mcp', factory_token: 'f', app_token: 'a' },
  virtual_now: '2026-12-14T06:00:00Z',
};

test('the same order_id twice is one order with the same answer', () => {
  const s = store();
  const a = s.submit(order);
  const b = s.submit({ ...order, request_text: 'something else' });
  expect(a.created).toBe(true);
  expect(b.created).toBe(false);
  expect(b.out).toEqual(a.out);
  expect(s.get('ord-1')?.request_text).toBe('refund desk');
});

test('a new product gets a stable id derived from the client and order', () => {
  const s = store();
  const { out } = s.submit(order);
  expect(out).toMatchObject({ accepted: true });
  expect(out.product_id).toMatch(/^halden-trail-[0-9a-f]{6}$/);
  expect(s.product(out.product_id)?.client_name).toBe('Halden Trail');
});

test('a change order without a known product is not accepted', () => {
  const s = store();
  expect(s.submit({ ...order, order_id: 'ord-2', kind: 'change' }).out).toMatchObject({ accepted: false });
  expect(s.submit({ ...order, order_id: 'ord-3', kind: 'change', product_id: 'nope' }).out).toMatchObject({ accepted: false });
});

test('a change order for a known product is accepted under that product', () => {
  const s = store();
  const pid = s.submit(order).out.product_id;
  expect(s.submit({ ...order, order_id: 'ord-4', kind: 'change', product_id: pid }).out).toEqual({
    accepted: true,
    product_id: pid,
    message: expect.any(String),
  });
});

test('status of an unknown order is failed with a note', () => {
  expect(store().status('missing')).toMatchObject({ state: 'failed', note: expect.stringContaining('unknown') });
});

test('state, stage, note and release are stored and reported', () => {
  const s = store();
  const pid = s.submit(order).out.product_id;
  const release = { product_id: pid, version: '1.0.0', repo_url: 'r', commit_sha: 'abc' };
  s.setState('ord-1', 'live', { stage: 'deploy', note: 'ok', release });
  expect(s.status('ord-1')).toEqual({ state: 'live', stage: 'deploy', note: 'ok', release });
});

test('the world block (with tokens) is kept for the runner but never in status', () => {
  const s = store();
  s.submit(order);
  expect(s.get('ord-1')?.world?.factory_token).toBe('f');
  expect(JSON.stringify(s.status('ord-1'))).not.toContain('"f"');
});

test('the same order_id in a new run is a new order and a new product; the old one is kept aside', () => {
  const s = store();
  const first = s.submit(order);
  s.setState('ord-1', 'live', { release: { product_id: first.out.product_id, version: '1.0.0', repo_url: 'https://r' } });
  const again = s.submit({ ...order, run_id: 'run-2', request_text: 'second run' });
  expect(again.created).toBe(true);
  expect(again.out.product_id).not.toBe(first.out.product_id);
  expect(s.get('ord-1')).toMatchObject({ run_id: 'run-2', state: 'queued', request_text: 'second run' });
  expect(s.get('ord-1')?.release).toBeUndefined();
  expect(s.get('ord-1@run-1')).toMatchObject({ run_id: 'run-1', state: 'live', product_id: first.out.product_id });
  expect(s.submit({ ...order, run_id: 'run-2' }).created).toBe(false);
});
