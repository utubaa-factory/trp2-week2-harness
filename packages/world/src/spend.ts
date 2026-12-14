import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** USD per million tokens, input/output (Anthropic list prices, 2026-11). */
const PRICES: Record<string, { in: number; out: number }> = {
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-opus-5-5': { in: 4, out: 20 },
};
/** Unknown models are charged at the most expensive known price, so the cap errs on the safe side. */
const FALLBACK = { in: 4, out: 20 };

export function priceUsd(model: string, inTok: number, outTok: number): number {
  const p = PRICES[model] ?? FALLBACK;
  return (inTok * p.in + outTok * p.out) / 1_000_000;
}

export class BudgetExceeded extends Error {
  constructor(public spentUsd: number, public capUsd: number) {
    super(`model spend cap reached: $${spentUsd.toFixed(4)} of $${capUsd.toFixed(2)}`);
    this.name = 'BudgetExceeded';
  }
}

export type SpendRecord = { model: string; inTok: number; outTok: number; usd: number; purpose: string };

/**
 * The week's model spend on the user's own keys (cap $5, user decision 2026-12-14).
 * One JSONL file is the source of truth, so every process that shares it shares the cap.
 */
export class SpendMeter {
  constructor(private file: string, public capUsd = 5.0) {}

  spentUsd(): number {
    if (!existsSync(this.file)) return 0;
    return readFileSync(this.file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .reduce((s, line) => s + (Number((JSON.parse(line) as SpendRecord).usd) || 0), 0);
  }

  canSpend(estUsd: number): boolean {
    return this.spentUsd() + estUsd <= this.capUsd;
  }

  record(e: SpendRecord): void {
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, JSON.stringify({ at: new Date().toISOString(), ...e }) + '\n');
  }
}

export type RawLlmResult = { text: string; model: string; inTok: number; outTok: number };
export type RawLlmFn = (system: string, user: string) => Promise<RawLlmResult>;
export type LlmFn = (system: string, user: string) => Promise<string>;

/** Rough upper bound for one call, used to refuse before spending. */
const EST_CALL_USD = 0.0005;

export function meteredLlm(inner: RawLlmFn, meter: SpendMeter, purpose: string): LlmFn {
  return async (system, user) => {
    if (!meter.canSpend(EST_CALL_USD)) throw new BudgetExceeded(meter.spentUsd(), meter.capUsd);
    const r = await inner(system, user);
    meter.record({ model: r.model, inTok: r.inTok, outTok: r.outTok, usd: priceUsd(r.model, r.inTok, r.outTok), purpose });
    return r.text;
  };
}
