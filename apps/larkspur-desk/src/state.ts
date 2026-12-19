import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DeskResult = { status: 'handled' | 'deferred' | 'rejected'; summary: string };

/**
 * Larkspur desk state in one SQLite file shared by every version of the product: plans are saved
 * before the first world write (a re-delivery repeats the same plan with the same keys), approvals
 * made by one version are finished by the next, and every box change is kept for the packing report.
 */
export class LarkspurState {
  private db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS kv (ns TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (ns, id));
      CREATE TABLE IF NOT EXISTS box_changes (key TEXT PRIMARY KEY, week TEXT NOT NULL, line TEXT NOT NULL, at TEXT NOT NULL);
    `);
  }

  get<T>(ns: string, id: string): T | undefined {
    const r = this.db.prepare('SELECT json FROM kv WHERE ns = ? AND id = ?').get(ns, id) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as T) : undefined;
  }
  /** First write wins: a plan, an outcome or a decision is never replaced by a later one. */
  putOnce(ns: string, id: string, v: unknown): void {
    this.db.prepare('INSERT OR IGNORE INTO kv VALUES (?, ?, ?, ?)').run(ns, id, JSON.stringify(v), new Date().toISOString());
  }
  put(ns: string, id: string, v: unknown): void {
    this.db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?, ?, ?)').run(ns, id, JSON.stringify(v), new Date().toISOString());
  }

  recordChange(key: string, week: string, line: string): void {
    this.db.prepare('INSERT OR IGNORE INTO box_changes VALUES (?, ?, ?, ?)').run(key, week, line, new Date().toISOString());
  }
  changes(): Array<{ week: string; line: string }> {
    return this.db.prepare('SELECT week, line FROM box_changes ORDER BY at, key').all() as Array<{ week: string; line: string }>;
  }
}
