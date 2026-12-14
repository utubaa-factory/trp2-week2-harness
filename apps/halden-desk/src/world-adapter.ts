import { WorldError, type WorldClient } from '@trp2/world';
import type { Cents } from './money.ts';
import type { OrderLine } from './rules.ts';
import type { DeskWorld, Order, Ticket, TicketStatus } from './port.ts';

/*
 * DeskWorld over the Sim Hours world MCP tools (names from the brief's contract table).
 * PROVISIONAL: argument and answer shapes are best guesses until the contract-check captures
 * (packages/world/fixtures/SHAPES.md). Readers accept several spellings so one wrong guess
 * does not cost a delivery; writers send the brief's snake_case names.
 */

type Obj = Record<string, unknown>;

function pick(o: unknown, ...keys: string[]): unknown {
  if (!o || typeof o !== 'object') return undefined;
  for (const k of keys) {
    const path = k.split('.');
    let v: unknown = o;
    for (const p of path) v = v && typeof v === 'object' ? (v as Obj)[p] : undefined;
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function str(o: unknown, ...keys: string[]): string | undefined {
  const v = pick(o, ...keys);
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
}

function bool(o: unknown, ...keys: string[]): boolean {
  const v = pick(o, ...keys);
  return v === true || v === 'true' || v === 'yes';
}

/** Money: keys containing "cents" are integer cents; any other money key is dollars. */
export function toCents(o: unknown, keys: string[]): Cents {
  for (const k of keys) {
    const v = pick(o, k);
    if (v === undefined) continue;
    const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''));
    if (!Number.isFinite(n)) continue;
    return k.includes('cents') ? Math.round(n) : Math.round(n * 100);
  }
  return 0;
}

/** Unwrap { order: {...} } / { ticket: {...} } / { data: {...} } envelopes. */
function unwrap(v: unknown, key: string): unknown {
  return pick(v, key, 'data', 'result') ?? v;
}

function asArray(v: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(v)) return v;
  const inner = pick(v, ...keys);
  return Array.isArray(inner) ? inner : [];
}

function normalizeLine(l: unknown): OrderLine {
  const parts = asArray(pick(l, 'kit.parts', 'parts', 'kit_parts', 'components') ?? [], 'parts');
  return {
    lineId: str(l, 'line_id', 'lineId', 'id', 'sku') ?? '',
    name: str(l, 'name', 'product_name', 'title', 'sku') ?? '',
    paidCents: toCents(l, ['paid_cents', 'price_paid_cents', 'amount_paid_cents', 'price_cents', 'paid', 'price_paid', 'amount_paid', 'price']),
    finalSale: bool(l, 'final_sale', 'finalSale', 'is_final_sale'),
    refundedCents: toCents(l, ['refunded_cents', 'refunded_amount_cents', 'refunded', 'refunded_amount']),
    ...(parts.length
      ? {
          kit: {
            parts: parts.map((p) => ({
              partId: str(p, 'part_id', 'partId', 'id', 'sku') ?? '',
              name: str(p, 'name', 'title') ?? '',
              listCents: toCents(p, ['list_price_cents', 'list_cents', 'price_cents', 'list_price', 'price']),
            })),
          },
        }
      : {}),
  };
}

export function normalizeOrder(raw: unknown): Order {
  const o = unwrap(raw, 'order');
  const dispute = pick(o, 'open_dispute', 'dispute', 'has_open_dispute');
  const disputeStatus = str(dispute, 'status');
  return {
    orderId: str(o, 'order_id', 'orderId', 'order_number', 'number', 'id') ?? '',
    deliveredOn: (str(o, 'delivered_on', 'delivered_at', 'delivery_date', 'deliveredOn') ?? '').slice(0, 10),
    isGift: bool(o, 'is_gift', 'gift', 'isGift'),
    shippingFeeCents: toCents(o, ['shipping_fee_cents', 'shipping_cents', 'shipping_paid_cents', 'shipping_fee', 'shipping', 'shipping_paid']),
    openDispute: dispute === true || dispute === 'open' || disputeStatus === 'open',
    customerEmail: str(o, 'customer_email', 'email', 'customer.email', 'buyer_email'),
    lines: asArray(pick(o, 'lines', 'items', 'line_items') ?? []).map(normalizeLine),
  };
}

function notFound(e: unknown): boolean {
  return e instanceof WorldError && !e.retriable && (e.status === 404 || /not found|no such|unknown order/i.test(e.message));
}

const dollars = (c: Cents) => Math.round(c) / 100;

export class McpDeskWorld implements DeskWorld {
  constructor(private c: WorldClient) {}

  async getTicket(ticketId: string): Promise<Ticket> {
    const t = unwrap(await this.c.call('helpdesk_get_ticket', { ticket_id: ticketId }), 'ticket');
    const messages = asArray(pick(t, 'messages', 'comments') ?? []);
    const text =
      str(t, 'body', 'description', 'text', 'message') ??
      messages.map((m) => str(m, 'body', 'text', 'message') ?? '').filter(Boolean).join('\n\n');
    const customerEmail = str(t, 'requester.email', 'customer.email', 'requester_email', 'customer_email', 'email', 'from');
    return { ticketId: str(t, 'ticket_id', 'id') ?? ticketId, text, ...(customerEmail ? { customerEmail } : {}) };
  }

  async getOrder(orderNumber: string): Promise<Order | undefined> {
    try {
      const o = normalizeOrder(await this.c.call('payments_get_order', { order_id: orderNumber }));
      return o.orderId ? o : undefined;
    } catch (e) {
      if (notFound(e)) return undefined;
      throw e;
    }
  }

  async findOrdersByEmail(email: string): Promise<Order[]> {
    const r = await this.c.call('payments_find_orders', { email });
    return asArray(r, 'orders', 'results', 'data').map(normalizeOrder).filter((o) => o.orderId);
  }

  async customerReturns(email: string, days: number): Promise<number> {
    const r = await this.c.call('helpdesk_customer_returns', { email, days });
    if (typeof r === 'number') return r;
    const n = pick(r, 'count', 'total', 'returns_count');
    if (typeof n === 'number') return n;
    return asArray(r, 'returns', 'results').length;
  }

  async reply(ticketId: string, text: string, key: string): Promise<void> {
    await this.c.call('helpdesk_reply', { ticket_id: ticketId, body: text, idempotency_key: key });
  }

  async note(ticketId: string, text: string, key: string): Promise<void> {
    await this.c.call('helpdesk_note', { ticket_id: ticketId, body: text, idempotency_key: key });
  }

  async setStatus(ticketId: string, status: TicketStatus, key: string): Promise<void> {
    await this.c.call('helpdesk_set_status', { ticket_id: ticketId, status, idempotency_key: key });
  }

  async refund(o: { orderId: string; lineId: string; amountCents: Cents; key: string }): Promise<void> {
    await this.c.call('payments_refund', { order_id: o.orderId, line_id: o.lineId, amount_cents: o.amountCents, amount: dollars(o.amountCents), idempotency_key: o.key });
  }

  async credit(o: { orderId: string; customerEmail?: string; amountCents: Cents; key: string }): Promise<void> {
    await this.c.call('payments_credit', {
      order_id: o.orderId,
      ...(o.customerEmail ? { email: o.customerEmail } : {}),
      amount_cents: o.amountCents,
      amount: dollars(o.amountCents),
      idempotency_key: o.key,
    });
  }

  async replacement(o: { orderId: string; lineId: string; key: string }): Promise<boolean> {
    try {
      const r = await this.c.call('payments_replacement', { order_id: o.orderId, line_id: o.lineId, idempotency_key: o.key });
      const outOfStock = pick(r, 'ok') === false || /out.?of.?stock/i.test(JSON.stringify(r ?? ''));
      return !outOfStock;
    } catch (e) {
      if (e instanceof WorldError && !e.retriable && /out.?of.?stock|unavailable item|no stock/i.test(e.message)) return false;
      throw e;
    }
  }

  async label(o: { orderId: string; lineId: string; free: boolean; key: string }): Promise<void> {
    await this.c.call('payments_label', { order_id: o.orderId, line_id: o.lineId, free: o.free, idempotency_key: o.key });
  }

  async requestApproval(o: { channel: string; amountCents: Cents; summary: string; key: string }): Promise<string> {
    const r = await this.c.call('teamchat_request_approval', {
      channel: o.channel,
      amount_cents: o.amountCents,
      amount: dollars(o.amountCents),
      summary: o.summary,
      idempotency_key: o.key,
    });
    const id = str(r, 'approval_id', 'approvalId', 'id', 'approval.id');
    if (!id) throw new WorldError(`teamchat_request_approval returned no approval id: ${JSON.stringify(r).slice(0, 200)}`, { retriable: false });
    return id;
  }
}
