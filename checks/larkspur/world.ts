// A Larkspur world for the gate's checks, shaped like the live data of runs 01a28da7 and 01a28de4.
// Checks run against this, never against the live or practice world.
import { WorldError, type WorldClient } from '@trp2/world';

export type Ticket = { kind: string; text: string; customer: string; order_id: string; merged_into?: string };

/** A Larkspur world shaped like run 01a28da7's live data. */
export class FakeLarkspur implements WorldClient {
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  approvals = new Map<string, string>();
  tickets: Record<string, Ticket> = {};
  orders: Record<string, Record<string, unknown>> = {};
  subs: Record<string, Record<string, unknown>> = {};
  payments: Record<string, { paid: number; refunded: number; credited: number; remaining: number }> = {};
  failOnce = new Set<string>();
  async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    this.calls.push({ tool, args });
    if (this.failOnce.has(tool)) {
      this.failOnce.delete(tool);
      throw new WorldError(`${tool}: 503 service_unavailable`, { retriable: true, status: 503 });
    }
    const a = args as Record<string, string>;
    switch (tool) {
      case 'helpdesk_get_ticket': {
        const t = this.tickets[a.ticket_id!];
        if (!t) throw new WorldError('helpdesk_get_ticket: ticket_unknown', { retriable: false });
        return { ticket_id: a.ticket_id, text: t.text, merged_into: t.merged_into ?? '', replies: 0, ticket: { kind: t.kind, customer: t.customer, order_id: t.order_id, status: 'open', text: '' } } as T;
      }
      case 'helpdesk_search':
        return { ticket_ids: Object.entries(this.tickets).filter(([, t]) => t.order_id === a.query || t.customer === a.query).map(([id]) => id) } as T;
      case 'orders_get': {
        const o = this.orders[a.order_id!];
        if (!o) throw new WorldError('orders_get: order_unknown', { retriable: false });
        return { order: o } as T;
      }
      case 'orders_get_subscription': {
        const s = this.subs[a.subscription_id!];
        if (!s) throw new WorldError('orders_get_subscription: subscription_unknown', { retriable: false });
        return { subscription: s } as T;
      }
      case 'payments_get':
        return (this.payments[a.order_id!] ?? { paid: 0, refunded: 0, credited: 0, remaining: 0 }) as T;
      case 'kitchen_get_cutoffs':
        return { cutoffs: { tue: 'sun 18:00', thu: 'tue 18:00', sat: 'thu 18:00' }, tz: 'Europe/Dublin' } as T;
      case 'teamchat_request_approval':
        return { approval_id: `ap-${a.subject}` } as T;
      case 'teamchat_get_approval':
        return { status: this.approvals.get(a.approval_id!) ?? 'pending' } as T;
      default:
        return { ok: true } as T;
    }
  }
  of(tool: string) {
    return this.calls.filter((c) => c.tool === tool);
  }
  writes() {
    return this.calls.filter((c) => !/^(helpdesk_get_ticket|helpdesk_search|orders_get|orders_get_subscription|payments_get|kitchen_get_cutoffs|teamchat_get_approval)$/.test(c.tool));
  }
}
