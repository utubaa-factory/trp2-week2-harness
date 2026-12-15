import { test, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifyRequest } from '../src/frontdoor/signature.ts';

// Standard Webhooks (https://www.standardwebhooks.com): secret "whsec_<base64 key>",
// headers webhook-id / webhook-timestamp / webhook-signature "v1,<base64 HMAC-SHA256(key, id.ts.body)>".
const KEY = Buffer.from('0123456789abcdef0123456789abcdef');
const SECRET = `whsec_${KEY.toString('base64')}`;
const body = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
const now = 1_800_000_000;

function std(id: string, ts: number, raw: Buffer, key = KEY) {
  const sig = createHmac('sha256', key).update(`${id}.${ts}.`).update(raw).digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` };
}

test('a valid Standard Webhooks signature is accepted without a bearer', () => {
  expect(verifyRequest(SECRET, std('msg_1', now, body), body, now)).toEqual({ ok: true, scheme: 'standard-webhooks' });
});

test('any one matching signature in a space-separated list is enough', () => {
  const h = std('msg_1', now, body);
  h['webhook-signature'] = `v1,AAAA ${h['webhook-signature']}`;
  expect(verifyRequest(SECRET, h, body, now)).toMatchObject({ ok: true });
});

test('a Standard Webhooks signature made with another key is rejected', () => {
  expect(verifyRequest(SECRET, std('msg_1', now, body, Buffer.from('another-key-another-key-another!!')), body, now)).toEqual({ ok: false, reason: 'bad_mac' });
});

test('a stale Standard Webhooks timestamp is rejected', () => {
  expect(verifyRequest(SECRET, std('msg_1', now - 301, body), body, now)).toEqual({ ok: false, reason: 'stale' });
});

test('a bearer, when sent with Standard Webhooks headers, must match the secret', () => {
  expect(verifyRequest(SECRET, { ...std('msg_1', now, body), authorization: 'Bearer nope' }, body, now)).toEqual({ ok: false, reason: 'bad_bearer' });
  expect(verifyRequest(SECRET, { ...std('msg_1', now, body), authorization: `Bearer ${SECRET}` }, body, now)).toMatchObject({ ok: true });
});

test('the brief scheme still works through verifyRequest', () => {
  const t = now;
  const mac = createHmac('sha256', SECRET).update(`${t}.`).update(body).digest('hex');
  expect(verifyRequest(SECRET, { authorization: `Bearer ${SECRET}`, 'x-simhours-signature': `t=${t},v1=${mac}` }, body, now)).toEqual({ ok: true, scheme: 'simhours' });
});

test('no signature headers at all is missing', () => {
  expect(verifyRequest(SECRET, {}, body, now)).toEqual({ ok: false, reason: 'missing' });
});
