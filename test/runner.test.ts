import { test, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { OrderStore } from '../src/orders/store.ts';
import { Registry } from '../src/deploy/registry.ts';
import { Supervisor } from '../src/deploy/supervisor.ts';
import { InterimRunner, type RunnerDeps } from '../src/orders/interimRunner.ts';
import type { GateResult } from '../src/gate/gate.ts';
import { WorldError, type WorldClient } from '@trp2/world';
import type { SubmitOrderIn } from '../src/frontdoor/tools.ts';
import type { ProductLedger, StageInput } from '../src/github/productLedger.ts';
import { LARKSPUR_GENERIC_QUESTION, LARKSPUR_QUESTIONS_BY_ROLE } from '../src/orders/larkspurQuestions.ts';

class FakeFactoryWorld implements WorldClient {
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    this.calls.push({ tool, args });
    if (tool === 'view')
      return {
        virtual_now: '2026-12-14T06:00:00Z',
        people: [
          { persona_id: 'rosa', name: 'Rosa Mendes', role: 'head of customer operations' },
          { persona_id: 'tomas', name: 'Tomás Reyes', role: 'finance lead' },
          { persona_id: 'ivy', name: 'Ivy Chen', role: 'support team lead', suggested_questions: ['How should replies read?'] },
          { persona_id: 'sam', name: 'Sam Okoro', role: 'IT' },
        ],
      } as T;
    if (tool === 'ask_person')
      return { answer: args.persona_id === 'tomas' && /approv/i.test(String(args.question)) ? 'Approvals over the limit go to #finance-desk.' : `answer from ${args.persona_id}` } as T;
    if (tool === 'teamchat_request_approval' && args.channel !== '#finance-desk') throw new WorldError('teamchat_request_approval: channel_unknown', { retriable: false });
    return { ok: true } as T;
  }
  count(tool: string) {
    return this.calls.filter((c) => c.tool === tool).length;
  }
}

const sup = new Supervisor(() => undefined);
afterEach(() => sup.stopAll());

function setup(extra: { publicBaseUrl?: string; commitSha?: string; ledger?: ProductLedger } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-'));
  const db = openDb(join(dir, 'h.sqlite'));
  const store = new OrderStore(db);
  const registry = new Registry(db, { onRetire: (p, v) => sup.stop(p, v), drainMs: 1000 });
  const world = new FakeFactoryWorld();
  const runner = new InterimRunner({
    store,
    registry,
    supervisor: sup,
    factoryWorld: () => world,
    app: { dir: join(import.meta.dirname, 'fixtures'), entry: 'tiny-app.mjs' },
    dirs: { versions: join(dir, 'versions'), state: join(dir, 'state'), records: dir },
    release: { repoUrl: 'https://github.com/x/y', commitSha: extra.commitSha ?? 'abc1234' },
    deliveryDeadlineMs: 120_000,
    publicBaseUrl: extra.publicBaseUrl,
    ledger: extra.ledger,
  });
  return { dir, store, registry, world, runner };
}

const newOrder: SubmitOrderIn = {
  order_id: 'ord-1',
  run_id: 'run-1',
  kind: 'new_product',
  client_name: 'Halden Trail',
  request_text: 'refund desk',
  world: { mcp_url: 'https://world/mcp', factory_token: 'f', app_token: 'a' },
  virtual_now: '2026-12-14T06:00:00Z',
};

test('a new order is discovered, deployed, released once and goes live', async () => {
  const { store, registry, world, runner, dir } = setup();
  const pid = store.submit(newOrder).out.product_id;
  await Promise.all([runner.run('ord-1'), runner.run('ord-1')]);
  await runner.run('ord-1');

  expect(store.status('ord-1')).toMatchObject({ state: 'live', release: { product_id: pid, version: '1.0.0', commit_sha: 'abc1234' } });
  expect(world.count('mark_build_complete')).toBe(1);
  expect(world.calls.find((c) => c.tool === 'mark_build_complete')!.args).toMatchObject({ order_id: 'ord-1', release: { version: '1.0.0', repo_url: 'https://github.com/x/y' } });
  expect(registry.live(pid)?.version).toBe('1.0.0');
  const asked = world.calls.filter((c) => c.tool === 'ask_person');
  expect(asked.length).toBeGreaterThanOrEqual(4);
  expect(asked.length).toBeLessThanOrEqual(60);
  expect(asked.every((c) => String(c.args.question).length <= 500)).toBe(true);
  const convo = readFileSync(join(dir, 'conversations', pid, 'ord-1.jsonl'), 'utf8').trim().split('\n');
  expect(convo).toHaveLength(asked.length);
  expect(JSON.parse(convo[0]!)).toMatchObject({ persona_id: expect.any(String), question: expect.any(String), answer: expect.stringContaining('answer from') });
  expect(JSON.parse(readFileSync(join(dir, 'versions', pid, '1.0.0', 'policy.json'), 'utf8'))).toMatchObject({ version: '1', approvalAboveCents: 25000 });
});

test('a change order builds v1.1.0 beside the live one, switches and reports it live once', async () => {
  const { store, registry, world, runner, dir } = setup();
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');
  store.submit({
    ...newOrder,
    order_id: 'chg-1',
    kind: 'change',
    product_id: pid,
    request_text: 'Store credit for late returns gets a 10% bonus. The approval limit drops to $150. Orders delivered from November 15 to December 31 get 45 days.',
  });
  await runner.run('chg-1');
  await runner.run('chg-1');

  expect(store.status('chg-1')).toMatchObject({ state: 'live' });
  expect(registry.live(pid)?.version).toBe('1.1.0');
  expect(world.count('report_change_live')).toBe(1);
  expect(world.calls.find((c) => c.tool === 'report_change_live')!.args).toEqual({ order_id: 'chg-1', version: '1.1.0', commit_sha: 'abc1234' });
  expect(JSON.parse(readFileSync(join(dir, 'versions', pid, '1.1.0', 'policy.json'), 'utf8'))).toMatchObject({ version: '2', approvalAboveCents: 15000, creditBonusPct: 10 });
  expect(sup.running()).toEqual([`${pid}@1.1.0`]);
});

test('a change is reported live while the old version still drains a delivery, then the old version retires (rehearsal 01a28aed)', async () => {
  const { store, registry, world, runner } = setup();
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');
  store.submit({ ...newOrder, order_id: 'chg-1', kind: 'change', product_id: pid, request_text: 'The approval limit drops to $150.' });
  registry.begin(pid, '1.0.0'); // a delivery still running on the old version
  const run = runner.run('chg-1');
  const until = Date.now() + 900; // drainMs is 1000 in setup()
  while (world.count('report_change_live') === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  expect(world.count('report_change_live')).toBe(1);
  expect(sup.running()).toContain(`${pid}@1.0.0`);
  registry.end(pid, '1.0.0');
  await run;
  expect(sup.running()).toEqual([`${pid}@1.1.0`]);
});

test('after a restart, restoreLive starts each live version again with the latest world tokens', async () => {
  const { store, registry, runner, dir } = setup();
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');
  store.submit({ ...newOrder, order_id: 'chg-3', run_id: 'run-2', kind: 'change', product_id: pid, request_text: 'The approval limit drops to $150.', world: { mcp_url: 'https://world2/mcp', factory_token: 'f2', app_token: 'a2' } });
  await runner.run('chg-3');
  const before = registry.live(pid)!;
  await sup.stopAll(); // the container restarted: no app processes, empty in-memory pointer

  const db2 = openDb(join(dir, 'h.sqlite'));
  const registry2 = new Registry(db2, { onRetire: (p, v) => sup.stop(p, v) });
  const started: Array<Record<string, string>> = [];
  const runner2 = new InterimRunner({
    store: new OrderStore(db2),
    registry: registry2,
    supervisor: { start: (s) => (started.push(s.env), sup.start(s)) },
    factoryWorld: () => { throw new Error('not used'); },
    app: { dir: join(import.meta.dirname, 'fixtures'), entry: 'tiny-app.mjs' },
    dirs: { versions: join(dir, 'versions'), state: join(dir, 'state'), records: dir },
    release: { repoUrl: 'https://github.com/x/y', commitSha: 'abc1234' },
    deliveryDeadlineMs: 120_000,
  });
  expect(registry2.live(pid)).toBeUndefined();
  await runner2.restoreLive();
  expect(registry2.live(pid)?.version).toBe(before.version);
  expect(started[0]).toMatchObject({ APP_VERSION: '1.1.0', WORLD_MCP_URL: 'https://world2/mcp', APP_TOKEN: 'a2' });
  expect(sup.running()).toEqual([`${pid}@1.1.0`]);
  expect(new OrderStore(db2).runIdOf(pid)).toBe('run-2');
});

test('an unreadable change order fails with a note and leaves the live version alone', async () => {
  const { store, registry, runner } = setup();
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');
  store.submit({ ...newOrder, order_id: 'chg-2', kind: 'change', product_id: pid, request_text: 'Make it nicer please.' });
  await runner.run('chg-2');
  expect(store.status('chg-2')).toMatchObject({ state: 'failed', note: expect.stringMatching(/could not/i) });
  expect(registry.live(pid)?.version).toBe('1.0.0');
});

test('the release names the public webhook and health URLs, and drops a commit that is not a sha', async () => {
  const { store, world, runner } = setup({ publicBaseUrl: 'https://door.example/', commitSha: 'unknown' });
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');
  const release = world.calls.find((c) => c.tool === 'mark_build_complete')!.args.release as Record<string, unknown>;
  expect(release).toMatchObject({ webhook_url: `https://door.example/hooks/${pid}`, endpoints: { health: `https://door.example/apps/${pid}/health` } });
  expect(release).not.toHaveProperty('commit_sha');
});

test('phase 1 asks the suggested questions and learns the approval channel on the practice copy', async () => {
  const { store, world, runner, dir } = setup();
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');
  const asked = world.calls.filter((c) => c.tool === 'ask_person');
  expect(asked.some((c) => c.args.persona_id === 'ivy' && c.args.question === 'How should replies read?')).toBe(true);
  expect(asked.length).toBeGreaterThan(12);
  const probes = world.calls.filter((c) => c.tool === 'teamchat_request_approval');
  expect(probes.at(-1)!.args).toMatchObject({ channel: '#finance-desk', amount: 1 });
  const resets = world.calls.map((c, i) => (c.tool === 'practice_reset' ? i : -1)).filter((i) => i >= 0);
  expect(resets.length).toBeGreaterThanOrEqual(2);
  expect(resets[0]!).toBeLessThan(world.calls.indexOf(probes[0]!));
  expect(resets.at(-1)!).toBeGreaterThan(world.calls.indexOf(probes.at(-1)!));
  const policy = JSON.parse(readFileSync(join(dir, 'versions', pid, '1.0.0', 'policy.json'), 'utf8'));
  expect(policy.approvalChannel).toBe('#finance-desk');
});

test('the channel probe retries an outage, skips an odd refusal, and tries approval-named channels first (review finding 7)', async () => {
  const { store, world, runner, dir } = setup();
  let outage = 1;
  const inner = world.call.bind(world);
  world.call = async <T,>(tool: string, args: Record<string, unknown>): Promise<T> => {
    if (tool === 'ask_person' && args.persona_id === 'rosa') {
      world.calls.push({ tool, args });
      return { answer: 'Use #ops for chat, and #approvals-desk for sign-off.' } as T;
    }
    if (tool === 'teamchat_request_approval') {
      if (args.channel === '#approvals-desk' && outage-- > 0) {
        world.calls.push({ tool, args });
        throw new WorldError('teamchat_request_approval: 503', { retriable: true, status: 503 });
      }
      if (args.channel === '#approvals-desk') {
        world.calls.push({ tool, args });
        return { approval_id: 'x' } as T;
      }
      if (args.channel === '#finance-desk') {
        world.calls.push({ tool, args });
        throw new WorldError('teamchat_request_approval: amount_too_small', { retriable: false });
      }
    }
    return inner<T>(tool, args);
  };
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');
  const policy = JSON.parse(readFileSync(join(dir, 'versions', pid, '1.0.0', 'policy.json'), 'utf8'));
  expect(policy.approvalChannel).toBe('#approvals-desk');
  const probes = world.calls.filter((c) => c.tool === 'teamchat_request_approval').map((c) => c.args.channel);
  expect(probes.indexOf('#approvals-desk')).toBeLessThan(probes.indexOf('#ops') === -1 ? Infinity : probes.indexOf('#ops'));
}, 30_000);

test('phase 1 reads the policy pages on the practice copy and records them; a missing tool is fine (attempt 3)', async () => {
  const { store, world, runner, dir } = setup();
  const inner = world.call.bind(world);
  world.call = async <T,>(tool: string, args: Record<string, unknown>): Promise<T> => {
    if (tool === 'policy_list') { world.calls.push({ tool, args }); return { pages: [{ page_id: 'returns', title: 'Returns policy' }] } as T; }
    if (tool === 'policy_read') { world.calls.push({ tool, args }); return { page_id: 'returns', text: 'R1 Return window ... R10 Approval ...' } as T; }
    return inner<T>(tool, args);
  };
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');
  expect(world.calls.find((c) => c.tool === 'policy_read')?.args).toMatchObject({ page_id: 'returns' });
  expect(readFileSync(join(dir, 'conversations', pid, 'ord-1.policy.jsonl'), 'utf8')).toContain('R10 Approval');
  expect(store.status('ord-1').state).toBe('live');
});

test('one refused question does not stop phase 1', async () => {
  const { store, world, runner } = setup();
  const inner = world.call.bind(world);
  let n = 0;
  world.call = async <T,>(tool: string, args: Record<string, unknown>): Promise<T> => {
    if (tool === 'ask_person' && n++ === 2) { world.calls.push({ tool, args }); throw new WorldError('ask_person: question_limit', { retriable: false }); }
    return inner<T>(tool, args);
  };
  store.submit(newOrder);
  await runner.run('ord-1');
  expect(store.status('ord-1').state).toBe('live');
  expect(world.calls.filter((c) => c.tool === 'ask_person').length).toBeGreaterThan(5);
});

function recordingLedger(result: 'ok' | 'fail' = 'ok') {
  const stages: StageInput[] = [];
  const ledger: ProductLedger = {
    stage: async (i) => {
      stages.push(i);
      return result === 'ok' ? { repoUrl: `https://github.com/utubaa-factory/${i.productId}`, commitSha: `beef${stages.length}cafe0`, issueNumber: stages.length } : undefined;
    },
  };
  return { ledger, stages };
}

test('the product repo records discovery, then the build; the release names that repo and commit', async () => {
  const { ledger, stages } = recordingLedger();
  const { store, world, runner } = setup({ ledger });
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');

  expect(stages.map((s) => [s.stage, s.title])).toEqual([['discovery', 'Discovery: questions and answers'], ['build', 'Build 1.0.0']]);
  expect(stages.every((s) => s.productId === pid && s.runId === 'run-1' && s.orderId === 'ord-1')).toBe(true);
  expect(stages[0]!.files['discovery/questions.md']).toContain('answer from rosa');
  expect(JSON.parse(stages[1]!.files['policy/1.0.0.json']!)).toMatchObject({ approvalChannel: '#finance-desk' });
  expect(stages[1]!.files['README.md']).toContain(pid);
  expect(world.calls.find((c) => c.tool === 'mark_build_complete')!.args).toMatchObject({
    release: { repo_url: `https://github.com/utubaa-factory/${pid}`, commit_sha: 'beef2cafe0' },
  });
});

test('a change order records its policy and diff in the product repo and reports that commit', async () => {
  const { ledger, stages } = recordingLedger();
  const { store, world, runner } = setup({ ledger });
  const pid = store.submit(newOrder).out.product_id;
  await runner.run('ord-1');
  store.submit({ ...newOrder, order_id: 'chg-1', kind: 'change', product_id: pid, request_text: 'The approval limit drops to $150.' });
  await runner.run('chg-1');

  const chg = stages.find((s) => s.stage === 'change')!;
  expect(chg.title).toBe('Change 1.1.0');
  expect(chg.files['policy/1.1.0.json']).toBeDefined();
  expect(chg.files['changes/1.1.0.md']).toContain('The approval limit drops to $150.');
  expect(world.calls.find((c) => c.tool === 'report_change_live')!.args).toMatchObject({ version: '1.1.0', commit_sha: 'beef3cafe0' });
});

test('when GitHub is unavailable the build goes live exactly as before, with the harness repo', async () => {
  const { ledger } = recordingLedger('fail');
  const { store, world, runner } = setup({ ledger });
  store.submit(newOrder);
  await runner.run('ord-1');
  expect(store.status('ord-1')).toMatchObject({ state: 'live' });
  expect(world.calls.find((c) => c.tool === 'mark_build_complete')!.args).toMatchObject({ release: { repo_url: 'https://github.com/x/y', commit_sha: 'abc1234' } });
});

class LarkspurFactoryWorld extends FakeFactoryWorld {
  override async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    if (tool === 'view') {
      this.calls.push({ tool, args });
      return {
        people: [
          { persona_id: 'roisin', name: 'Róisín', role: 'customer care lead' },
          { persona_id: 'declan', name: 'Declan', role: 'kitchen operations' },
          { persona_id: 'aoife', name: 'Aoife', role: 'accounts' },
          { persona_id: 'tomas', name: 'Tomás', role: 'account manager' },
        ],
      } as T;
    }
    if (tool === 'kitchen_get_cutoffs') {
      this.calls.push({ tool, args });
      return { tz: 'Europe/Dublin', cutoffs: [{ day: 'Tuesday', cutoff: 'Sunday 20:00' }] } as T;
    }
    if (tool === 'teamchat_request_approval') {
      this.calls.push({ tool, args });
      if (args.channel !== 'accounts') throw new WorldError('teamchat_request_approval: channel_unknown', { retriable: false });
      return { ok: true } as T;
    }
    return super.call<T>(tool, args);
  }
}

function larkspurSetup(extra: { gate?: RunnerDeps['gate'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-lp-'));
  const db = openDb(join(dir, 'h.sqlite'));
  const store = new OrderStore(db);
  const registry = new Registry(db, { onRetire: (p, v) => sup.stop(p, v), drainMs: 1000 });
  const world = new LarkspurFactoryWorld();
  const runner = new InterimRunner({
    store,
    registry,
    supervisor: sup,
    factoryWorld: () => world,
    app: { dir: join(import.meta.dirname, 'fixtures'), entry: 'tiny-app.mjs' },
    dirs: { versions: join(dir, 'versions'), state: join(dir, 'state'), records: dir },
    release: { repoUrl: 'https://github.com/x/y', commitSha: 'abc1234' },
    deliveryDeadlineMs: 120_000,
    profiles: [
      {
        name: 'larkspur',
        match: (o) => /larkspur/i.test(`${o.client_name ?? ''} ${o.request_text ?? ''}`),
        app: { dir: join(import.meta.dirname, 'fixtures'), entry: 'tiny-app.mjs' },
        questions: { byRole: LARKSPUR_QUESTIONS_BY_ROLE, generic: LARKSPUR_GENERIC_QUESTION },
        initialPolicy: { version: 'observe-1', mode: 'observe' },
        readTools: ['kitchen_get_cutoffs'],
        approvalChannels: ['accounts', 'ops'],
        ...(extra.gate ? { checks: 'checks/larkspur/index.ts' } : {}),
      },
    ],
    ...(extra.gate ? { gate: extra.gate } : {}),
  });
  return { dir, store, registry, world, runner };
}

const larkspurOrder: SubmitOrderIn = { ...newOrder, order_id: 'lp-1', client_name: 'Larkspur Pantry', request_text: 'box desk' };

test('a Larkspur order asks the Larkspur questions, records read-only facts, and starts the observer policy', async () => {
  const { store, world, runner, dir } = larkspurSetup();
  const pid = store.submit(larkspurOrder).out.product_id;
  await runner.run('lp-1');

  expect(store.status('lp-1')).toMatchObject({ state: 'live' });
  const asked = world.calls.filter((c) => c.tool === 'ask_person');
  expect(asked.some((c) => c.args.persona_id === 'declan' && c.args.question === 'What should the weekly packing report contain?')).toBe(true);
  expect(asked.some((c) => c.args.persona_id === 'tomas' && /office/i.test(String(c.args.question)))).toBe(true);
  expect(asked.some((c) => /returns/i.test(String(c.args.question)))).toBe(false); // no Halden questions
  expect(asked.length).toBeLessThanOrEqual(56);

  expect(world.count('kitchen_get_cutoffs')).toBe(1);
  const facts = readFileSync(join(dir, 'conversations', pid, 'lp-1.facts.jsonl'), 'utf8');
  expect(facts).toContain('Europe/Dublin');

  const policy = JSON.parse(readFileSync(join(dir, 'versions', pid, '1.0.0', 'policy.json'), 'utf8'));
  expect(policy).toMatchObject({ version: 'observe-1', mode: 'observe', approvalChannel: 'accounts' });
  expect(world.count('mark_build_complete')).toBe(1);
});

test('a Larkspur change order ships as a new version carrying the request, without the Halden change parser', async () => {
  const { store, registry, world, runner, dir } = larkspurSetup();
  const pid = store.submit(larkspurOrder).out.product_id;
  await runner.run('lp-1');
  store.submit({ ...larkspurOrder, order_id: 'lp-chg-1', kind: 'change', product_id: pid, request_text: 'Office boxes now cut off at Saturday 12:00.' });
  await runner.run('lp-chg-1');

  expect(store.status('lp-chg-1')).toMatchObject({ state: 'live' });
  expect(registry.live(pid)?.version).toBe('1.1.0');
  expect(world.count('report_change_live')).toBe(1);
  const policy = JSON.parse(readFileSync(join(dir, 'versions', pid, '1.1.0', 'policy.json'), 'utf8'));
  expect(policy.changeRequests).toEqual(['Office boxes now cut off at Saturday 12:00.']);
  expect(policy.mode).toBe('observe');
});

const gateAnswer = (passed: boolean) => (x: { productId: string; version: string }): GateResult => ({
  product_id: x.productId, version: x.version, commit: 'abc1234', checks_module: 'checks/larkspur/index.ts', passed,
  ...(passed ? {} : { note: 'failed: approval-at-300' }),
  checks: [{ id: 'approval-at-300', rule: 'r', ok: passed, ms: 1 }], ran_at: '2026-12-19T00:00:00Z', ms: 1,
});

test('a gated Larkspur build writes the mold, runs the gate on 1.0.0 before traffic, and records the gate', async () => {
  const seen: Array<{ version: string; rules: number; policy: Record<string, unknown> }> = [];
  const { store, registry, world, runner, dir } = larkspurSetup({
    gate: async (x) => (seen.push({ version: x.version, rules: x.mold?.rules.length ?? -1, policy: JSON.parse(readFileSync(x.policyFile, 'utf8')) }), gateAnswer(true)(x)),
  });
  const pid = store.submit(larkspurOrder).out.product_id;
  await runner.run('lp-1');

  expect(store.status('lp-1')).toMatchObject({ state: 'live' });
  expect(registry.live(pid)?.version).toBe('1.0.0');
  expect(seen).toEqual([{ version: '1.0.0', rules: expect.any(Number), policy: expect.objectContaining({ version: 'observe-1' }) }]);
  expect(seen[0]!.rules).toBeGreaterThan(0);
  expect(JSON.parse(readFileSync(join(dir, 'gate', pid, '1.0.0.json'), 'utf8'))).toMatchObject({ passed: true, version: '1.0.0' });
  const mold = readFileSync(join(dir, 'molds', pid, 'mold.yaml'), 'utf8');
  expect(mold).toContain(`product_id: "${pid}"`);
  expect(mold).toMatch(/- id: R1\n    text: /);
  expect(world.count('mark_build_complete')).toBe(1);
});

test('the gate refusing a change keeps the old version live, reports nothing, and stops the refused version', async () => {
  let refuse = false;
  const { store, registry, world, runner, dir } = larkspurSetup({ gate: async (x) => gateAnswer(!refuse)(x) });
  const pid = store.submit(larkspurOrder).out.product_id;
  await runner.run('lp-1');
  refuse = true;
  store.submit({ ...larkspurOrder, order_id: 'lp-chg-1', kind: 'change', product_id: pid, request_text: 'Refunds over €20 need approval.' });
  await runner.run('lp-chg-1');

  expect(store.status('lp-chg-1')).toMatchObject({ state: 'failed', note: expect.stringContaining('gate refused 1.1.0: failed: approval-at-300') });
  expect(registry.live(pid)?.version).toBe('1.0.0');
  expect(world.count('report_change_live')).toBe(0);
  expect(sup.running()).toEqual([`${pid}@1.0.0`]);
  expect(JSON.parse(readFileSync(join(dir, 'gate', pid, '1.1.0.json'), 'utf8'))).toMatchObject({ passed: false });
  expect(readFileSync(join(dir, 'molds', pid, 'mold.yaml'), 'utf8')).toContain('kind: change_order, order_id: "lp-chg-1"');
});

test('the gate refusing a first build means no live version and no mark_build_complete', async () => {
  const { store, registry, world, runner } = larkspurSetup({ gate: async (x) => gateAnswer(false)(x) });
  const pid = store.submit(larkspurOrder).out.product_id;
  await runner.run('lp-1');

  expect(store.status('lp-1')).toMatchObject({ state: 'failed', note: expect.stringContaining('gate refused 1.0.0') });
  expect(registry.live(pid)).toBeUndefined();
  expect(world.count('mark_build_complete')).toBe(0);
  expect(sup.running()).toEqual([]);
});
