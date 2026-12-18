// The product repo as the build's ledger: each stage opens an issue, commits its files under that
// issue (`Issue #n · run <run_id> · stage <stage>`), and closes it. It is a record, never a gate:
// every failure is logged and returns undefined, and a time limit stops a slow GitHub from holding a build.
import type { GitHubApp } from './app.ts';

export type LedgerGitHub = Pick<GitHubApp, 'ensureRepo' | 'ensureIssue' | 'putFile' | 'headSha' | 'closeIssue'>;

export type StageInput = {
  productId: string;
  runId?: string;
  orderId: string;
  stage: string;
  title: string;
  body: string;
  /** Repo path → content. */
  files: Record<string, string>;
};

export type StageResult = { repoUrl: string; commitSha: string; issueNumber: number };

export type ProductLedger = { stage(input: StageInput): Promise<StageResult | undefined> };

export function createProductLedger(
  gh: LedgerGitHub,
  opts: { timeoutMs?: number; publicRepos?: boolean; log?: (msg: string, extra?: Record<string, unknown>) => void } = {},
): ProductLedger {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const isPrivate = opts.publicRepos === false; // public by default, so the release's repo_url opens for anyone
  const repos = new Map<string, Promise<{ htmlUrl: string }>>();

  const repoFor = (productId: string) => {
    let p = repos.get(productId);
    if (!p) {
      p = gh.ensureRepo(productId, { description: `Product ${productId}, built by the trp2 harness`, private: isPrivate });
      p.catch(() => repos.delete(productId)); // a failed create is tried again next stage
      repos.set(productId, p);
    }
    return p;
  };

  async function record(i: StageInput): Promise<StageResult> {
    const repo = await repoFor(i.productId);
    const issue = await gh.ensureIssue(i.productId, {
      title: i.title,
      body: `${i.body}\n\nOrder \`${i.orderId}\` · run \`${i.runId ?? 'none'}\` · stage \`${i.stage}\``,
    });
    const trailer = `Issue #${issue.number} · run ${i.runId ?? 'none'} · stage ${i.stage}`;
    for (const [path, content] of Object.entries(i.files)) await gh.putFile(i.productId, path, content, `${trailer}: ${path}`);
    await gh.closeIssue(i.productId, issue.number);
    return { repoUrl: repo.htmlUrl, commitSha: await gh.headSha(i.productId), issueNumber: issue.number };
  }

  return {
    async stage(i) {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          opts.log?.('product repo stage timed out', { product_id: i.productId, stage: i.stage, timeout_ms: timeoutMs });
          resolve(undefined);
        }, timeoutMs);
      });
      try {
        return await Promise.race([
          record(i).catch((e: unknown) => {
            opts.log?.('product repo stage failed', { product_id: i.productId, stage: i.stage, error: String(e instanceof Error ? e.message : e).slice(0, 300) });
            return undefined;
          }),
          limit,
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
