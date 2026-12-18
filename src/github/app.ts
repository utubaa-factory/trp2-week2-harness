// The harness's own GitHub identity: a GitHub App installed on one organization.
// Product repos and stage issues are created with the App's installation token, never a
// personal token. An installation token can create repos only in an organization
// (POST /orgs/{org}/repos); GitHub offers no installation-token route for personal accounts.
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type GitHubAppConfig = { appId: number; installationId: number; org: string; privateKey: string };

export type GitHubAppDeps = GitHubAppConfig & {
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  apiBase?: string;
};

export type Repo = { fullName: string; htmlUrl: string; cloneUrl: string; defaultBranch: string; created: boolean };
export type Issue = { number: number; url: string; created: boolean };

export class GitHubError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'GitHubError';
  }
}

const REQUIRED_WRITE = ['administration', 'contents', 'issues'] as const;
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_ATTEMPTS = 3;
const REFRESH_BEFORE_MS = 5 * 60_000;

/** Reads the App settings; undefined (feature off) unless all four are set. The key comes from a file, never an env value. */
export function githubConfigFrom(
  env: NodeJS.ProcessEnv,
  readKey: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): GitHubAppConfig | undefined {
  const { GITHUB_APP_ID: id, GITHUB_APP_INSTALLATION_ID: inst, GITHUB_ORG: org, GITHUB_APP_PRIVATE_KEY_PATH: keyPath } = env;
  if (!id || !inst || !org || !keyPath) return undefined;
  if (!/^\d+$/.test(id)) throw new Error('GITHUB_APP_ID must be the numeric App ID');
  if (!/^\d+$/.test(inst)) throw new Error('GITHUB_APP_INSTALLATION_ID must be the numeric installation ID');
  const privateKey = readKey(keyPath);
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(privateKey)) throw new Error(`${keyPath} is not a PEM private key`);
  return { appId: Number(id), installationId: Number(inst), org, privateKey };
}

export function createGitHubApp(deps: GitHubAppDeps) {
  const fetchFn = deps.fetch ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const api = deps.apiBase ?? 'https://api.github.com';
  const org = deps.org;
  let cached: { token: string; expiresAt: number; grant: Grant } | undefined;

  type Grant = { repositorySelection: string; permissions: Record<string, string> };

  function appJwt(): string {
    const iat = Math.floor(now() / 1000) - 60; // backdated for clock drift, as GitHub advises
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat, exp: iat + 540, iss: String(deps.appId) })}`;
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(deps.privateKey, 'base64url')}`;
  }

  function redact(text: string): string {
    return cached ? text.split(cached.token).join('[token]') : text;
  }

  async function call(method: string, path: string, auth: string, body?: unknown): Promise<{ status: number; data: any }> {
    for (let attempt = 1; ; attempt++) {
      const res = await fetchFn(`${api}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${auth}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'trp2-harness',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      const data = text ? safeJson(text) : undefined;
      const temporary = res.status >= 500 || res.status === 429;
      if (temporary && attempt < MAX_ATTEMPTS) {
        await sleep(500 * 2 ** (attempt - 1) * (0.5 + Math.random() / 2));
        continue;
      }
      return { status: res.status, data };
    }
  }

  function fail(what: string, status: number, data: any): never {
    const msg = typeof data?.message === 'string' ? data.message : '';
    throw new GitHubError(status, redact(`${what} failed: HTTP ${status}${msg ? ` ${msg}` : ''}`));
  }

  async function mint(): Promise<NonNullable<typeof cached>> {
    if (cached && cached.expiresAt - REFRESH_BEFORE_MS > now()) return cached;
    const { status, data } = await call('POST', `/app/installations/${deps.installationId}/access_tokens`, appJwt());
    if (status !== 201 || typeof data?.token !== 'string') fail('Installation token', status, data);
    cached = {
      token: data.token,
      expiresAt: Date.parse(data.expires_at),
      grant: { repositorySelection: String(data.repository_selection ?? ''), permissions: data.permissions ?? {} },
    };
    return cached;
  }

  const token = async () => (await mint()).token;
  const asToken = async (method: string, path: string, body?: unknown) => call(method, path, await token(), body);

  function checkName(name: string) {
    if (!REPO_NAME.test(name) || name === '.' || name === '..') throw new Error(`Invalid repo name "${name}"`);
  }

  const toRepo = (d: any, created: boolean): Repo => ({
    fullName: d.full_name,
    htmlUrl: d.html_url,
    cloneUrl: d.clone_url,
    defaultBranch: d.default_branch ?? 'main',
    created,
  });

  return {
    token,

    /** Problems with the setup, in words a person can act on; empty when ready. Creates nothing. */
    async checkSetup(): Promise<string[]> {
      const problems: string[] = [];
      const { grant } = await mint();
      for (const p of REQUIRED_WRITE) {
        const level = grant.permissions[p] ?? 'none';
        if (level !== 'write') problems.push(`permission ${p} must be write (now: ${level})`);
      }
      if (grant.repositorySelection !== 'all')
        problems.push('the App must be installed with "All repositories", or repos it creates later are not covered');
      const { status } = await asToken('GET', `/orgs/${encodeURIComponent(org)}`);
      if (status !== 200) problems.push(`organization ${org} is not reachable (HTTP ${status}); the App must be installed on an organization`);
      return problems;
    },

    /** Creates a private org repo, or returns it if it already exists. */
    async ensureRepo(name: string, opts: { description?: string; private?: boolean } = {}): Promise<Repo> {
      checkName(name);
      const created = await asToken('POST', `/orgs/${encodeURIComponent(org)}/repos`, {
        name,
        description: opts.description,
        private: opts.private ?? true,
        has_issues: true,
        has_wiki: false,
        auto_init: true,
      });
      if (created.status === 201) return toRepo(created.data, true);
      if (created.status === 422) {
        const path = `/repos/${encodeURIComponent(org)}/${name}`;
        const existing = await asToken('GET', path);
        if (existing.status === 200) {
          const wantPrivate = opts.private ?? true;
          if (typeof existing.data?.private === 'boolean' && existing.data.private !== wantPrivate) {
            const changed = await asToken('PATCH', path, { private: wantPrivate });
            if (changed.status !== 200) fail(`Set visibility of ${org}/${name}`, changed.status, changed.data);
          }
          return toRepo(existing.data, false);
        }
      }
      fail(`Create repo ${org}/${name}`, created.status, created.data);
    },

    /** Opens an issue unless one (open or closed) already has this exact title. */
    async ensureIssue(repo: string, issue: { title: string; body: string; labels?: string[] }): Promise<Issue> {
      checkName(repo);
      const base = `/repos/${encodeURIComponent(org)}/${repo}/issues`;
      for (let page = 1; page <= 50; page++) {
        const { status, data } = await asToken('GET', `${base}?state=all&per_page=100&page=${page}`);
        if (status !== 200 || !Array.isArray(data)) fail(`List issues in ${repo}`, status, data);
        const hit = data.find((i: any) => !i.pull_request && i.title === issue.title);
        if (hit) return { number: hit.number, url: hit.html_url, created: false };
        if (data.length < 100) break;
      }
      const body: Record<string, unknown> = { title: issue.title, body: issue.body };
      if (issue.labels?.length) body.labels = issue.labels;
      const { status, data } = await asToken('POST', base, body);
      if (status !== 201) fail(`Open issue in ${repo}`, status, data);
      return { number: data.number, url: data.html_url, created: true };
    },

    /** The commit author for every harness commit: the App's bot user, never a person. */
    async botIdentity(): Promise<{ name: string; email: string }> {
      const appInfo = await call('GET', '/app', appJwt());
      if (appInfo.status !== 200) fail('Read App', appInfo.status, appInfo.data);
      const login = `${appInfo.data.slug}[bot]`;
      const user = await call('GET', `/users/${encodeURIComponent(login)}`, await token());
      if (user.status !== 200) fail(`Read ${login}`, user.status, user.data);
      return { name: login, email: `${user.data.id}+${login}@users.noreply.github.com` };
    },

    /**
     * Writes one file as one commit (authored by the App's bot). Returns false and makes no commit
     * when the file already has this content, so a retried stage adds no empty commits.
     */
    async putFile(repo: string, path: string, content: string, message: string): Promise<boolean> {
      checkName(repo);
      checkPath(path);
      const url = `/repos/${encodeURIComponent(org)}/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
      const current = await asToken('GET', url);
      let sha: string | undefined;
      if (current.status === 200) {
        if (Buffer.from(String(current.data?.content ?? ''), 'base64').toString('utf8') === content) return false;
        sha = current.data?.sha;
      } else if (current.status !== 404) fail(`Read ${repo}/${path}`, current.status, current.data);
      const body: Record<string, unknown> = { message, content: Buffer.from(content).toString('base64') };
      if (sha) body.sha = sha;
      const put = await asToken('PUT', url, body);
      if (put.status !== 200 && put.status !== 201) fail(`Write ${repo}/${path}`, put.status, put.data);
      return true;
    },

    /** The sha of the newest commit on the default branch. */
    async headSha(repo: string): Promise<string> {
      checkName(repo);
      const { status, data } = await asToken('GET', `/repos/${encodeURIComponent(org)}/${repo}/commits/HEAD`);
      if (status !== 200 || typeof data?.sha !== 'string') fail(`Read head of ${repo}`, status, data);
      return data.sha;
    },

    async closeIssue(repo: string, number: number): Promise<void> {
      checkName(repo);
      const { status, data } = await asToken('PATCH', `/repos/${encodeURIComponent(org)}/${repo}/issues/${number}`, { state: 'closed', state_reason: 'completed' });
      if (status !== 200) fail(`Close issue #${number} in ${repo}`, status, data);
    },

    /** HTTPS remote for git push. Holds a live token: pass it to git, never log it. */
    async pushUrl(repo: string): Promise<string> {
      checkName(repo);
      return `https://x-access-token:${await token()}@github.com/${org}/${repo}.git`;
    },
  };
}

export type GitHubApp = ReturnType<typeof createGitHubApp>;

function checkPath(path: string) {
  const parts = path.split('/');
  if (!path || path.length > 200 || parts.some((p) => !/^[A-Za-z0-9._-]+$/.test(p) || p === '.' || p === '..'))
    throw new Error(`Invalid file path "${path}"`);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200) };
  }
}
