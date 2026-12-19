// Checks the submission records against each other, so every figure and citation has a file behind it.
//   node scripts/verify-records.mjs        → prints one line per check, exits 1 if any fails
// What it checks:
//   1. ledger/deliveries.jsonl holds exactly the handled (non-error) deliveries of each deliveries/<run>.jsonl
//   2. every delivery in the ledger was served by a version that ledger/versions.jsonl records for that product
//   3. the generated delivery table in RESULTS.md matches scripts/summarize-records.mjs
//   4. RELEASES.md matches scripts/releases.mjs
//   5. every run in results/grades.json appears in RESULTS.md with the same composite
//   6. every file path and commit id cited in CLAIMS.md, RESULTS.md, DESIGN.md and README.md exists
//   7. every gate record names a recorded version, and every version of a gated product that took traffic passed its gate
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const jsonl = (p) => read(p).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const failures = [];
const check = (name, problems) => {
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${name}${problems.length ? `\n       ${problems.slice(0, 8).join('\n       ')}` : ''}`);
  if (problems.length) failures.push(name);
};

// 1 + 2. Ledger against the delivery files and the versions.
const ledger = jsonl('ledger/deliveries.jsonl');
const versions = jsonl('ledger/versions.jsonl');
const byProduct = Map.groupBy(ledger, (r) => r.product_id);
const p1 = [];
for (const f of readdirSync(join(root, 'deliveries')).filter((f) => f.endsWith('.jsonl'))) {
  const rows = jsonl(`deliveries/${f}`);
  const product = rows[0]?.product_id;
  const handled = new Set(rows.filter((d) => d.status !== 'error').map((d) => d.request_id));
  const inLedger = new Set((byProduct.get(product) ?? []).map((r) => r.request_id));
  const missing = [...handled].filter((id) => !inLedger.has(id));
  const extra = [...inLedger].filter((id) => !handled.has(id));
  if (missing.length || extra.length) p1.push(`${f}: ${missing.length} handled but not in ledger, ${extra.length} in ledger but not handled`);
}
check('ledger/deliveries.jsonl = handled rows of deliveries/*.jsonl', p1);
const known = new Set(versions.map((v) => `${v.product_id}@${v.version}`));
check(
  'every ledger delivery was served by a recorded version',
  ledger.filter((r) => !known.has(`${r.product_id}@${r.served_by_version}`)).map((r) => `${r.product_id} ${r.request_id} served by ${r.served_by_version}`),
);

// 3 + 4. Generated documents.
const results = read('RESULTS.md');
const generated = execFileSync(process.execPath, [join(root, 'scripts/summarize-records.mjs')], { encoding: 'utf8' })
  .split('\n')
  .filter((l) => l.startsWith('| `'));
check('RESULTS.md delivery table = summarize-records.mjs', generated.filter((l) => !results.includes(l)).map((l) => `not in RESULTS.md: ${l.slice(0, 90)}`));
const releases = execFileSync(process.execPath, [join(root, 'scripts/releases.mjs')], { encoding: 'utf8' });
check('RELEASES.md = releases.mjs', releases.trim() === read('RELEASES.md').trim() ? [] : ['RELEASES.md differs from `node scripts/releases.mjs`']);

// 5. Grades.
const grades = JSON.parse(read('results/grades.json')).runs;
check(
  'every graded run in results/grades.json is in RESULTS.md with its composite',
  grades
    .filter((g) => g.composite !== null && g.composite !== undefined)
    .filter((g) => !results.split('\n').some((l) => l.includes(g.run_id.slice(0, 8)) && new RegExp(`\\|\\s*\\**${g.composite}\\**\\s*\\|`).test(l)))
    .map((g) => `${g.run_id.slice(0, 8)} (${g.scenario}) composite ${g.composite} not found in a RESULTS.md table row`),
);

// 6. Citations.
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const p6 = [];
// Short run ids look like commit ids; they are checked against the run files instead.
const runIds = [...readdirSync(join(root, 'deliveries')).map((f) => f.slice(0, 36)), ...grades.map((g) => g.run_id)];
const isRun = (id) => runIds.some((r) => r.replace(/-/g, '').startsWith(id) || r.startsWith(id));
for (const doc of ['CLAIMS.md', 'RESULTS.md', 'DESIGN.md', 'README.md']) {
  const text = read(doc);
  const paths = new Set();
  for (const m of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) if (!/^https?:/.test(m[1])) paths.add(m[1]);
  for (const m of text.matchAll(/`((?:src|apps|packages|scripts|test|deploy|ledger|deliveries|conversations|results|docs|checks|gate|molds)\/[^`*<>…{}\s]+)`/g)) paths.add(m[1]);
  for (const p of paths) if (!existsSync(join(root, p.replace(/:\d+$/, '')))) p6.push(`${doc}: path ${p} does not exist`);
  for (const m of text.matchAll(/`([0-9a-f]{7,40})`/g)) {
    if (isRun(m[1])) continue;
    try {
      git('cat-file', '-e', `${m[1]}^{commit}`);
    } catch {
      p6.push(`${doc}: commit ${m[1]} is not in this repository`);
    }
  }
}
check('every path and commit cited in CLAIMS/RESULTS/DESIGN/README exists', p6);

// 7. Gate records against the versions and deliveries.
const p7 = [];
const gateDir = join(root, 'gate');
if (existsSync(gateDir)) {
  for (const product of readdirSync(gateDir)) {
    const passed = new Set();
    for (const f of readdirSync(join(gateDir, product)).filter((f) => f.endsWith('.json'))) {
      const g = JSON.parse(read(`gate/${product}/${f}`));
      if (!known.has(`${product}@${g.version}`) && g.passed) p7.push(`gate/${product}/${f}: passed version ${g.version} is not in ledger/versions.jsonl`);
      if (g.passed) passed.add(g.version);
    }
    for (const v of new Set((byProduct.get(product) ?? []).map((r) => r.served_by_version)))
      if (!passed.has(v)) p7.push(`${product}@${v} served deliveries without a passing gate record`);
  }
}
check('every gated version that took traffic passed its gate (gate/)', p7);

console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
