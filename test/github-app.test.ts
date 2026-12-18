import { describe, expect, it } from 'vitest';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createGitHubApp, githubConfigFrom, GitHubError, type FetchLike } from '../src/github/app.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const NOW = Date.parse('2026-12-18T10:00:00Z');
const TOKEN = 'ghs_testinstallationtoken123';

type Call = { method: string; url: string; auth: string; body?: any };
type Route = (call: Call) => { status: number; body?: unknown } | undefined;

function fakeGitHub(routes: Route[]) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call: Call = {
      method: (init.method ?? 'GET').toUpperCase(),
      url: String(url),
      auth: headers.authorization ?? headers.Authorization ?? '',
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    for (const r of routes) {
      const hit = r(call);
      if (hit) return new Response(hit.body === undefined ? null : JSON.stringify(hit.body), { status: hit.status, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  };
  return { fetch, calls };
}

const tokenRoute = (overrides: Record<string, unknown> = {}): Route => (c) =>
  c.method === 'POST' && c.url.endsWith('/app/installations/42/access_tokens')
    ? { status: 201, body: { token: TOKEN, expires_at: '2026-12-18T11:00:00Z', repository_selection: 'all', permissions: { administration: 'write', contents: 'write', issues: 'write', metadata: 'read' }, ...overrides } }
    : undefined;

function app(routes: Route[], now = () => NOW) {
  const gh = fakeGitHub(routes);
  const client = createGitHubApp({ appId: 1234, installationId: 42, org: 'utubaa-factory', privateKey: PEM, fetch: gh.fetch, now, sleep: async () => {} });
  return { client, calls: gh.calls };
}

function decodeJwt(auth: string) {
  const jwt = auth.replace(/^Bearer /, '');
  const [h, p, s] = jwt.split('.') as [string, string, string];
  const verified = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'));
  return { header: JSON.parse(Buffer.from(h, 'base64url').toString()), payload: JSON.parse(Buffer.from(p, 'base64url').toString()), verified };
}

describe('GitHub App token', () => {
  it('signs an RS256 app JWT (iss = app id, backdated 60 s, under 10 min) and exchanges it for the installation token', async () => {
    const { client, calls } = app([tokenRoute()]);
    expect(await client.token()).toBe(TOKEN);
    const jwt = decodeJwt(calls[0]!.auth);
    expect(jwt.verified).toBe(true);
    expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(jwt.payload.iss).toBe('1234');
    expect(jwt.payload.iat).toBe(NOW / 1000 - 60);
    expect(jwt.payload.exp - jwt.payload.iat).toBeLessThanOrEqual(600);
  });

  it('reuses the cached token, and mints a new one 5 minutes before it expires', async () => {
    let t = NOW;
    const { client, calls } = app([tokenRoute()], () => t);
    await client.token();
    t = Date.parse('2026-12-18T10:54:00Z');
    await client.token();
    expect(calls.filter((c) => c.url.endsWith('/access_tokens'))).toHaveLength(1);
    t = Date.parse('2026-12-18T10:56:00Z');
    await client.token();
    expect(calls.filter((c) => c.url.endsWith('/access_tokens'))).toHaveLength(2);
  });

  it('never puts the token or the key in an error message', async () => {
    const { client } = app([tokenRoute(), (c) => (c.url.includes('/orgs/') ? { status: 403, body: { message: `bad ${TOKEN}` } } : undefined)]);
    const err = await client.ensureRepo('halden-trail').catch((e) => e);
    expect(err).toBeInstanceOf(GitHubError);
    expect(err.status).toBe(403);
    expect(String(err.message)).not.toContain(TOKEN);
    expect(String(err.message)).not.toContain('PRIVATE KEY');
  });
});

describe('setup check', () => {
  it('passes when the installation covers all repos with the three write permissions', async () => {
    const { client } = app([tokenRoute(), (c) => (c.url.endsWith('/orgs/utubaa-factory') ? { status: 200, body: { login: 'utubaa-factory' } } : undefined)]);
    expect(await client.checkSetup()).toEqual([]);
  });

  it('names each missing permission and a "selected repositories" install', async () => {
    const { client } = app([
      tokenRoute({ repository_selection: 'selected', permissions: { contents: 'write', issues: 'read', metadata: 'read' } }),
      (c) => (c.url.endsWith('/orgs/utubaa-factory') ? { status: 200, body: {} } : undefined),
    ]);
    const problems = await client.checkSetup();
    expect(problems).toContain('permission administration must be write (now: none)');
    expect(problems).toContain('permission issues must be write (now: read)');
    expect(problems.some((p) => p.includes('All repositories'))).toBe(true);
  });
});

describe('ensureRepo', () => {
  it('creates a private org repo with issues on and a first commit', async () => {
    const { client, calls } = app([
      tokenRoute(),
      (c) => (c.method === 'POST' && c.url.endsWith('/orgs/utubaa-factory/repos') ? { status: 201, body: { full_name: 'utubaa-factory/halden-trail', html_url: 'https://github.com/utubaa-factory/halden-trail', clone_url: 'https://github.com/utubaa-factory/halden-trail.git', default_branch: 'main' } } : undefined),
    ]);
    const repo = await client.ensureRepo('halden-trail', { description: 'Halden Trail refund desk' });
    expect(repo).toMatchObject({ fullName: 'utubaa-factory/halden-trail', created: true, defaultBranch: 'main' });
    const post = calls.find((c) => c.url.endsWith('/orgs/utubaa-factory/repos'))!;
    expect(post.auth).toBe(`Bearer ${TOKEN}`);
    expect(post.body).toMatchObject({ name: 'halden-trail', private: true, has_issues: true, auto_init: true, description: 'Halden Trail refund desk' });
  });

  it('reuses the repo when it already exists (a retry never fails or duplicates)', async () => {
    const { client } = app([
      tokenRoute(),
      (c) => (c.method === 'POST' && c.url.endsWith('/repos') ? { status: 422, body: { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] } } : undefined),
      (c) => (c.method === 'GET' && c.url.endsWith('/repos/utubaa-factory/halden-trail') ? { status: 200, body: { full_name: 'utubaa-factory/halden-trail', html_url: 'h', clone_url: 'c', default_branch: 'main' } } : undefined),
    ]);
    expect(await client.ensureRepo('halden-trail')).toMatchObject({ fullName: 'utubaa-factory/halden-trail', created: false });
  });

  it('retries a 502 and a 429, then succeeds; a 403 is not retried', async () => {
    let n = 0;
    const { client, calls } = app([
      tokenRoute(),
      (c) => {
        if (c.method !== 'POST' || !c.url.endsWith('/orgs/utubaa-factory/repos')) return undefined;
        n++;
        if (n === 1) return { status: 502, body: { message: 'Bad Gateway' } };
        if (n === 2) return { status: 429, body: { message: 'rate limited' } };
        return { status: 201, body: { full_name: 'utubaa-factory/x', html_url: 'h', clone_url: 'c', default_branch: 'main' } };
      },
    ]);
    await client.ensureRepo('x');
    expect(calls.filter((c) => c.url.endsWith('/orgs/utubaa-factory/repos'))).toHaveLength(3);

    const denied = app([tokenRoute(), (c) => (c.url.endsWith('/orgs/utubaa-factory/repos') ? { status: 403, body: { message: 'Resource not accessible by integration' } } : undefined)]);
    await expect(denied.client.ensureRepo('x')).rejects.toThrow(/403/);
    expect(denied.calls.filter((c) => c.url.endsWith('/orgs/utubaa-factory/repos'))).toHaveLength(1);
  });

  it('rejects names GitHub would change or that could escape the org path', async () => {
    const { client, calls } = app([tokenRoute()]);
    for (const bad of ['', '../evil', 'a/b', 'has space', 'x'.repeat(101)]) await expect(client.ensureRepo(bad)).rejects.toThrow(/repo name/);
    expect(calls).toHaveLength(0);
  });
});

describe('ensureIssue', () => {
  const issuesPage = (items: unknown[]): Route => (c) => (c.method === 'GET' && c.url.includes('/repos/utubaa-factory/halden-trail/issues?') ? { status: 200, body: items } : undefined);

  it('opens an issue when no issue (open or closed) has that exact title', async () => {
    const { client, calls } = app([
      tokenRoute(),
      issuesPage([{ number: 3, title: 'Stage 1: discovery', html_url: 'u3', pull_request: { url: 'x' } }]),
      (c) => (c.method === 'POST' && c.url.endsWith('/repos/utubaa-factory/halden-trail/issues') ? { status: 201, body: { number: 7, html_url: 'https://github.com/utubaa-factory/halden-trail/issues/7' } } : undefined),
    ]);
    const issue = await client.ensureIssue('halden-trail', { title: 'Stage 1: discovery', body: 'R1–R12', labels: ['stage'] });
    expect(issue).toEqual({ number: 7, url: 'https://github.com/utubaa-factory/halden-trail/issues/7', created: true });
    expect(calls.find((c) => c.method === 'GET' && c.url.includes('/issues?'))!.url).toContain('state=all');
    expect(calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues'))!.body).toEqual({ title: 'Stage 1: discovery', body: 'R1–R12', labels: ['stage'] });
  });

  it('returns the existing issue instead of opening a duplicate', async () => {
    const { client, calls } = app([tokenRoute(), issuesPage([{ number: 4, title: 'Stage 1: discovery', html_url: 'u4', state: 'closed' }])]);
    expect(await client.ensureIssue('halden-trail', { title: 'Stage 1: discovery', body: '' })).toEqual({ number: 4, url: 'u4', created: false });
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues'))).toBe(false);
  });

  it('reads every page of issues before deciding', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ number: i + 10, title: `t${i}`, html_url: `u${i}` }));
    const { client } = app([
      tokenRoute(),
      (c) => (c.url.includes('/issues?') && /[?&]page=1$/.test(c.url) ? { status: 200, body: page1 } : undefined),
      (c) => (c.url.includes('/issues?') && /[?&]page=2$/.test(c.url) ? { status: 200, body: [{ number: 200, title: 'Stage 9', html_url: 'u200' }] } : undefined),
    ]);
    expect(await client.ensureIssue('halden-trail', { title: 'Stage 9', body: '' })).toMatchObject({ number: 200, created: false });
  });
});

describe('identity and push', () => {
  it('commits as the app bot, never a person', async () => {
    const { client } = app([
      tokenRoute(),
      (c) => (c.url.endsWith('/app') ? { status: 200, body: { slug: 'trp2-harness' } } : undefined),
      (c) => (c.url.endsWith('/users/trp2-harness%5Bbot%5D') ? { status: 200, body: { id: 987654 } } : undefined),
    ]);
    expect(await client.botIdentity()).toEqual({ name: 'trp2-harness[bot]', email: '987654+trp2-harness[bot]@users.noreply.github.com' });
  });

  it('builds an HTTPS push URL that uses the installation token', async () => {
    const { client } = app([tokenRoute()]);
    expect(await client.pushUrl('halden-trail')).toBe(`https://x-access-token:${TOKEN}@github.com/utubaa-factory/halden-trail.git`);
  });
});

describe('config', () => {
  it('is off unless all four settings are present', () => {
    expect(githubConfigFrom({}, () => PEM)).toBeUndefined();
    expect(githubConfigFrom({ GITHUB_APP_ID: '1234', GITHUB_APP_INSTALLATION_ID: '42', GITHUB_ORG: 'utubaa-factory' }, () => PEM)).toBeUndefined();
  });

  it('reads the key from the file path, not from an env value', () => {
    let readPath = '';
    const cfg = githubConfigFrom(
      { GITHUB_APP_ID: '1234', GITHUB_APP_INSTALLATION_ID: '42', GITHUB_ORG: 'utubaa-factory', GITHUB_APP_PRIVATE_KEY_PATH: '/srv/trp2-harness/github-app.pem' },
      (p) => ((readPath = p), PEM),
    );
    expect(readPath).toBe('/srv/trp2-harness/github-app.pem');
    expect(cfg).toMatchObject({ appId: 1234, installationId: 42, org: 'utubaa-factory' });
  });

  it('refuses a non-numeric id or a file that is not a private key', () => {
    const env = { GITHUB_APP_ID: 'abc', GITHUB_APP_INSTALLATION_ID: '42', GITHUB_ORG: 'o', GITHUB_APP_PRIVATE_KEY_PATH: 'k' };
    expect(() => githubConfigFrom(env, () => PEM)).toThrow(/GITHUB_APP_ID/);
    expect(() => githubConfigFrom({ ...env, GITHUB_APP_ID: '1' }, () => 'not a key')).toThrow(/private key/);
  });
});

describe('files and issue lifecycle', () => {
  const contents = (path: string) => `/repos/utubaa-factory/halden-trail/contents/${path}`;

  it('creates a new file as one commit with the given message', async () => {
    const { client, calls } = app([
      tokenRoute(),
      (c) => (c.method === 'GET' && c.url.includes(contents('policy/1.0.0.json')) ? { status: 404, body: { message: 'Not Found' } } : undefined),
      (c) => (c.method === 'PUT' && c.url.endsWith(contents('policy/1.0.0.json')) ? { status: 201, body: { commit: { sha: 'c1' } } } : undefined),
    ]);
    expect(await client.putFile('halden-trail', 'policy/1.0.0.json', '{"a":1}', 'Issue #2 · run r1 · stage build')).toBe(true);
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.body).toEqual({ message: 'Issue #2 · run r1 · stage build', content: Buffer.from('{"a":1}').toString('base64') });
  });

  it('updates a changed file with its current sha, and skips an unchanged one (a retry makes no empty commit)', async () => {
    const existing = (text: string): Route => (c) => (c.method === 'GET' && c.url.includes(contents('README.md')) ? { status: 200, body: { sha: 's0', content: Buffer.from(text).toString('base64') } } : undefined);
    const put: Route = (c) => (c.method === 'PUT' ? { status: 200, body: { commit: { sha: 'c2' } } } : undefined);

    const changed = app([tokenRoute(), existing('old'), put]);
    expect(await changed.client.putFile('halden-trail', 'README.md', 'new', 'm')).toBe(true);
    expect(changed.calls.find((c) => c.method === 'PUT')!.body).toMatchObject({ sha: 's0' });

    const same = app([tokenRoute(), existing('same'), put]);
    expect(await same.client.putFile('halden-trail', 'README.md', 'same', 'm')).toBe(false);
    expect(same.calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('refuses a file path that could leave the repo', async () => {
    const { client } = app([tokenRoute()]);
    await expect(client.putFile('halden-trail', '../x', 'a', 'm')).rejects.toThrow(/path/);
    await expect(client.putFile('halden-trail', '/abs', 'a', 'm')).rejects.toThrow(/path/);
  });

  it('reads the head commit of the default branch and closes an issue', async () => {
    const { client, calls } = app([
      tokenRoute(),
      (c) => (c.method === 'GET' && c.url.endsWith('/repos/utubaa-factory/halden-trail/commits/HEAD') ? { status: 200, body: { sha: 'abcdef1234567' } } : undefined),
      (c) => (c.method === 'PATCH' && c.url.endsWith('/repos/utubaa-factory/halden-trail/issues/7') ? { status: 200, body: { state: 'closed' } } : undefined),
    ]);
    expect(await client.headSha('halden-trail')).toBe('abcdef1234567');
    await client.closeIssue('halden-trail', 7);
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ state: 'closed', state_reason: 'completed' });
  });
});

describe('repo visibility', () => {
  const existing = (isPrivate: boolean): Route => (c) =>
    c.method === 'GET' && c.url.endsWith('/repos/utubaa-factory/shop') ? { status: 200, body: { full_name: 'utubaa-factory/shop', html_url: 'h', clone_url: 'c', default_branch: 'main', private: isPrivate } } : undefined;
  const taken: Route = (c) => (c.method === 'POST' && c.url.endsWith('/orgs/utubaa-factory/repos') ? { status: 422, body: { message: 'name already exists' } } : undefined);
  const patch: Route = (c) => (c.method === 'PATCH' && c.url.endsWith('/repos/utubaa-factory/shop') ? { status: 200, body: { private: false } } : undefined);

  it('creates a public repo when asked', async () => {
    const { client, calls } = app([tokenRoute(), (c) => (c.method === 'POST' ? { status: 201, body: { full_name: 'utubaa-factory/shop', html_url: 'h', clone_url: 'c', default_branch: 'main' } } : undefined)]);
    await client.ensureRepo('shop', { private: false });
    expect(calls.find((c) => c.method === 'POST' && c.url.endsWith('/repos'))!.body).toMatchObject({ private: false });
  });

  it('makes an existing private repo public when public is asked', async () => {
    const { client, calls } = app([tokenRoute(), taken, existing(true), patch]);
    await client.ensureRepo('shop', { private: false });
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ private: false });
  });

  it('leaves an existing repo alone when it already matches', async () => {
    const { client, calls } = app([tokenRoute(), taken, existing(false), patch]);
    await client.ensureRepo('shop', { private: false });
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });
});
