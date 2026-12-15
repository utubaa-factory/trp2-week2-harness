import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureResult =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'bad_bearer' | 'bad_format' | 'stale' | 'bad_mac' };

export const MAX_SKEW_SEC = 300;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Factory contract v1: `Authorization: Bearer <secret>` and
 * `X-SimHours-Signature: t=<unix s>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 */
export function verifySignature(
  secret: string,
  authHeader: string | undefined,
  sigHeader: string | undefined,
  rawBody: Buffer,
  nowSec: number,
): SignatureResult {
  if (!authHeader || !sigHeader) return { ok: false, reason: 'missing' };
  if (!safeEqual(authHeader, `Bearer ${secret}`)) return { ok: false, reason: 'bad_bearer' };

  const parts = new Map(
    sigHeader.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as const;
    }),
  );
  const tRaw = parts.get('t');
  const mac = parts.get('v1');
  if (!tRaw || !mac || !/^\d+$/.test(tRaw) || !/^[0-9a-f]{64}$/i.test(mac)) {
    return { ok: false, reason: 'bad_format' };
  }
  const t = Number(tRaw);
  if (Math.abs(nowSec - t) > MAX_SKEW_SEC) return { ok: false, reason: 'stale' };

  const expected = createHmac('sha256', secret).update(`${tRaw}.`).update(rawBody).digest('hex');
  return safeEqual(expected, mac.toLowerCase()) ? { ok: true } : { ok: false, reason: 'bad_mac' };
}

export type RequestHeaders = Record<string, string | string[] | undefined>;
export type VerifyResult = { ok: true; scheme: 'simhours' | 'standard-webhooks' } | { ok: false; reason: Exclude<SignatureResult, { ok: true }>['reason'] };

const one = (h: RequestHeaders, k: string): string | undefined => {
  const v = h[k];
  return Array.isArray(v) ? v[0] : v;
};

/** The HMAC key of a Standard Webhooks secret: "whsec_<base64>" decodes; any other secret is used as UTF-8. */
function stdKey(secret: string): Buffer {
  return secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
}

/**
 * Accepts either signing scheme, because the brief and the registration answer describe different ones:
 * - Factory brief: Authorization Bearer + X-SimHours-Signature (verifySignature above);
 * - Standard Webhooks: webhook-id, webhook-timestamp, webhook-signature "v1,<base64>" (space-separated list),
 *   HMAC-SHA256 over "<id>.<timestamp>.<raw body>". A bearer, if sent, must still match.
 * Header names are lower-case (Node's IncomingMessage.headers).
 */
export function verifyRequest(secret: string, headers: RequestHeaders, rawBody: Buffer, nowSec: number): VerifyResult {
  const auth = one(headers, 'authorization');
  const simSig = one(headers, 'x-simhours-signature');
  if (simSig) {
    const r = verifySignature(secret, auth, simSig, rawBody, nowSec);
    return r.ok ? { ok: true, scheme: 'simhours' } : r;
  }

  const id = one(headers, 'webhook-id');
  const ts = one(headers, 'webhook-timestamp');
  const sigs = one(headers, 'webhook-signature');
  if (!id || !ts || !sigs) return { ok: false, reason: 'missing' };
  if (auth !== undefined && !safeEqual(auth, `Bearer ${secret}`)) return { ok: false, reason: 'bad_bearer' };
  if (!/^\d+$/.test(ts)) return { ok: false, reason: 'bad_format' };
  if (Math.abs(nowSec - Number(ts)) > MAX_SKEW_SEC) return { ok: false, reason: 'stale' };

  const expected = createHmac('sha256', stdKey(secret)).update(`${id}.${ts}.`).update(rawBody).digest('base64');
  const candidates = sigs.split(' ').map((s) => s.trim()).filter(Boolean);
  if (!candidates.some((c) => c.startsWith('v1,'))) return { ok: false, reason: 'bad_format' };
  return candidates.some((c) => c.startsWith('v1,') && safeEqual(c.slice(3), expected))
    ? { ok: true, scheme: 'standard-webhooks' }
    : { ok: false, reason: 'bad_mac' };
}
