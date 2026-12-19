// Child process of the gate: runs every check in <checks module> that applies to <policy file>,
// and prints one JSON line with the results. Run as: tsx src/gate/runChecks.ts <checks module> <policy file>
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Check, Policy } from '../../checks/types.ts';

export type CheckResult = { id: string; rule: string; ok: boolean; skipped?: boolean; error?: string; ms: number };

const [modulePath, policyFile] = process.argv.slice(2);
const { checks } = (await import(pathToFileURL(modulePath!).href)) as { checks: Check[] };
const policy = JSON.parse(readFileSync(policyFile!, 'utf8')) as Policy;
const results: CheckResult[] = [];
for (const c of checks) {
  const t0 = Date.now();
  if (c.applies && !c.applies(policy)) {
    results.push({ id: c.id, rule: c.rule, ok: true, skipped: true, ms: 0 });
    continue;
  }
  try {
    await c.run(policy);
    results.push({ id: c.id, rule: c.rule, ok: true, ms: Date.now() - t0 });
  } catch (e) {
    results.push({ id: c.id, rule: c.rule, ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 400), ms: Date.now() - t0 });
  }
}
process.stdout.write(`${JSON.stringify({ results, covers: checks.map((c) => ({ id: c.id, covers: c.covers.source, flags: c.covers.flags })) })}\n`);
