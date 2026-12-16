import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Decision } from './rules.ts';
import type { Order } from './port.ts';

export type DeskResult = { status: 'handled' | 'deferred' | 'rejected'; summary: string };
export type PendingApproval = { approvalId: string; ticketId: string; orderId: string; lineId: string; customerEmail?: string; customerId?: string; decision: Decision };
/** What the desk decided for a ticket, saved before the first world write so a re-delivery repeats it. */
export type TicketPlan = { order: Order; lineId: string; decision: Decision };

/**
 * Desk state in one SQLite file shared by every version of the product, so an approval
 * requested by the old version is finished by the new one after a switch.
 */
export class DeskState {
  private db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS ticket_outcomes (ticket_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_approvals (approval_id TEXT PRIMARY KEY, pending_json TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen_events (event_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approval_results (approval_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ticket_plans (ticket_id TEXT PRIMARY KEY, plan_json TEXT NOT NULL, at TEXT NOT NULL);
    `);
  }

  private get<T>(sql: string, id: string): T | undefined {
    const r = this.db.prepare(sql).get(id) as { j: string } | undefined;
    return r ? (JSON.parse(r.j) as T) : undefined;
  }
  private put(sql: string, id: string, v: unknown): void {
    this.db.prepare(sql).run(id, JSON.stringify(v), new Date().toISOString());
  }

  ticketOutcome(ticketId: string) {
    return this.get<DeskResult>('SELECT result_json AS j FROM ticket_outcomes WHERE ticket_id = ?', ticketId);
  }
  ticketOutcomes(): DeskResult[] {
    return (this.db.prepare('SELECT result_json AS j FROM ticket_outcomes').all() as { j: string }[]).map((r) => JSON.parse(r.j) as DeskResult);
  }
  saveTicketOutcome(ticketId: string, r: DeskResult) {
    this.put('INSERT OR IGNORE INTO ticket_outcomes VALUES (?, ?, ?)', ticketId, r);
  }
  ticketPlan(ticketId: string) {
    return this.get<TicketPlan>('SELECT plan_json AS j FROM ticket_plans WHERE ticket_id = ?', ticketId);
  }
  saveTicketPlan(ticketId: string, p: TicketPlan) {
    this.put('INSERT OR IGNORE INTO ticket_plans VALUES (?, ?, ?)', ticketId, p);
  }
  pending(approvalId: string) {
    return this.get<PendingApproval>('SELECT pending_json AS j FROM pending_approvals WHERE approval_id = ?', approvalId);
  }
  savePending(p: PendingApproval) {
    this.put('INSERT OR REPLACE INTO pending_approvals VALUES (?, ?, ?)', p.approvalId, p);
  }
  /** The final result for an approval: the first decision acted on wins over every later one. */
  approvalResult(approvalId: string) {
    return this.get<DeskResult>('SELECT result_json AS j FROM approval_results WHERE approval_id = ?', approvalId);
  }
  saveApprovalResult(approvalId: string, r: DeskResult) {
    this.put('INSERT OR IGNORE INTO approval_results VALUES (?, ?, ?)', approvalId, r);
  }
  event(eventId: string) {
    return this.get<DeskResult>('SELECT result_json AS j FROM seen_events WHERE event_id = ?', eventId);
  }
  saveEvent(eventId: string, r: DeskResult) {
    this.put('INSERT OR IGNORE INTO seen_events VALUES (?, ?, ?)', eventId, r);
  }
}
