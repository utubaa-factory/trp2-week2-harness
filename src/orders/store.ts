import { createHash } from 'node:crypto';
import type { Db } from '../db.ts';
import type { OrderState, OrderStatusOut, Release, SubmitOrderIn, SubmitOrderOut } from '../frontdoor/tools.ts';

export type OrderRow = SubmitOrderIn & { product_id: string; state: OrderState; stage: string; note: string; release?: Release };

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'product';
}

const now = () => new Date().toISOString();

/** Durable orders and products. `submit` is idempotent on order_id: the first answer is the answer. */
export class OrderStore {
  constructor(private db: Db) {}

  submit(o: SubmitOrderIn): { created: boolean; out: SubmitOrderOut } {
    const existing = this.db.prepare('SELECT out_json, run_id FROM orders WHERE order_id = ?').get(o.order_id) as { out_json: string; run_id: string | null } | undefined;
    if (existing && o.run_id && existing.run_id && existing.run_id !== o.run_id) {
      // Order ids are unique within a run only: a later run reusing one is a new order. Keep the old row aside.
      const aside = `${o.order_id}@${existing.run_id}`;
      this.db.exec('BEGIN');
      try {
        const cols = (this.db.prepare('PRAGMA table_info(orders)').all() as { name: string }[]).map((c) => c.name).filter((c) => c !== 'order_id');
        this.db.prepare(`INSERT INTO orders (order_id, ${cols.join(', ')}) SELECT ?, ${cols.join(', ')} FROM orders WHERE order_id = ?`).run(aside, o.order_id);
        this.db.prepare('UPDATE products SET first_order = ? WHERE first_order = ?').run(aside, o.order_id);
        this.db.prepare('DELETE FROM orders WHERE order_id = ?').run(o.order_id);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    } else if (existing) return { created: false, out: JSON.parse(existing.out_json) as SubmitOrderOut };

    let out: SubmitOrderOut;
    let state: OrderState = 'queued';
    let productId: string;
    if (o.kind === 'change') {
      productId = o.product_id ?? '';
      const known = productId && this.product(productId);
      out = known
        ? { accepted: true, product_id: productId, message: 'change order accepted; building in the background' }
        : { accepted: false, product_id: productId, message: productId ? `unknown product_id ${productId}` : 'change order needs product_id' };
      if (!known) state = 'failed';
    } else {
      productId = o.product_id ?? `${slug(o.client_name ?? 'product')}-${createHash('sha256').update(o.run_id ? `${o.run_id}\u0000${o.order_id}` : o.order_id).digest('hex').slice(0, 6)}`;
      out = { accepted: true, product_id: productId, message: 'order accepted; discovery and build run in the background' };
    }

    const t = now();
    this.db
      .prepare(
        `INSERT INTO orders (order_id, run_id, kind, product_id, input_json, out_json, state, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(o.order_id, o.run_id ?? null, o.kind, productId, JSON.stringify(o), JSON.stringify(out), state, out.accepted ? '' : out.message, t, t);
    if (o.kind === 'new_product') {
      this.db
        .prepare('INSERT OR IGNORE INTO products (product_id, client_name, first_order, created_at) VALUES (?, ?, ?, ?)')
        .run(productId, o.client_name ?? productId, o.order_id, t);
    }
    return { created: true, out };
  }

  get(orderId: string): OrderRow | undefined {
    const r = this.db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId) as Record<string, string | null> | undefined;
    if (!r) return undefined;
    return {
      ...(JSON.parse(r.input_json!) as SubmitOrderIn),
      product_id: r.product_id!,
      state: r.state as OrderState,
      stage: r.stage ?? '',
      note: r.note ?? '',
      ...(r.release_json ? { release: JSON.parse(r.release_json) as Release } : {}),
    };
  }

  status(orderId: string): OrderStatusOut {
    const r = this.get(orderId);
    if (!r) return { state: 'failed', stage: '', note: `unknown order_id ${orderId}` };
    return { state: r.state, stage: r.stage, note: r.note, ...(r.release ? { release: r.release } : {}) };
  }

  setState(orderId: string, state: OrderState, o: { stage?: string; note?: string; release?: Release } = {}): void {
    this.db
      .prepare(
        `UPDATE orders SET state = ?, stage = COALESCE(?, stage), note = COALESCE(?, note),
         release_json = COALESCE(?, release_json), updated_at = ? WHERE order_id = ?`,
      )
      .run(state, o.stage ?? null, o.note ?? null, o.release ? JSON.stringify(o.release) : null, now(), orderId);
  }

  product(productId: string): { product_id: string; client_name: string; first_order: string; live_version: string | null } | undefined {
    return this.db.prepare('SELECT product_id, client_name, first_order, live_version FROM products WHERE product_id = ?').get(productId) as
      | { product_id: string; client_name: string; first_order: string; live_version: string | null }
      | undefined;
  }

  /** The product's most recent order that carried world credentials (tokens may be refreshed per order). */
  latestWithWorld(productId: string): OrderRow | undefined {
    const rows = this.db
      .prepare('SELECT order_id FROM orders WHERE product_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(productId) as Array<{ order_id: string }>;
    for (const r of rows) {
      const o = this.get(r.order_id);
      if (o?.world) return o;
    }
    return undefined;
  }

  /** Run id for the deliveries log: the product's latest order's run. */
  runIdOf(productId: string): string | undefined {
    const r = this.db
      .prepare('SELECT run_id FROM orders WHERE product_id = ? AND run_id IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(productId) as { run_id: string } | undefined;
    return r?.run_id;
  }

  /** Products with a live version (restarted after a container restart). */
  liveProducts(): Array<{ product_id: string; live_version: string }> {
    return this.db.prepare('SELECT product_id, live_version FROM products WHERE live_version IS NOT NULL').all() as Array<{
      product_id: string;
      live_version: string;
    }>;
  }

  /** Orders the runner has not finished (used to resume after a restart). */
  unfinished(): string[] {
    return (
      this.db.prepare("SELECT order_id FROM orders WHERE state NOT IN ('live','failed') ORDER BY created_at").all() as Array<{ order_id: string }>
    ).map((r) => r.order_id);
  }
}
