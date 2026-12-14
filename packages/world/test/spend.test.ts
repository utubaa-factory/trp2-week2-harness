import { test, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpendMeter, BudgetExceeded, meteredLlm, priceUsd } from '../src/spend.ts';

const file = () => join(mkdtempSync(join(tmpdir(), 'spend-')), 'spend.jsonl');

test('Haiku 5.5 price is $0.10 in and $0.50 out per million tokens', () => {
  expect(priceUsd('claude-haiku-5-5', 1_000_000, 1_000_000)).toBeCloseTo(0.6, 10);
});

test('spend is summed across meters reading the same file', () => {
  const f = file();
  new SpendMeter(f).record({ model: 'm', inTok: 1, outTok: 1, usd: 1.25, purpose: 'a' });
  new SpendMeter(f).record({ model: 'm', inTok: 1, outTok: 1, usd: 2.5, purpose: 'b' });
  expect(new SpendMeter(f).spentUsd()).toBeCloseTo(3.75, 10);
});

test('a call that would cross the $5 cap is refused', () => {
  const m = new SpendMeter(file(), 5);
  m.record({ model: 'm', inTok: 0, outTok: 0, usd: 4.999, purpose: 'x' });
  expect(m.canSpend(0.0005)).toBe(true);
  expect(m.canSpend(0.002)).toBe(false);
});

test('the metered wrapper records usage and throws BudgetExceeded once over the cap', async () => {
  const m = new SpendMeter(file(), 0.001);
  let calls = 0;
  const llm = meteredLlm(async () => {
    calls++;
    return { text: '{}', model: 'claude-haiku-5-5', inTok: 4000, outTok: 400 };
  }, m, 'intent');
  await llm('sys', 'user'); // 4000*0.1e-6 + 400*0.5e-6 = $0.0006
  expect(m.spentUsd()).toBeCloseTo(0.0006, 10);
  await expect(llm('sys', 'user')).rejects.toBeInstanceOf(BudgetExceeded);
  expect(calls).toBe(1);
});
