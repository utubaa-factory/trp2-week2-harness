import { describe, expect, it } from 'vitest';
import { createProductLedger, type LedgerGitHub } from '../src/github/productLedger.js';

function fakeGh(overrides: Partial<LedgerGitHub> = {}) {
  const log: string[] = [];
  const gh: LedgerGitHub = {
    ensureRepo: async (name) => (log.push(`repo ${name}`), { fullName: `utubaa-factory/${name}`, htmlUrl: `https://github.com/utubaa-factory/${name}`, cloneUrl: '', defaultBranch: 'main', created: true }),
    ensureIssue: async (repo, i) => (log.push(`issue ${i.title}`), { number: 3, url: `u3`, created: true }),
    putFile: async (repo, path, _content, message) => (log.push(`put ${path} | ${message}`), true),
    headSha: async () => (log.push('head'), 'f00dbabe1234'),
    closeIssue: async (_repo, n) => void log.push(`close #${n}`),
    ...overrides,
  };
  return { gh, log };
}

const input = {
  productId: 'halden-trail-41ae2d',
  runId: 'run-9',
  orderId: 'ord-1',
  stage: 'build',
  title: 'Build 1.0.0',
  body: 'Policy v1 desk.',
  files: { 'policy/1.0.0.json': '{}', 'README.md': '# Halden' },
};

describe('product ledger', () => {
  it('makes product repos public by default, private when configured', async () => {
    const seen: Array<boolean | undefined> = [];
    const { gh } = fakeGh({ ensureRepo: async (name, o) => (seen.push(o?.private), { fullName: name, htmlUrl: name, cloneUrl: '', defaultBranch: 'main', created: true }) });
    await createProductLedger(gh).stage(input);
    await createProductLedger(gh, { publicRepos: false }).stage(input);
    expect(seen).toEqual([false, true]);
  });

  it('opens the stage issue, commits each file under it, closes the issue and returns the repo and head commit', async () => {
    const { gh, log } = fakeGh();
    const out = await createProductLedger(gh).stage(input);
    expect(out).toEqual({ repoUrl: 'https://github.com/utubaa-factory/halden-trail-41ae2d', commitSha: 'f00dbabe1234', issueNumber: 3 });
    expect(log).toEqual([
      'repo halden-trail-41ae2d',
      'issue Build 1.0.0',
      'put policy/1.0.0.json | Issue #3 · run run-9 · stage build: policy/1.0.0.json',
      'put README.md | Issue #3 · run run-9 · stage build: README.md',
      'close #3',
      'head',
    ]);
  });

  it('creates each product repo once, however many stages follow', async () => {
    const { gh, log } = fakeGh();
    const ledger = createProductLedger(gh);
    await ledger.stage(input);
    await ledger.stage({ ...input, stage: 'change', title: 'Change 1.1.0' });
    expect(log.filter((l) => l.startsWith('repo'))).toHaveLength(1);
  });

  it('never throws: a GitHub failure is logged and the caller gets undefined', async () => {
    const logged: unknown[] = [];
    const { gh } = fakeGh({ ensureIssue: async () => { throw new Error('HTTP 403 Resource not accessible'); } });
    const out = await createProductLedger(gh, { log: (m, x) => logged.push([m, x]) }).stage(input);
    expect(out).toBeUndefined();
    expect(JSON.stringify(logged)).toContain('403');
  });

  it('gives up after its time limit so a slow GitHub cannot hold a build', async () => {
    const { gh } = fakeGh({ ensureRepo: () => new Promise(() => {}) });
    const started = Date.now();
    expect(await createProductLedger(gh, { timeoutMs: 50 }).stage(input)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('a repo that failed once is tried again on the next stage', async () => {
    let n = 0;
    const { gh } = fakeGh({ ensureRepo: async (name) => { if (++n === 1) throw new Error('HTTP 502'); return { fullName: `o/${name}`, htmlUrl: `h/${name}`, cloneUrl: '', defaultBranch: 'main', created: true }; } });
    const ledger = createProductLedger(gh);
    expect(await ledger.stage(input)).toBeUndefined();
    expect(await ledger.stage(input)).toMatchObject({ repoUrl: 'h/halden-trail-41ae2d' });
  });
});
