import { test, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifySignature } from '../src/frontdoor/signature.ts';

const SECRET = 'reg-secret-123';
const body = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
const now = 1_800_000_000;

function sign(secret: string, t: number, raw: Buffer): string {
  const mac = createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  return `t=${t},v1=${mac}`;
}

test('valid bearer and MAC are accepted', () => {
  expect(verifySignature(SECRET, `Bearer ${SECRET}`, sign(SECRET, now, body), body, now)).toEqual({ ok: true });
});

test('MAC made with another secret is rejected', () => {
  expect(verifySignature(SECRET, `Bearer ${SECRET}`, sign('other', now, body), body, now)).toEqual({ ok: false, reason: 'bad_mac' });
});

test('timestamp older than 300 s is stale', () => {
  expect(verifySignature(SECRET, `Bearer ${SECRET}`, sign(SECRET, now - 301, body), body, now)).toEqual({ ok: false, reason: 'stale' });
});

test('timestamp exactly 300 s old is still fresh', () => {
  expect(verifySignature(SECRET, `Bearer ${SECRET}`, sign(SECRET, now - 300, body), body, now)).toEqual({ ok: true });
});

test('wrong bearer is rejected', () => {
  expect(verifySignature(SECRET, 'Bearer nope', sign(SECRET, now, body), body, now)).toEqual({ ok: false, reason: 'bad_bearer' });
});

test('missing headers are rejected', () => {
  expect(verifySignature(SECRET, undefined, undefined, body, now)).toEqual({ ok: false, reason: 'missing' });
});

test('header without v1 is malformed', () => {
  expect(verifySignature(SECRET, `Bearer ${SECRET}`, `t=${now}`, body, now)).toEqual({ ok: false, reason: 'bad_format' });
});

test('a one-byte change in the body breaks the MAC', () => {
  const sig = sign(SECRET, now, body);
  const tampered = Buffer.from(body.toString().replace('list', 'lisT'));
  expect(verifySignature(SECRET, `Bearer ${SECRET}`, sig, tampered, now)).toEqual({ ok: false, reason: 'bad_mac' });
});
