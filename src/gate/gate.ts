import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { CheckResult } from './runChecks.ts';
import type { Mold } from './mold.ts';

export type GateResult = {
  product_id: string;
  version: string;
  commit: string;
  checks_module: string;
  passed: boolean;
  /** Why the gate refused, or why it let the release through with nothing to run. */
  note?: string;
  checks: CheckResult[];
  /** Each mold rule and the checks that cover it; rules no check covers are listed, not hidden. */
  coverage?: { rules: number; covered: number; uncovered: string[]; by_rule: Array<{ rule: string; checks: string[] }> };
  ran_at: string;
  ms: number;
};

const ROOT = join(import.meta.dirname, '..', '..');
const TSX = createRequire(import.meta.url).resolve('tsx/cli');

/**
 * Runs the checks in `checksModule` against the policy of the version about to go live, in a child
 * process with a time limit. The release goes live only if every applicable check passes.
 */
export async function runGate(o: {
  productId: string;
  version: string;
  commit: string;
  checksModule: string;
  policyFile: string;
  mold?: Mold;
  timeoutMs?: number;
}): Promise<GateResult> {
  const t0 = Date.now();
  const base = { product_id: o.productId, version: o.version, commit: o.commit, checks_module: o.checksModule.replace(ROOT, '').replace(/^[\\/]/, '').replace(/\\/g, '/') };
  let out: { results: CheckResult[]; covers: Array<{ id: string; covers: string; flags: string }> };
  try {
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(process.execPath, [TSX, join(ROOT, 'src', 'gate', 'runChecks.ts'), o.checksModule, o.policyFile], { cwd: ROOT, timeout: o.timeoutMs ?? 90_000, maxBuffer: 4 << 20 }, (e, so, se) =>
        e ? reject(new Error(`${e.message} ${String(se).slice(-400)}`)) : resolve(so),
      ),
    );
    out = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}');
  } catch (e) {
    return { ...base, passed: false, note: `checks did not run: ${String(e).slice(0, 400)}`, checks: [], ran_at: new Date().toISOString(), ms: Date.now() - t0 };
  }
  const failed = out.results.filter((r) => !r.ok);
  const coverage = o.mold ? coverageOf(o.mold, out.covers) : undefined;
  return {
    ...base,
    passed: failed.length === 0,
    ...(failed.length ? { note: `failed: ${failed.map((r) => r.id).join(', ')}` } : out.results.every((r) => r.skipped) ? { note: 'no check applies to this policy' } : {}),
    checks: out.results,
    ...(coverage ? { coverage } : {}),
    ran_at: new Date().toISOString(),
    ms: Date.now() - t0,
  };
}

function coverageOf(mold: Mold, covers: Array<{ id: string; covers: string; flags: string }>): NonNullable<GateResult['coverage']> {
  const res = covers.map((c) => ({ id: c.id, re: new RegExp(c.covers, c.flags) }));
  const by_rule = mold.rules.map((r) => ({ rule: r.id, checks: res.filter((c) => c.re.test(r.text)).map((c) => c.id) }));
  return { rules: by_rule.length, covered: by_rule.filter((r) => r.checks.length).length, uncovered: by_rule.filter((r) => !r.checks.length).map((r) => r.rule), by_rule };
}
