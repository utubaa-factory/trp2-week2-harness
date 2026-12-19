import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorldError, withRetry, type LlmFn, type WorldClient } from '@trp2/world';
import type { OrderRow, OrderStore } from './store.ts';
import type { Registry } from '../deploy/registry.ts';
import type { Supervisor } from '../deploy/supervisor.ts';
import { appendJsonl } from '../records/jsonl.ts';
import { changeDiff } from './changeDiff.ts';
import { GENERIC_QUESTION, MAX_QUESTIONS, QUESTIONS_BY_ROLE } from './haldenQuestions.ts';
import { POLICY_V1, type PolicyConfig } from '../../apps/halden-desk/src/policy.ts';
import type { Release } from '../frontdoor/tools.ts';
import type { ProductLedger, StageResult } from '../github/productLedger.ts';
import type { GateResult } from '../gate/gate.ts';
import { buildMold, moldYaml, type Mold } from '../gate/mold.ts';

export type RunnerDeps = {
  store: OrderStore;
  registry: Registry;
  supervisor: Pick<Supervisor, 'start'> & Partial<Pick<Supervisor, 'stop'>>;
  /** World client with the order's factory token. */
  factoryWorld: (o: OrderRow) => WorldClient;
  /** The app every interim version runs (the hand-written refund desk). */
  app: { dir: string; entry: string };
  dirs: { versions: string; state: string; records: string };
  release: { repoUrl: string; commitSha: string };
  /** Public base URL of the front door: the release names the app's health and webhook URLs under it. */
  publicBaseUrl?: string;
  deliveryDeadlineMs: number;
  llm?: LlmFn;
  /** Extra env for app versions (model key, spend file). */
  appEnv?: Record<string, string>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** The product repo (GitHub App). Optional and never a gate: without it, or on failure, releases name the harness repo. */
  ledger?: ProductLedger;
  /** Clients that need their own desk, questions and policy. An order matching none gets the Halden desk. */
  profiles?: ClientProfile[];
  /** Runs a profile's checks against a version before it takes traffic (src/gate/gate.ts). A version that fails is never switched live. */
  gate?: (x: { productId: string; version: string; commit: string; checksModule: string; policyFile: string; mold?: Mold }) => Promise<GateResult>;
};

/**
 * What differs per client: the desk app, the discovery questions, the first policy and the
 * read-only facts recorded in phase 1. A profile's change orders ship as a new version carrying the
 * request text; the Halden change parser is used only for orders that match no profile.
 */
export type ClientProfile = {
  name: string;
  match: (o: OrderRow) => boolean;
  app: { dir: string; entry: string };
  questions: { byRole: Array<{ match: RegExp; questions: string[] }>; generic: string };
  initialPolicy: Record<string, unknown> & { version: string };
  /** Read-only tools called once on the practice copy in phase 1; their answers go to conversations/<pid>/<order>.facts.jsonl. */
  readTools?: string[];
  /** Channels the client's brief names, tried after the ones the people named and before the defaults. */
  approvalChannels?: string[];
  /** The gate's checks for this desk (checks/<desk>/index.ts). Without them a version goes live ungated. */
  checks?: string;
};

type AnyPolicy = Record<string, unknown> & { version: string };

type Persona = { id: string; role: string; suggested: string[] };

/** Objects in the `view` answer that look like people: an id plus a name or role. */
function personasFrom(view: unknown): Persona[] {
  const out: Persona[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    const id = o.persona_id ?? o.id;
    if (typeof id === 'string' && (typeof o.name === 'string' || typeof o.role === 'string' || typeof o.display_name === 'string')) {
      const suggested = Array.isArray(o.suggested_questions) ? o.suggested_questions.filter((q): q is string => typeof q === 'string') : [];
      out.push({ id, role: `${o.role ?? ''} ${o.title ?? ''} ${o.name ?? ''} ${o.display_name ?? ''}`, suggested });
    }
    Object.values(o).forEach(walk);
  };
  walk(view);
  return out.filter((p, i) => out.findIndex((q) => q.id === p.id) === i);
}

function nextVersion(v: string | undefined): string {
  if (!v) return '1.0.0';
  const [maj, min] = v.split('.').map(Number);
  return `${maj ?? 1}.${(min ?? 0) + 1}.0`;
}

/**
 * Interim order runner: new product → questions → deploy the hand-written desk → mark_build_complete;
 * change → policy diff → start the new version beside the live one → switch → report_change_live.
 * Idempotent: a finished order is not re-run, and a run already in progress is joined.
 */
export class InterimRunner {
  private running = new Map<string, Promise<void>>();

  constructor(private d: RunnerDeps) {}

  run(orderId: string): Promise<void> {
    const existing = this.running.get(orderId);
    if (existing) return existing;
    const p = this.runOnce(orderId).finally(() => this.running.delete(orderId));
    this.running.set(orderId, p);
    return p;
  }

  private async runOnce(orderId: string): Promise<void> {
    const o = this.d.store.get(orderId);
    if (!o || o.state === 'live' || o.state === 'failed') return;
    try {
      if (o.kind === 'new_product') await this.newProduct(o);
      else await this.change(o);
    } catch (e) {
      const note = e instanceof Error ? e.message : String(e);
      this.d.log?.('order failed', { order_id: orderId, note });
      this.d.store.setState(orderId, 'failed', { note });
    }
  }

  private retry<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, { deadlineAt: Date.now() + 150_000 }); // world calls time out at 20 s, so a hang still leaves several retries
  }

  /** commit_sha only when it is a real hex sha (the world refuses anything else). */
  private sha(recorded?: StageResult): { commit_sha?: string } {
    const sha = recorded?.commitSha ?? this.d.release.commitSha;
    return /^[0-9a-f]{7,64}$/.test(sha) ? { commit_sha: sha } : {};
  }

  private repoUrl(recorded?: StageResult): string {
    return recorded?.repoUrl ?? this.d.release.repoUrl;
  }

  private async record(o: OrderRow, stage: string, title: string, body: string, files: Record<string, string>): Promise<StageResult | undefined> {
    if (!this.d.ledger) return undefined;
    return this.d.ledger.stage({ productId: o.product_id, runId: o.run_id, orderId: o.order_id, stage, title, body, files });
  }

  private publicUrls(productId: string): { webhook_url?: string; endpoints?: Record<string, string> } {
    const base = this.d.publicBaseUrl?.replace(/\/$/, "");
    if (!base || !base.startsWith("https://")) return {};
    return { webhook_url: `${base}/hooks/${productId}`, endpoints: { health: `${base}/apps/${productId}/health` } };
  }

  /**
   * Which team-chat channel takes approval requests, tried on the practice copy (attempt 1: the
   * live world refused #refund-approvals as channel_unknown). Channels the people named come first.
   * The practice copy is reset before and after. Undefined if none is accepted or the tool is absent.
   */
  private async learnApprovalChannel(world: WorldClient, o: OrderRow, answers: string[]): Promise<string | undefined> {
    const named = (re?: RegExp) => answers.filter((a) => !re || re.test(a)).flatMap((a) => a.match(/#[a-z0-9][\w-]{0,79}/gi) ?? []);
    const all = named();
    // Names that say "approval" first, then channels named in answers about approvals, then any named, then defaults.
    const candidates = [...new Set([
      ...all.filter((c) => /approv/i.test(c)),
      ...named(/approv/i),
      ...all,
      ...(this.profileOf(o)?.approvalChannels ?? []),
      '#refund-approvals', 'refund-approvals', '#approvals', 'approvals', '#finance', 'finance',
    ].flatMap((c) => { const b = c.replace(/^#/, ''); return [b, `#${b}`]; }))].slice(0, 16); // guide: names go without #
    const reset = () => world.call('practice_reset', {}).catch((e: unknown) => this.d.log?.('practice_reset failed', { error: String(e) }));
    await reset();
    let found: string | undefined;
    let maybe: string | undefined; // refused for a reason other than the channel: the channel itself may be fine
    for (const channel of candidates) {
      try {
        await withRetry(() => world.call('teamchat_request_approval', {
          channel,
          subject: 'phase-1-channel-check',
          amount: 1,
          reason: 'Phase 1 check on the practice copy: which channel takes approval requests.',
          idempotency_key: `channel-check:${o.order_id}:${channel}`,
        }), { deadlineAt: Date.now() + 15_000 });
        found = channel;
        break;
      } catch (e) {
        const msg = String(e instanceof Error ? e.message : e);
        if (e instanceof WorldError && /channel/i.test(msg)) continue;
        if (e instanceof WorldError && /unknown[_ ]tool|no such tool|not found: teamchat/i.test(msg)) {
          this.d.log?.('approval channel check stopped: no approval tool', { channel, error: msg });
          break;
        }
        this.d.log?.('approval channel check: refused for another reason', { channel, error: msg.slice(0, 200) });
        if (e instanceof WorldError && !e.retriable) maybe ??= channel;
      }
    }
    await reset();
    this.d.log?.('approval channel', { product_id: o.product_id, found: found ?? null, maybe: maybe ?? null, tried: candidates.length });
    return found ?? maybe;
  }

  /**
   * Reads the policy pages on the practice copy and records them (read only, attempt 3: the scenario's rules
   * come from the people and the policy page). Any failure is logged and ignored: it never blocks the build.
   */
  private async readPolicyPages(world: WorldClient, o: OrderRow): Promise<void> {
    const file = join(this.d.dirs.records, 'conversations', o.product_id, `${o.order_id}.policy.jsonl`);
    try {
      const list = await withRetry(() => world.call('policy_list', {}), { deadlineAt: Date.now() + 15_000 });
      const raw = JSON.stringify(list);
      const ids = [...new Set([...raw.matchAll(/"(?:page_id|id|slug|page)"\s*:\s*"([^"]{1,80})"/g)].map((m) => m[1]!))].slice(0, 10);
      appendJsonl(file, { at: new Date().toISOString(), tool: 'policy_list', result: raw.slice(0, 20_000) });
      // The argument name comes from the tool's schema when the world lists it (page_id, id, slug, ...).
      const spec = (world.tools ? await world.tools().catch(() => []) : []).find((t) => t.name === 'policy_read');
      const req = (spec?.inputSchema as { required?: string[]; properties?: Record<string, unknown> } | undefined);
      const key = req?.required?.[0] ?? Object.keys(req?.properties ?? {})[0] ?? 'page_id';
      for (const id of ids) {
        try {
          const page = await withRetry(() => world.call('policy_read', { [key]: id }), { deadlineAt: Date.now() + 15_000 });
          appendJsonl(file, { at: new Date().toISOString(), tool: 'policy_read', page_id: id, result: JSON.stringify(page).slice(0, 40_000) });
        } catch (e) {
          this.d.log?.('policy page not read', { page_id: id, error: String(e).slice(0, 200) });
        }
      }
    } catch (e) {
      this.d.log?.('policy pages not read', { error: String(e).slice(0, 200) });
    }
  }

  private profileOf(o: OrderRow): ClientProfile | undefined {
    return this.d.profiles?.find((p) => p.match(o));
  }

  /** Read-only facts of the world (cutoffs and the like), recorded for the build. Failures are logged, never fatal. */
  private async recordFacts(world: WorldClient, o: OrderRow, tools: string[]): Promise<void> {
    const file = join(this.d.dirs.records, 'conversations', o.product_id, `${o.order_id}.facts.jsonl`);
    for (const tool of tools) {
      try {
        const result = await withRetry(() => world.call(tool, {}), { deadlineAt: Date.now() + 15_000 });
        appendJsonl(file, { at: new Date().toISOString(), tool, result: JSON.stringify(result).slice(0, 40_000) });
      } catch (e) {
        this.d.log?.('fact not read', { tool, error: String(e).slice(0, 200) });
      }
    }
  }

  private policyFile(productId: string, version: string) {
    return join(this.d.dirs.versions, productId, version, 'policy.json');
  }

  /**
   * After a restart no app process is running and the live pointer is empty: start each product's
   * live version again from its saved policy, with the newest world tokens, and point traffic at it.
   */
  async restoreLive(): Promise<void> {
    for (const p of this.d.store.liveProducts()) {
      const o = this.d.store.latestWithWorld(p.product_id);
      if (!o) continue;
      try {
        const policy = JSON.parse(readFileSync(this.policyFile(p.product_id, p.live_version), 'utf8')) as AnyPolicy;
        const port = await this.startVersion(o, p.live_version, policy);
        this.d.registry.setLive(p.product_id, p.live_version, port);
        this.d.log?.('restored live version', { product_id: p.product_id, version: p.live_version, port });
      } catch (e) {
        this.d.log?.('restore failed', { product_id: p.product_id, version: p.live_version, error: String(e) });
      }
    }
  }

  private moldFile(productId: string, ext: 'json' | 'yaml'): string {
    return join(this.d.dirs.records, 'molds', productId, `mold.${ext}`);
  }

  private saveMold(m: Mold): string {
    mkdirSync(join(this.d.dirs.records, 'molds', m.product_id), { recursive: true });
    writeFileSync(this.moldFile(m.product_id, 'json'), JSON.stringify(m, null, 2));
    const yaml = moldYaml(m);
    writeFileSync(this.moldFile(m.product_id, 'yaml'), yaml);
    return yaml;
  }

  /** Policy pages recorded in phase 1, for the mold. */
  private recordedPages(o: OrderRow): Array<{ page: string; text: string; updated?: string }> {
    const file = join(this.d.dirs.records, 'conversations', o.product_id, `${o.order_id}.policy.jsonl`);
    if (!existsSync(file)) return [];
    const out: Array<{ page: string; text: string; updated?: string }> = [];
    for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      try {
        const r = JSON.parse(line) as { tool?: string; page_id?: string; result?: string };
        if (r.tool !== 'policy_read' || !r.result) continue;
        const page = ((JSON.parse(r.result) as { page?: { text?: unknown; updated?: unknown } }).page ?? {}) as { text?: unknown; updated?: unknown };
        if (typeof page.text === 'string') out.push({ page: r.page_id ?? '', text: page.text, ...(typeof page.updated === 'string' ? { updated: page.updated } : {}) });
      } catch {
        // a page that does not parse is left out of the mold; the raw record stays in conversations/
      }
    }
    return out;
  }

  /**
   * The gate: the profile's checks run against `version` before it takes traffic. The result is written
   * to gate/<product>/<version>.json and the product repo either way; a refused version is stopped and the order fails.
   */
  private async gateOrRefuse(o: OrderRow, version: string, mold?: Mold): Promise<void> {
    const checks = this.profileOf(o)?.checks;
    if (!checks || !this.d.gate) return;
    this.d.store.setState(o.order_id, o.state === 'building' ? 'building' : 'deploying', { stage: `gate ${version}` });
    const result = await this.d.gate({ productId: o.product_id, version, commit: this.d.release.commitSha, checksModule: checks, policyFile: this.policyFile(o.product_id, version), ...(mold ? { mold } : {}) });
    mkdirSync(join(this.d.dirs.records, 'gate', o.product_id), { recursive: true });
    writeFileSync(join(this.d.dirs.records, 'gate', o.product_id, `${version}.json`), JSON.stringify(result, null, 2));
    const summary = `${result.passed ? 'Passed' : 'Refused'}: ${result.checks.filter((c) => c.ok && !c.skipped).length} of ${result.checks.filter((c) => !c.skipped).length} checks${result.note ? ` (${result.note})` : ''}.`;
    await this.record(o, 'gate', `Gate ${version}`, summary, { [`gate/${version}.json`]: JSON.stringify(result, null, 2) }).catch(() => undefined);
    this.d.log?.('gate', { product_id: o.product_id, version, passed: result.passed, note: result.note });
    if (!result.passed) {
      await this.d.supervisor.stop?.(o.product_id, version).catch(() => undefined);
      throw new Error(`gate refused ${version}: ${result.note ?? 'checks failed'}`);
    }
  }

  private async startVersion(o: OrderRow, version: string, policy: AnyPolicy | PolicyConfig): Promise<number> {
    const app = this.profileOf(o)?.app ?? this.d.app;
    const file = this.policyFile(o.product_id, version);
    mkdirSync(join(this.d.dirs.versions, o.product_id, version), { recursive: true });
    writeFileSync(file, JSON.stringify(policy, null, 2));
    if (!o.world) o = { ...o, world: this.d.store.latestWithWorld(o.product_id)?.world };
    const { port } = await this.d.supervisor.start({
      productId: o.product_id,
      version,
      dir: app.dir,
      entry: app.entry,
      env: {
        ...this.d.appEnv,
        WORLD_MCP_URL: o.world?.mcp_url ?? '',
        APP_TOKEN: o.world?.app_token ?? '',
        STATE_DIR: join(this.d.dirs.state, 'apps', o.product_id), // shared by all versions of the product
        POLICY_FILE: file,
        APP_VERSION: version,
        DELIVERY_DEADLINE_MS: String(this.d.deliveryDeadlineMs),
      },
      healthTimeoutMs: 60_000, // tsx cold start of the desk can pass 20 s on a busy 3-CPU container
    });
    return port;
  }

  private async newProduct(o: OrderRow): Promise<void> {
    const world = this.d.factoryWorld(o);
    this.d.store.setState(o.order_id, 'discovering', { stage: 'questions' });
    const view = await this.retry(() => world.call('view', {}));
    appendJsonl(join(this.d.dirs.records, 'conversations', o.product_id, `${o.order_id}.view.jsonl`), { at: new Date().toISOString(), order_id: o.order_id, view: JSON.stringify(view).slice(0, 40_000) });
    const personas = personasFrom(view);
    const profile = this.profileOf(o);
    const byRole = profile?.questions.byRole ?? QUESTIONS_BY_ROLE;
    const generic = profile?.questions.generic ?? GENERIC_QUESTION;
    let asked = 0;
    const answers: string[] = [];
    const qa: string[] = [];
    const answered: Array<{ persona_id: string; question: string; answer: string }> = [];
    for (const p of personas) {
      const own = byRole.find((r) => r.match.test(p.role))?.questions ?? [generic];
      const qs = [...p.suggested, ...own.filter((q) => !p.suggested.includes(q))];
      for (const question of qs) {
        if (asked >= MAX_QUESTIONS) break;
        asked++;
        let answer: unknown;
        try {
          answer = await this.retry(() => world.call('ask_person', { persona_id: p.id, question: question.slice(0, 500) }));
        } catch (e) {
          // One refused question must not stop discovery or the build.
          this.d.log?.('question refused', { persona_id: p.id, error: String(e).slice(0, 200) });
          continue;
        }
        const text = answerText(answer);
        answers.push(text);
        qa.push(`### ${p.id}: ${question}\n\n${text}\n`);
        answered.push({ persona_id: p.id, question, answer: text });
        appendJsonl(join(this.d.dirs.records, 'conversations', o.product_id, `${o.order_id}.jsonl`), { at: new Date().toISOString(), order_id: o.order_id, persona_id: p.id, question, answer: text });
      }
    }

    await this.readPolicyPages(world, o);
    if (profile?.readTools?.length) await this.recordFacts(world, o, profile.readTools);
    const mold = buildMold({ productId: o.product_id, client: o.client_name ?? o.product_id, purpose: (o.request_text ?? '').slice(0, 2000), answers: answered, policyPages: this.recordedPages(o) });
    const moldText = this.saveMold(mold);
    await this.record(o, 'discovery', 'Discovery: questions and answers', `${asked} questions to ${personas.length} people; ${mold.rules.length} rules in mold.yaml.`, {
      'discovery/questions.md': `# Discovery for ${o.product_id}\n\n${qa.join('\n')}`,
      'mold.yaml': moldText,
    });
    this.d.store.setState(o.order_id, 'deploying', { stage: 'start 1.0.0', note: `${asked} questions asked` });
    const version = '1.0.0';
    const approvalChannel = await this.learnApprovalChannel(world, o, answers);
    const policy: AnyPolicy | PolicyConfig = { ...(profile?.initialPolicy ?? POLICY_V1), ...(approvalChannel ? { approvalChannel } : {}) };
    const port = await this.startVersion(o, version, policy);
    await this.gateOrRefuse(o, version, mold);
    await this.d.registry.switchLive(o.product_id, version, port);
    const deskName = profile ? `hand-written ${profile.name} desk (${profile.app.dir.split(/[\\/]/).slice(-2).join('/')}), policy ${policy.version}` : 'hand-written refund desk (apps/halden-desk), policy v1';
    const recorded = await this.record(o, 'build', `Build ${version}`, `${deskName[0]!.toUpperCase()}${deskName.slice(1)}.`, {
      [`policy/${version}.json`]: JSON.stringify(policy, null, 2),
      'README.md': [
        `# ${o.product_id}`,
        '',
        `Desk for ${o.client_name ?? o.product_id}, deployed by the trp2 harness: ${deskName}.`,
        '',
        `- Live version: ${version}`,
        `- Policy: policy/${version}.json`,
        `- Approval channel: ${approvalChannel ?? 'default'}`,
        '- Discovery: discovery/questions.md',
        '',
      ].join('\n'),
    });

    const release: Release = {
      product_id: o.product_id,
      version,
      repo_url: this.repoUrl(recorded),
      ...this.sha(recorded),
      ...this.publicUrls(o.product_id),
      notes: `Interim: ${deskName}. Plan 2 rebuilds it through the factory.`,
    };
    if (!this.d.store.get(o.order_id)?.release) {
      // Call first, record after: a lost record repeats the call (the world dedupes), a record before a failed call would skip it forever.
      await this.retry(() => world.call('mark_build_complete', { order_id: o.order_id, release }));
      this.d.store.setState(o.order_id, 'deploying', { release });
    }
    this.d.store.setState(o.order_id, 'live', { stage: 'live', note: `version ${version} on port ${port}` });
  }

  private async change(o: OrderRow): Promise<void> {
    const world = this.d.factoryWorld(o);
    const live = this.d.registry.live(o.product_id);
    if (!live) throw new Error(`product ${o.product_id} has no live version to change`);
    this.d.store.setState(o.order_id, 'building', { stage: 'policy diff' });

    const profile = this.profileOf(o);
    const current = JSON.parse(readFileSync(this.policyFile(o.product_id, live.version), 'utf8')) as AnyPolicy;
    const { policy, diff, source } = profile
      ? {
          policy: { ...current, changeRequests: [...((current.changeRequests as string[] | undefined) ?? []), o.request_text ?? ''] } as AnyPolicy,
          diff: { changeRequest: o.request_text ?? '' } as Record<string, unknown>,
          source: 'recorded',
        }
      : await changeDiff(o.request_text ?? '', current as unknown as PolicyConfig, this.d.llm);
    appendJsonl(join(this.d.dirs.records, 'conversations', o.product_id, `${o.order_id}.jsonl`), {
      at: new Date().toISOString(),
      order_id: o.order_id,
      change_text: o.request_text,
      diff,
      source,
      policy_version: policy.version,
    });

    const version = nextVersion(live.version);
    this.d.store.setState(o.order_id, 'deploying', { stage: `start ${version} beside ${live.version}` });
    const port = await this.startVersion(o, version, policy);
    const prior = existsSync(this.moldFile(o.product_id, 'json')) ? (JSON.parse(readFileSync(this.moldFile(o.product_id, 'json'), 'utf8')) as Mold) : undefined;
    const changeRule = buildMold({ productId: o.product_id, client: '', purpose: '', answers: [], changeOrders: [{ order_id: o.order_id, text: o.request_text ?? '' }] }).rules[0];
    const mold: Mold | undefined = prior && changeRule
      ? { ...prior, rules: [...prior.rules.filter((r) => !(r.sources.length === 1 && r.sources[0]!.kind === 'change_order' && r.sources[0]!.order_id === o.order_id)), { ...changeRule, id: `C${prior.rules.filter((r) => r.id.startsWith('C')).length + 1}` }] }
      : prior;
    if (mold) this.saveMold(mold);
    await this.gateOrRefuse(o, version, mold);
    // The pointer moves at once; the old version drains in the background so reporting never waits on it.
    const retired = this.d.registry.switchLive(o.product_id, version, port).catch((e: unknown) => this.d.log?.('retire failed', { product_id: o.product_id, error: String(e).slice(0, 200) }));
    const recorded = await this.record(o, 'change', `Change ${version}`, `Change from ${live.version} to ${version}.`, {
      [`policy/${version}.json`]: JSON.stringify(policy, null, 2),
      [`changes/${version}.md`]: `# Change ${version}\n\n## Request\n\n${o.request_text ?? ''}\n\n## Policy diff (${source})\n\n\`\`\`json\n${JSON.stringify(diff, null, 2)}\n\`\`\`\n`,
    });

    const release: Release = { product_id: o.product_id, version, repo_url: this.repoUrl(recorded), ...this.sha(recorded), notes: `${policy.version === current.version ? "config" : "policy v" + policy.version}: ${JSON.stringify(diff)}`.slice(0, 1800) };
    if (!this.d.store.get(o.order_id)?.release) {
      await this.retry(() => world.call("report_change_live", { order_id: o.order_id, version, ...this.sha(recorded), ...(this.publicUrls(o.product_id).endpoints ? { endpoints: this.publicUrls(o.product_id).endpoints } : {}) }));
      this.d.store.setState(o.order_id, "deploying", { release });
    }
    this.d.store.setState(o.order_id, 'live', { stage: 'live', note: `version ${version} live; ${live.version} draining` });
    await retired;
  }
}

/** The persona's reply text from an ask_person answer, whatever its wrapping. */
function answerText(a: unknown): string {
  if (typeof a === 'string') return a;
  const o = a as { reply?: unknown; answer?: unknown; data?: { reply?: unknown; answer?: unknown } } | undefined;
  const t = o?.data?.reply ?? o?.data?.answer ?? o?.reply ?? o?.answer;
  return typeof t === 'string' ? t : JSON.stringify(a);
}
