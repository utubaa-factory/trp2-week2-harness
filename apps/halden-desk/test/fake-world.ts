import { WorldError } from '@trp2/world';
import type { DeskWorld, Order, Ticket, TicketStatus } from '../src/port.ts';

export type Effect = { op: string; key: string; [k: string]: unknown };

/** In-memory world for desk tests: idempotent on keys, refuses over-refunds, can fail calls with 503. */
export class FakeDeskWorld implements DeskWorld {
  tickets = new Map<string, Ticket>();
  orders = new Map<string, Order>();
  returns = new Map<string, number>();
  outOfStock = new Set<string>();
  effects: Effect[] = [];
  statuses = new Map<string, TicketStatus>();
  private byKey = new Map<string, unknown>();
  private failures = new Map<string, number>();
  private approvalSeq = 0;

  failNext(op: string, n: number): void {
    this.failures.set(op, n);
  }

  private maybeFail(op: string): void {
    const n = this.failures.get(op) ?? 0;
    if (n > 0) {
      this.failures.set(op, n - 1);
      throw new WorldError(`${op}: 503 Service Unavailable`, { retriable: true, status: 503 });
    }
  }

  private once<T>(op: string, key: string, data: Record<string, unknown>, run: () => T): T {
    this.maybeFail(op);
    if (this.byKey.has(key)) return this.byKey.get(key) as T;
    const result = run();
    this.byKey.set(key, result);
    this.effects.push({ op, key, ...data });
    return result;
  }

  money(): Effect[] {
    return this.effects.filter((e) => e.op === 'refund' || e.op === 'credit');
  }

  blankReads = 0;
  async getTicket(id: string): Promise<Ticket> {
    this.maybeFail('getTicket');
    const t = this.tickets.get(id);
    if (!t) throw new WorldError(`no ticket ${id}`, { retriable: false });
    if (this.blankReads > 0) { this.blankReads--; return { ...t, text: '' }; }
    return t;
  }
  async getOrder(n: string) {
    this.maybeFail('getOrder');
    return this.orders.get(n);
  }
  async findOrdersByEmail(email: string) {
    return [...this.orders.values()].filter((o) => o.customerEmail === email);
  }
  returnsRefused = false;
  async customerReturns(email: string) {
    if (this.returnsRefused) throw new WorldError('helpdesk_customer_returns: invalid_input', { retriable: false, status: 400 });
    return this.returns.get(email) ?? 0;
  }
  async reply(ticketId: string, text: string, key: string) {
    this.once('reply', key, { ticketId, text }, () => undefined);
  }
  async note(ticketId: string, text: string, key: string) {
    this.once('note', key, { ticketId, text }, () => undefined);
  }
  async setStatus(ticketId: string, status: TicketStatus, key: string) {
    this.once('setStatus', key, { ticketId, status }, () => void this.statuses.set(ticketId, status));
  }
  async refund(o: { orderId: string; lineId: string; amountCents: number; key: string }) {
    const order = [...this.orders.values()].find((x) => x.orderId === o.orderId);
    const line = order?.lines.find((l) => l.lineId === o.lineId);
    this.once('refund', o.key, o, () => {
      // payments_refund refuses more than the line's remaining paid amount (+ shipping fee allowance).
      const limit = (line?.paidCents ?? 0) - (line?.refundedCents ?? 0) + (order?.shippingFeeCents ?? 0);
      if (o.amountCents > limit) throw new WorldError('refund exceeds remaining paid amount', { retriable: false });
      if (line) line.refundedCents += o.amountCents;
    });
  }
  async credit(o: { orderId: string; lineId?: string; customerId?: string; customerEmail?: string; amountCents: number; key: string }) {
    this.once('credit', o.key, o, () => undefined);
  }
  async replacement(o: { orderId: string; lineId: string; key: string }) {
    return this.once('replacement', o.key, o, () => !this.outOfStock.has(o.lineId));
  }
  async label(o: { orderId: string; lineId: string; free: boolean; key: string }) {
    this.once('label', o.key, o, () => undefined);
  }
  async requestApproval(o: { channel: string; amountCents: number; summary: string; key: string }) {
    return this.once('requestApproval', o.key, o, () => `appr-${++this.approvalSeq}`);
  }

  /** What teamchat_get_approval answers per approval id; absent = the world cannot say. */
  approvalStatus = new Map<string, 'approved' | 'rejected' | 'pending'>();
  async getApproval(id: string) {
    this.maybeFail('getApproval');
    return this.approvalStatus.get(id);
  }

  async post(channel: string, text: string, key: string) {
    this.once("post", key, { channel, text }, () => undefined);
  }
}
