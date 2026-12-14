import type { Db } from '../db.ts';

export type LiveVersion = { version: string; port: number };

export type RegistryOptions = {
  /** Called once an old version has drained after a switch (stop its process). */
  onRetire?: (productId: string, version: string) => Promise<void>;
  /** Longest wait for in-flight requests on the old version before retiring it anyway. */
  drainMs?: number;
};

/**
 * Which version of each product is live, and how many requests each version is serving.
 * The live pointer is read synchronously by the traffic channel, so a switch is atomic
 * between two deliveries: each request goes to exactly one version.
 */
export class Registry {
  private liveMap = new Map<string, LiveVersion>();
  private inflight = new Map<string, number>();
  private drained = new Map<string, Array<() => void>>();

  constructor(private db: Db, private o: RegistryOptions = {}) {}

  live(productId: string): LiveVersion | undefined {
    return this.liveMap.get(productId);
  }

  setLive(productId: string, version: string, port: number): void {
    this.liveMap.set(productId, { version, port });
    const t = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO versions (product_id, version, port, state, updated_at) VALUES (?, ?, ?, 'live', ?)
         ON CONFLICT (product_id, version) DO UPDATE SET port = excluded.port, state = 'live', updated_at = excluded.updated_at`,
      )
      .run(productId, version, port, t);
    this.db.prepare('UPDATE products SET live_version = ? WHERE product_id = ?').run(version, productId);
  }

  begin(productId: string, version: string): void {
    const k = `${productId}@${version}`;
    this.inflight.set(k, (this.inflight.get(k) ?? 0) + 1);
  }

  end(productId: string, version: string): void {
    const k = `${productId}@${version}`;
    const n = Math.max(0, (this.inflight.get(k) ?? 1) - 1);
    this.inflight.set(k, n);
    if (n === 0) for (const done of this.drained.get(k)?.splice(0) ?? []) done();
  }

  inFlight(productId: string, version: string): number {
    return this.inflight.get(`${productId}@${version}`) ?? 0;
  }

  /** Point traffic at the new version now; retire the old one once it has drained (or after drainMs). */
  async switchLive(productId: string, version: string, port: number): Promise<void> {
    const old = this.liveMap.get(productId);
    this.setLive(productId, version, port); // synchronous: the next delivery already goes to the new version
    if (!old || old.version === version) return;
    const k = `${productId}@${old.version}`;
    if (this.inFlight(productId, old.version) > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.o.drainMs ?? 30_000);
        const list = this.drained.get(k) ?? [];
        list.push(() => {
          clearTimeout(timer);
          resolve();
        });
        this.drained.set(k, list);
      });
    }
    this.db
      .prepare("UPDATE versions SET state = 'retired', updated_at = ? WHERE product_id = ? AND version = ?")
      .run(new Date().toISOString(), productId, old.version);
    await this.o.onRetire?.(productId, old.version);
  }
}
