import { loadConfig } from './config.ts';
import { createApp } from './frontdoor/server.ts';
import { appendCapture } from './frontdoor/capture.ts';
import type { FactoryTools } from './frontdoor/tools.ts';

const cfg = loadConfig();
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

// Task 2 stubs: answer the contract and capture real payloads. Replaced in Tasks 9–11.
const tools: FactoryTools = {
  describe: async () => ({
    contract_version: '1',
    name: 'trp2-harness',
    version: '0.1.0',
    repo_url: cfg.repoUrl,
    harnesses: ['hand-written (interim)'],
    models: ['claude-haiku-5-5'],
  }),
  submitOrder: async (i) => ({ accepted: true, product_id: i.product_id ?? `p-${i.order_id}`, message: 'captured (stub)' }),
  orderStatus: async () => ({ state: 'queued', stage: 'stub', note: 'capture-only build' }),
  deliver: async (i) => ({ request_id: i.request_id, status: 'deferred', served_by_version: 'none', summary: 'capture-only build' }),
};

const app = createApp({ secret: cfg.secret, tools, capture: (r) => appendCapture(cfg.captureDir, r), log });
app.listen(cfg.port, '0.0.0.0', () => log('front door listening', { port: cfg.port }));
