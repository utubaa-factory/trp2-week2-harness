import { join } from 'node:path';
import type { Db } from '../db.ts';
import type { Registry } from '../deploy/registry.ts';
import type { DeliverIn, DeliverOut, DeliverStatus } from '../frontdoor/tools.ts';
import { appendJsonl } from '../records/jsonl.ts';

export type ChannelOptions = {
  recordsDir: string;
  /** The scenario's per-delivery deadline (Halden: 120 s; contract default 60 s). */
  deadlineMs: number;
  /** Cloudflare ends proxied requests at 100 s, so never hold a delivery longer than this. */
  guardCapMs: number;
  /** Run id for the deliveries log when the call does not carry one. */
  runIdOf?: (productId: string) => string | undefined;
};

type AppAnswer = { status: DeliverStatus; summary: string };

/**
 * The traffic channel: Sim Hours → front door → the product's live version.
 * Exactly once per (product_id, request_id): a stored result is replayed, a duplicate in flight joins
 * the first call, and the live pointer is read once, before any await, so a switch never splits a request.
 */
export class TrafficChannel {
  private inflight = new Map<string, Promise<DeliverOut>>();

  constructor(private db: Db, private registry: Registry, private o: ChannelOptions) {}

  guardMs(): number {
    return Math.max(1000, Math.min(this.o.deadlineMs - 10_000, this.o.guardCapMs));
  }

  deliver(i: DeliverIn): Promise<DeliverOut> {
    const key = `${i.product_id}\u0000${i.request_id}`;
    const stored = this.db
      .prepare('SELECT result_json FROM deliveries WHERE product_id = ? AND request_id = ?')
      .get(i.product_id, i.request_id) as { result_json: string } | undefined;
    if (stored) return Promise.resolve(JSON.parse(stored.result_json) as DeliverOut);

    const joined = this.inflight.get(key);
    if (joined) return joined;

    const live = this.registry.live(i.product_id); // read once, synchronously
    if (!live) {
      return Promise.resolve({ request_id: i.request_id, status: 'rejected', served_by_version: 'none', summary: 'no live version of this product yet' });
    }

    const p = this.forward(i, live.version, live.port).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async forward(i: DeliverIn, version: string, port: number): Promise<DeliverOut> {
    const received = Date.now();
    this.registry.begin(i.product_id, version);
    let answer: AppAnswer;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/deliver`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ request_id: i.request_id, kind: i.kind, virtual_now: i.virtual_now, payload: i.payload }),
        signal: AbortSignal.timeout(this.guardMs()),
      });
      if (!res.ok) throw new Error(`app ${version} answered HTTP ${res.status}`);
      answer = (await res.json()) as AppAnswer;
    } catch (e) {
      if ((e as Error)?.name === 'TimeoutError') {
        // The app keeps working; its own idempotency keeps any later side effects single.
        answer = { status: 'deferred', summary: 'accepted; still processing' };
      } else {
        // Not stored: Sim Hours retries the same request_id once, and that retry can succeed.
        // Still recorded, so deliveries/ shows every attempt, including the ones that failed.
        const runId = (i as { run_id?: string }).run_id ?? this.o.runIdOf?.(i.product_id) ?? 'unknown-run';
        appendJsonl(join(this.o.recordsDir, 'deliveries', `${runId}.jsonl`), {
          request_id: i.request_id,
          product_id: i.product_id,
          kind: i.kind,
          version,
          status: 'error',
          error: [String(e), (e as { cause?: unknown })?.cause].filter(Boolean).map(String).join(': ').slice(0, 300),
          virtual_now: i.virtual_now,
          received_at: new Date(received).toISOString(),
          latency_ms: Date.now() - received,
        });
        throw e;
      }
    } finally {
      this.registry.end(i.product_id, version);
    }

    const out: DeliverOut = { request_id: i.request_id, status: answer.status, served_by_version: version, summary: answer.summary };
    this.db
      .prepare(
        `INSERT OR IGNORE INTO deliveries (product_id, request_id, kind, served_by_version, status, result_json, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(i.product_id, i.request_id, i.kind, version, out.status, JSON.stringify(out), new Date(received).toISOString());
    const runId = (i as { run_id?: string }).run_id ?? this.o.runIdOf?.(i.product_id) ?? 'unknown-run';
    appendJsonl(join(this.o.recordsDir, 'deliveries', `${runId}.jsonl`), {
      request_id: i.request_id,
      product_id: i.product_id,
      kind: i.kind,
      version,
      status: out.status,
      virtual_now: i.virtual_now,
      received_at: new Date(received).toISOString(),
      latency_ms: Date.now() - received,
    });
    return out;
  }
}
