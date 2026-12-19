// Computes the delivery figures in RESULTS.md from the record files, so every number has a file behind it.
//   node scripts/summarize-records.mjs   → writes results/summary.json and prints a markdown table
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const jsonl = (p) => readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const pct = (xs, p) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)] : null);

const orders = jsonl(join(root, 'ledger', 'orders.jsonl'));
const runs = [];
for (const f of readdirSync(join(root, 'deliveries')).filter((f) => f.endsWith('.jsonl')).sort()) {
  const run_id = f.replace(/\.jsonl$/, '');
  const ds = jsonl(join(root, 'deliveries', f));
  const lat = ds.map((d) => d.latency_ms).filter((x) => typeof x === 'number');
  const count = (k) => ds.reduce((m, d) => ((m[d[k]] = (m[d[k]] ?? 0) + 1), m), {});
  const os = orders.filter((o) => o.run_id === run_id);
  runs.push({
    run_id,
    product_id: ds[0]?.product_id ?? os[0]?.product_id,
    scenario: (({ halden: 'halden-trail', larkspur: 'larkspur-pantry' }))[(ds[0]?.product_id ?? '').split('-')[0]] ?? 'factory-contract-check',
    deliveries: ds.length,
    by_kind: count('kind'),
    by_status: count('status'),
    by_version: count('version'),
    latency_ms: { p50: pct(lat, 50), p95: pct(lat, 95), max: lat.length ? Math.max(...lat) : null },
    orders: os.map((o) => ({ order_id: o.order_id, kind: o.kind, state: o.state, note: o.note ?? null, version: o.release?.version ?? null })),
  });
}

mkdirSync(join(root, 'results'), { recursive: true });
writeFileSync(join(root, 'results', 'summary.json'), JSON.stringify({ generated_from: ['deliveries/*.jsonl', 'ledger/orders.jsonl'], runs }, null, 2) + '\n');

console.log('| Run | Scenario | Deliveries | Status | Served by version | p50 / p95 / max ms | Orders |');
console.log('|---|---|---|---|---|---|---|');
for (const r of runs) {
  const fmt = (m) => Object.entries(m).map(([k, v]) => `${k} ${v}`).join(', ');
  console.log(`| \`${r.run_id.slice(0, 8)}\` | ${r.scenario} | ${r.deliveries} | ${fmt(r.by_status)} | ${fmt(r.by_version)} | ${r.latency_ms.p50} / ${r.latency_ms.p95} / ${r.latency_ms.max} | ${r.orders.map((o) => `${o.kind} ${o.state}`).join('; ')} |`);
}
