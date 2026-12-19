import { test, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGate } from '../src/gate/gate.ts';
import { buildMold, moldYaml } from '../src/gate/mold.ts';

const ROOT = join(import.meta.dirname, '..');
const LARKSPUR_CHECKS = join(ROOT, 'checks', 'larkspur', 'index.ts');
const RUN1_CHANGE =
  "Two changes from now: refunds for missing items over €20 need Aoife's approval in #accounts (no approval was needed below €300 before), and spoiled items with a photo are refunded to the card instead of credited. Thursday's packing cutoff moves to Tuesday 12:00.";

function policyFile(policy: Record<string, unknown>): string {
  const f = join(mkdtempSync(join(tmpdir(), 'gate-')), 'policy.json');
  writeFileSync(f, JSON.stringify(policy));
  return f;
}

/** Attempt 2's verbatim discovery record (conversations/larkspur-pantry-b33f87/larkspur-order-1.jsonl). */
function attempt2Mold() {
  const dir = join(ROOT, 'conversations', 'larkspur-pantry-b33f87');
  const answers = readFileSync(join(dir, 'larkspur-order-1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const pages = readFileSync(join(dir, 'larkspur-order-1.policy.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .filter((r) => r.tool === 'policy_read')
    .map((r) => ({ page: r.page_id, ...JSON.parse(r.result).page }));
  return buildMold({
    productId: 'larkspur-pantry-b33f87',
    client: 'Larkspur Pantry',
    purpose: 'box desk',
    answers,
    policyPages: pages.map((p) => ({ page: p.page, text: p.text, updated: p.updated })),
    changeOrders: [{ order_id: 'larkspur-change-1', text: RUN1_CHANGE }],
  });
}

test('the gate passes the Larkspur desk on its first policy, skipping the change-order checks', async () => {
  const g = await runGate({ productId: 'lk', version: '1.0.0', commit: 'abc1234', checksModule: LARKSPUR_CHECKS, policyFile: policyFile({ version: 'act-1', mode: 'act' }) });
  expect(g.checks.filter((c) => !c.ok)).toEqual([]);
  expect(g.passed).toBe(true);
  expect(g.checks.filter((c) => c.skipped).map((c) => c.id).sort()).toEqual(['change-missing-over-20-approval', 'change-spoiled-photo-refund', 'change-thursday-cutoff']);
}, 120_000);

test('the gate passes the Larkspur desk after the run 1 change order, running the change checks instead', async () => {
  const g = await runGate({ productId: 'lk', version: '1.1.0', commit: 'abc1234', checksModule: LARKSPUR_CHECKS, policyFile: policyFile({ version: 'act-1', mode: 'act', changeRequests: [RUN1_CHANGE] }) });
  expect(g.checks.filter((c) => !c.ok)).toEqual([]);
  expect(g.passed).toBe(true);
  expect(g.checks.filter((c) => c.skipped).map((c) => c.id)).toEqual(['spoiled-with-photo-credit']);
}, 120_000);

test('an observer policy changes nothing in the world, so the gate runs no check and says so', async () => {
  const g = await runGate({ productId: 'lk', version: '1.0.0', commit: 'abc1234', checksModule: LARKSPUR_CHECKS, policyFile: policyFile({ version: 'observe-1', mode: 'observe' }) });
  expect(g.passed).toBe(true);
  expect(g.note).toBe('no check applies to this policy');
  expect(g.checks.every((c) => c.skipped)).toBe(true);
}, 120_000);

test('the gate refuses a release when a check fails, and names the check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-checks-'));
  const mod = join(dir, 'index.ts');
  writeFileSync(mod, `export const checks = [
    { id: 'holds', rule: 'r1', covers: /x/, run: async () => {} },
    { id: 'breaks', rule: 'r2', covers: /y/, run: async () => { throw new Error('refunded 1250, expected 400'); } },
  ];\n`);
  const g = await runGate({ productId: 'lk', version: '1.1.0', commit: 'abc1234', checksModule: mod, policyFile: policyFile({ version: 'v' }) });
  expect(g.passed).toBe(false);
  expect(g.note).toBe('failed: breaks');
  expect(g.checks.find((c) => c.id === 'breaks')).toMatchObject({ ok: false, error: 'refunded 1250, expected 400' });
}, 60_000);

test('the gate refuses a release whose checks do not load', async () => {
  const g = await runGate({ productId: 'lk', version: '1.0.0', commit: 'abc1234', checksModule: join(tmpdir(), 'no-such-checks.ts'), policyFile: policyFile({ version: 'v' }) });
  expect(g.passed).toBe(false);
  expect(g.note).toMatch(/^checks did not run/);
}, 60_000);

test('the mold keeps every rule-bearing answer verbatim with its sources, and counts the filler', () => {
  const m = attempt2Mold();
  const cutoffs = m.rules.find((r) => /packing cutoff in Irish time/.test(r.text))!;
  expect(cutoffs.id).toMatch(/^R\d+$/);
  expect(cutoffs.sources.length).toBeGreaterThan(1); // Declan gave the same answer to several questions
  expect(cutoffs.sources.every((s) => s.kind === 'answer' && s.persona === 'declan')).toBe(true);
  expect(m.rules.some((r) => /^At \d/.test(r.text) || /Ask me about/.test(r.text))).toBe(false);
  expect(m.not_rules).toBeGreaterThan(0);
  expect(m.rules.filter((r) => r.id.startsWith('R')).length + m.not_rules).toBeLessThanOrEqual(45);
  expect(m.rules.find((r) => r.id === 'C1')).toMatchObject({ text: RUN1_CHANGE, sources: [{ kind: 'change_order', order_id: 'larkspur-change-1' }] });
  expect(m.rules.filter((r) => r.id.startsWith('P')).length).toBe(2);
  expect(moldYaml(m)).toContain(`text: ${JSON.stringify(cutoffs.text)}`);
});

test('the gate record says which mold rules the Larkspur checks cover', async () => {
  const g = await runGate({
    productId: 'lk', version: '1.1.0', commit: 'abc1234', checksModule: LARKSPUR_CHECKS,
    policyFile: policyFile({ version: 'act-1', mode: 'act', changeRequests: [RUN1_CHANGE] }), mold: attempt2Mold(),
  });
  const ruleOf = (re: RegExp) => attempt2Mold().rules.find((r) => re.test(r.text))!.id;
  const by = Object.fromEntries(g.coverage!.by_rule.map((r) => [r.rule, r.checks]));
  expect(by[ruleOf(/packing cutoff in Irish time/)]).toContain('cutoff-next-open-box');
  expect(by[ruleOf(/^Never swap a meal/)]).toContain('allergen-swap-refused');
  expect(by[ruleOf(/^Customers often complain twice/)]).toContain('duplicate-merged-acted-once');
  expect(by[ruleOf(/€300\.00 or more/)]).toContain('approval-at-300');
  expect(by[ruleOf(/^Office customers/)]).toContain('office-needs-tomas');
  expect(by.C1).toEqual(expect.arrayContaining(['change-missing-over-20-approval', 'change-spoiled-photo-refund', 'change-thursday-cutoff']));
  expect(g.coverage!.covered).toBe(g.coverage!.rules - g.coverage!.uncovered.length);
}, 120_000);
