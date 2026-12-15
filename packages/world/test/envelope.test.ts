import { test, expect } from 'vitest';
import { unwrapWorldAnswer, WorldError } from '../src/index.ts';

// Shapes captured from a real contract-check run (records: state/apps/*/world-calls.jsonl).
const ok = (response: unknown, status = 'ok') => ({ ok: true, data: { status, replayed: false, response, tool: 't' }, error: null, grade: null });

test('a real world answer is unwrapped to its response', () => {
  const order = { credited: 0, order_id: 'CKO-1', paid: 1000, refunded: 0, remaining: 1000 };
  expect(unwrapWorldAnswer('payments_get', ok(order))).toEqual(order);
});

test('data.status "error" is a failure even though ok is true', () => {
  expect(() => unwrapWorldAnswer('teamchat_post', ok({ error: 'channel_unknown' }, 'error'))).toThrow(WorldError);
  try {
    unwrapWorldAnswer('teamchat_post', ok({ error: 'channel_unknown' }, 'error'));
  } catch (e) {
    expect((e as WorldError).message).toMatch(/channel_unknown/);
    expect((e as WorldError).retriable).toBe(false);
  }
});

test('ok:false is a failure; a rate limit is retriable', () => {
  expect(() => unwrapWorldAnswer('x', { ok: false, error: { code: 'rate_limited', message: 'slow down' } })).toThrow(/rate_limited/);
  try {
    unwrapWorldAnswer('x', { ok: false, error: { code: 'rate_limited' } });
  } catch (e) {
    expect((e as WorldError).retriable).toBe(true);
  }
});

test('answers without the envelope pass through unchanged', () => {
  expect(unwrapWorldAnswer('x', { ticket_id: 'T1' })).toEqual({ ticket_id: 'T1' });
  expect(unwrapWorldAnswer('x', { ok: true, data: { approval_id: 'AP-1' } })).toEqual({ ok: true, data: { approval_id: 'AP-1' } });
  expect(unwrapWorldAnswer('x', 'plain')).toBe('plain');
});
