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
