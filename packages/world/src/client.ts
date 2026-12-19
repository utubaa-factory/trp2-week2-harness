import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export type ToolSpec = { name: string; description?: string; inputSchema?: { properties?: Record<string, { type?: string; enum?: string[] }>; required?: string[] } };

export interface WorldClient {
  call<T = unknown>(tool: string, args: Record<string, unknown>): Promise<T>;
  /** The tools the world offers, with input schemas (MCP tools/list). */
  tools?(): Promise<ToolSpec[]>;
}

export class WorldError extends Error {
  readonly status?: number;
  readonly retriable: boolean;
  constructor(message: string, o: { retriable: boolean; status?: number }) {
    super(message);
    this.name = 'WorldError';
    this.retriable = o.retriable;
    this.status = o.status;
  }
}

const RETRIABLE_TEXT = /\b(429|500|502|503|504)\b|unavailable|timed? ?out|temporar|try again|overloaded/i;

function statusOf(e: unknown): number | undefined {
  const code = (e as { code?: unknown })?.code;
  return typeof code === 'number' && code >= 100 && code < 600 ? code : undefined;
}

/**
 * The Sim Hours world's MCP server, with either the factory token (harness) or the app token (apps).
 * One MCP session per client, opened lazily and reopened after a transport failure.
 */
export class McpWorldClient implements WorldClient {
  private client?: Client;
  private connecting?: Promise<Client>;
  /** Timeouts in a row on the current session with no success between: two means the session is dead, not slow. */
  private timeoutsInARow = 0;

  /** timeoutMs: longest wait for one call (SDK default 60 s); a hang then fails as a retriable error, leaving time to retry. */
  constructor(private mcpUrl: string, private token: string, private o: { timeoutMs?: number } = {}) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const c = new Client({ name: 'trp2-harness', version: '0.1.0' });
      await c.connect(
        new StreamableHTTPClientTransport(new URL(this.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${this.token}` } } }),
      );
      this.client = c;
      return c;
    })().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** connect(), bounded by timeoutMs: a connection that never opens fails as retriable instead of hanging every call. */
  private connectWithin(): Promise<Client> {
    const ms = this.o.timeoutMs;
    if (!ms) return this.connect();
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      this.connect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          this.connecting = undefined; // the next call starts a fresh connection
          reject(new Error('connect timed out'));
        }, ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  async call<T = unknown>(tool: string, args: Record<string, unknown>): Promise<T> {
    let res: Awaited<ReturnType<Client['callTool']>>;
    let used: Client | undefined;
    try {
      used = await this.connectWithin();
      res = await used.callTool({ name: tool, arguments: args }, undefined, this.o.timeoutMs ? { timeout: this.o.timeoutMs } : undefined);
      if (this.client === used) this.timeoutsInARow = 0;
    } catch (e) {
      // One request timeout leaves the session healthy; a second in a row with no success between means the
      // world stopped serving it, so it is dropped and the next call reconnects (Larkspur attempt 2). Any other
      // failure drops only the session this call used: closing a newer one would break the calls running beside
      // it (Larkspur run 01a28da7).
      const timedOut = (e as { code?: unknown })?.code === -32001;
      const dead = timedOut && used && this.client === used && ++this.timeoutsInARow >= 2;
      if ((!timedOut || dead) && used && this.client === used) {
        this.timeoutsInARow = 0;
        this.client = undefined;
        // New calls go to a fresh session at once, but the old one is closed only after the call time limit:
        // closing it now would cut off every call still running on it (Larkspur attempt 3: 176 "Connection closed").
        const old = used;
        const t = setTimeout(() => void old.close().catch(() => undefined), (this.o.timeoutMs ?? 60_000) + 1_000);
        t.unref?.();
      }
      const status = statusOf(e);
      const msg = e instanceof Error ? e.message : String(e);
      throw new WorldError(`${tool}: ${msg}`, { status, retriable: status === undefined || status >= 500 || status === 429 || RETRIABLE_TEXT.test(msg) });
    }
    const text = (Array.isArray(res.content) ? res.content : [])
      .flatMap((b: { type: string; text?: string }) => (b.type === 'text' && b.text ? [b.text] : []))
      .join('\n');
    if (res.isError) {
      const m = text.match(/\b(429|5\d\d)\b/);
      throw new WorldError(`${tool}: ${text}`, { retriable: RETRIABLE_TEXT.test(text), status: m ? Number(m[1]) : undefined });
    }
    let out: unknown;
    if (res.structuredContent !== undefined) out = res.structuredContent;
    else {
      try {
        out = JSON.parse(text);
      } catch {
        out = text;
      }
    }
    return unwrapWorldAnswer(tool, out) as T;
  }

  async tools(): Promise<ToolSpec[]> {
    const c = await this.connect();
    const all: ToolSpec[] = [];
    let cursor: string | undefined;
    do {
      const page = await c.listTools(cursor ? { cursor } : undefined);
      all.push(...(page.tools as ToolSpec[]));
      cursor = page.nextCursor;
    } while (cursor);
    return all;
  }

  async close(): Promise<void> {
    await this.client?.close().catch(() => undefined);
    this.client = undefined;
  }
}

export type RetryOptions = { deadlineAt: number; baseMs?: number; maxMs?: number; marginMs?: number };

/**
 * Retries only retriable WorldErrors, with exponential backoff and jitter,
 * and never sleeps past `deadlineAt - marginMs` (default 2 s).
 */
export async function withRetry<T>(fn: () => Promise<T>, o: RetryOptions): Promise<T> {
  const base = o.baseMs ?? 300;
  const max = o.maxMs ?? 4000;
  const margin = o.marginMs ?? 2000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof WorldError) || !e.retriable) throw e;
      const delay = Math.min(max, base * 2 ** attempt) * (0.5 + Math.random() / 2);
      if (Date.now() + delay > o.deadlineAt - margin) throw e;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

const RETRIABLE_CODE = /rate_limit|unavailable|timeout|internal|busy|try_again/i;

/** Keys a failure answer may carry besides its error; any other key means real data came back. */
const FAILURE_KEYS = new Set(['error', 'status', 'message', 'code', 'retry_after', 'detail', 'details', 'request_id', 'trace_id', 'timestamp', 'hint', 'type']);

/** Throws when an answer is a failure: a string `error` with a 4xx/5xx status, or with nothing but failure metadata. */
function failIfError(tool: string, r: Record<string, unknown>): void {
  if (typeof r.error !== 'string' || !r.error) return;
  const status = typeof r.status === 'number' ? r.status : undefined;
  if (!((status !== undefined && status >= 400) || Object.keys(r).every((k) => FAILURE_KEYS.has(k)))) return;
  const code = r.error;
  throw new WorldError(`${tool}: ${code}${r.message ? `: ${String(r.message)}` : ''}`, {
    status,
    retriable: (status !== undefined && (status >= 500 || status === 429)) || RETRIABLE_CODE.test(code),
  });
}

/**
 * The world wraps every answer: { ok, data: { status, replayed, response, tool }, error, grade }.
 * Returns `response`. ok:false, or data.status "error", is a failure (WorldError), even without isError.
 * Answers without that envelope pass through unchanged.
 */
export function unwrapWorldAnswer(tool: string, out: unknown): unknown {
  if (!out || typeof out !== 'object') return out;
  const env = out as { ok?: unknown; data?: unknown; error?: { code?: string; message?: string } | string | null };
  if (env.ok === false) {
    const code = typeof env.error === 'string' ? env.error : (env.error?.code ?? 'error');
    const message = typeof env.error === 'object' && env.error ? (env.error.message ?? '') : '';
    throw new WorldError(`${tool}: ${code}: ${message}`, { retriable: RETRIABLE_CODE.test(code) });
  }
  // Halden-style failure: a bare { error, status } (e.g. { error: "service_unavailable", status: 503 }).
  const bare = out as Record<string, unknown>;
  if (!('ok' in bare)) failIfError(tool, bare);
  const data = env.data as { status?: unknown; response?: unknown } | undefined;
  if (env.ok === true && data && typeof data === 'object' && 'response' in data) {
    if (data.status === 'error') {
      const r = data.response as { error?: unknown; code?: unknown; message?: unknown } | undefined;
      const code = String(r?.error ?? r?.code ?? 'error');
      throw new WorldError(`${tool}: ${code}${r?.message ? `: ${String(r.message)}` : ''}`, { retriable: RETRIABLE_CODE.test(code) });
    }
    if (data.response && typeof data.response === 'object') failIfError(tool, data.response as Record<string, unknown>);
    return data.response;
  }
  return out;
}
