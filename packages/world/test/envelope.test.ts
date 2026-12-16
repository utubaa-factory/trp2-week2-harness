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

test('a bare {error, status} answer is a failure; 5xx and 429 are retriable', () => {
  const e503 = () => unwrapWorldAnswer('helpdesk_get_ticket', { error: 'service_unavailable', status: 503 });
  expect(e503).toThrow(WorldError);
  try { e503(); } catch (e) { expect((e as WorldError).retriable).toBe(true); expect((e as WorldError).status).toBe(503); }
  try { unwrapWorldAnswer('x', { error: 'invalid_args', status: 400 }); } catch (e) { expect((e as WorldError).retriable).toBe(false); }
  expect(() => unwrapWorldAnswer('x', { error: 'rate_limited' })).toThrow(WorldError);
});

test('an answer that merely has an error field among real data is not a failure', () => {
  expect(unwrapWorldAnswer('x', { ticket_id: 'T', error: null })).toEqual({ ticket_id: 'T', error: null });
});
