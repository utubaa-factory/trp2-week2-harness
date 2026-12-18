// Exports the harness's SQLite ledger to JSONL files for the code submission.
// Run inside the harness container (it has node:sqlite and the state volume):
//   docker exec -i trp2-harness-1 node --input-type=module - < scripts/export-records.mjs
// Writes /app/records/ledger/{orders,products,versions,deliveries}.jsonl.
// Any field whose name mentions a token or secret is replaced by "[redacted]".
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';

const db = new DatabaseSync(process.env.DB ?? '/app/state/harness.sqlite', { readOnly: true });
const out = process.env.OUT ?? '/app/records/ledger';
mkdirSync(out, { recursive: true });

const SECRET = /token|secret|password|private_key/i;
function redact(v) {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET.test(k) ? '[redacted]' : redact(x)]));
  return v;
}
function row(r) {
  const o = {};
  for (const [k, v] of Object.entries(r)) {
    if (typeof v === 'string' && k.endsWith('_json')) {
      try {
        o[k.slice(0, -5)] = redact(JSON.parse(v));
        continue;
      } catch {}
    }
    o[k] = SECRET.test(k) ? '[redacted]' : v;
  }
  return o;
}

const tables = { orders: 'created_at', products: 'created_at', versions: 'updated_at', deliveries: 'received_at' };
for (const [t, by] of Object.entries(tables)) {
  const rows = db.prepare(`SELECT * FROM ${t} ORDER BY ${by}`).all().map(row);
  writeFileSync(`${out}/${t}.jsonl`, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(`${t}: ${rows.length} rows`);
}
