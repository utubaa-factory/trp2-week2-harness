import { join } from 'node:path';
import { McpWorldClient, type WorldClient } from '@trp2/world';
import { loadConfig } from './config.ts';
import { createApp } from './frontdoor/server.ts';
import { appendCapture } from './frontdoor/capture.ts';
import type { FactoryTools } from './frontdoor/tools.ts';
import { openDb } from './db.ts';
import { OrderStore, type OrderRow } from './orders/store.ts';
import { Registry } from './deploy/registry.ts';
import { Supervisor } from './deploy/supervisor.ts';
import { TrafficChannel } from './traffic/channel.ts';
import { InterimRunner, type ClientProfile } from './orders/interimRunner.ts';
import { LARKSPUR_GENERIC_QUESTION, LARKSPUR_QUESTIONS_BY_ROLE } from './orders/larkspurQuestions.ts';
import { runGate } from './gate/gate.ts';
import { createGitHubApp, githubConfigFrom } from './github/app.ts';
import { createProductLedger, type ProductLedger } from './github/productLedger.ts';

const cfg = loadConfig();
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

const ROOT = join(import.meta.dirname, '..');
const deliveryDeadlineMs = Number(process.env.DELIVERY_DEADLINE_MS ?? 60_000); // contract guide: deliver deadline 60 s default; answer by 50 s
const commitSha = process.env.GIT_COMMIT || 'unknown';
const VERSION = '0.2.0';

const db = openDb(join(cfg.stateDir, 'harness.sqlite'));
const store = new OrderStore(db);
const supervisor = new Supervisor((line) => process.stdout.write(line + '\n'));
const registry = new Registry(db, { onRetire: (p, v) => supervisor.stop(p, v), drainMs: deliveryDeadlineMs + 15_000 }) // never stop a version while a delivery on it can still finish;
const channel = new TrafficChannel(db, registry, {
  recordsDir: cfg.recordsDir,
  deadlineMs: deliveryDeadlineMs,
  guardCapMs: 90_000, // Cloudflare ends proxied requests at 100 s
  runIdOf: (pid) => store.runIdOf(pid),
});

const worlds = new Map<string, WorldClient>();
const factoryWorld = (o: OrderRow): WorldClient => {
  if (!o.world) throw new Error(`order ${o.order_id} carries no world credentials`);
  const k = `${o.world.mcp_url}\u0000${o.world.factory_token}`;
  let c = worlds.get(k);
  if (!c) worlds.set(k, (c = new McpWorldClient(o.world.mcp_url, o.world.factory_token, { timeoutMs: 20_000 })));
  return c;
};

// Product repos under the harness's GitHub App. A bad or missing setting turns it off; it never stops the harness.
let ledger: ProductLedger | undefined;
try {
  const gh = githubConfigFrom(process.env);
  if (gh) {
    ledger = createProductLedger(createGitHubApp(gh), { log, publicRepos: process.env.GITHUB_REPO_VISIBILITY !== 'private' });
    log('product repos on', { org: gh.org, app_id: gh.appId });
  } else log('product repos off: GitHub App not configured');
} catch (e) {
  log('product repos off: bad GitHub App setting', { error: String(e instanceof Error ? e.message : e) });
}

// Friday client (docs/larkspur-brief.md). Observe mode reads and records, and changes nothing in the world.
const larkspur: ClientProfile = {
  name: 'Larkspur box',
  match: (o) => /larkspur/i.test(`${o.client_name ?? ''} ${o.request_text ?? ''} ${o.product_id}`),
  app: { dir: join(ROOT, 'apps', 'larkspur-desk'), entry: 'src/main.ts' },
  questions: { byRole: LARKSPUR_QUESTIONS_BY_ROLE, generic: LARKSPUR_GENERIC_QUESTION },
  initialPolicy: { version: process.env.LARKSPUR_POLICY_VERSION || 'observe-1', mode: process.env.LARKSPUR_MODE || 'observe' },
  readTools: ['kitchen_get_cutoffs'],
  approvalChannels: ['accounts', 'ops', 'office-orders'],
  checks: join(ROOT, 'checks', 'larkspur', 'index.ts'),
};

const runner = new InterimRunner({
  store,
  registry,
  supervisor,
  factoryWorld,
  app: { dir: join(ROOT, 'apps', 'halden-desk'), entry: 'src/main.ts' },
  dirs: { versions: cfg.versionsDir, state: cfg.stateDir, records: cfg.recordsDir },
  release: { repoUrl: cfg.repoUrl, commitSha },
  publicBaseUrl: process.env.PUBLIC_BASE_URL || 'https://harness.utubaasystems.com',
  deliveryDeadlineMs,
  appEnv: {
    SPEND_FILE: join(cfg.recordsDir, 'ledger', 'spend.jsonl'),
    ...(cfg.anthropicApiKey ? { ANTHROPIC_API_KEY: cfg.anthropicApiKey } : {}),
  },
  log,
  ledger,
  profiles: [larkspur],
  gate: (x) => runGate(x),
});

const tools: FactoryTools = {
  describe: async () => ({
    contract_version: '1',
    name: 'trp2-harness',
    version: VERSION,
    repo_url: cfg.repoUrl,
    harnesses: ['hand-written (interim)'],
    models: cfg.anthropicApiKey ? ['claude-haiku-5-5'] : [],
  }),
  submitOrder: async (i) => {
    const { created, out } = store.submit(i);
    log('submit_order', { order_id: i.order_id, kind: i.kind, created, accepted: out.accepted, product_id: out.product_id });
    if (out.accepted) void runner.run(i.order_id); // background; run() joins a run already in progress
    return out;
  },
  orderStatus: async (i) => store.status(i.order_id),
  deliver: (i) => channel.deliver(i),
};

async function boot() {
  await runner.restoreLive();
  const startedAt = Date.now();
  const status = () => ({
    ok: true,
    name: 'trp2-harness',
    version: VERSION,
    commit: commitSha,
    contract_version: '1',
    models: cfg.anthropicApiKey ? ['claude-haiku-5-5'] : [],
    live_products: store.liveProducts().length,
    uptime_s: Math.round((Date.now() - startedAt) / 1000),
  });
  const hooks = {
    secretsFor: (pid: string) => {
      const w = store.latestWithWorld(pid)?.world;
      return [w?.webhook_secret, w?.inbound_secret].filter((s): s is string => typeof s === 'string' && s.length > 0);
    },
    deliver: (i: Parameters<typeof channel.deliver>[0]) => channel.deliver(i),
  };
  const appHealth = async (pid: string) => {
    const live = registry.live(pid);
    if (!live) return { status: 503, body: { ok: false, product_id: pid, live: false } };
    const r = await fetch(`http://127.0.0.1:${live.port}/health`, { signal: AbortSignal.timeout(5_000) });
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: r.ok ? 200 : 503, body: { ...body, ok: r.ok, product_id: pid, version: live.version } };
  };
  const app = createApp({ secret: cfg.secret, tools, status, hooks, appHealth, capture: (r) => appendCapture(cfg.captureDir, r), log });
  app.listen(cfg.port, '0.0.0.0', () => log('front door listening', { port: cfg.port, commit: commitSha }));
  for (const id of store.unfinished()) void runner.run(id); // resume orders cut off by a restart
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    log('shutting down', { signal: sig });
    void supervisor.stopAll().finally(() => process.exit(0));
  });
}

boot().catch((e) => {
  log('boot failed', { error: String(e) });
  process.exit(1);
});
