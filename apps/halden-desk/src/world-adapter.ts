import { WorldError, type ToolSpec, type WorldClient } from '@trp2/world';
import type { Cents } from './money.ts';
import type { OrderLine } from './rules.ts';
import type { DeskWorld, Order, Ticket, TicketStatus } from './port.ts';

/*
 * DeskWorld over the Sim Hours world MCP tools.
 *
 * Shapes are read from the world itself: each call names the tools that could do the job,
 * the first one the world offers is used, and only the fields its input schema declares are
 * sent (captured schemas: packages/world/fixtures/). A required field we cannot fill refuses
 * the call before it is made. Money is integer minor units, as the world states.
 */

type Obj = Record<string, unknown>;
type Values = Record<string, unknown>;

function pick(o: unknown, ...keys: string[]): unknown {
  if (!o || typeof o !== 'object') return undefined;
  for (const k of keys) {
    let v: unknown = o;
    for (const p of k.split('.')) v = v && typeof v === 'object' ? (v as Obj)[p] : undefined;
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

/** Money: integers are minor units (the world's unit); decimals and "$12.50" strings are major units. */
export function toCents(o: unknown, keys: string[]): Cents {
  for (const k of keys) {
    const v = pick(o, k);
    if (v === undefined) continue;
    if (typeof v === 'number' && Number.isFinite(v)) return Number.isInteger(v) ? v : Math.round(v * 100);
    const s = String(v).trim();
    const n = Number(s.replace(/[$,\s]/g, ''));
    if (!Number.isFinite(n)) continue;
    return s.includes('$') || s.includes('.') ? Math.round(n * 100) : Math.round(n);
  }
  return 0;
}

/** Unwrap the world's { ok, data } envelope and { order: {...} } style wrappers. */
function unwrap(v: unknown, key: string): unknown {
  const d = pick(v, 'data', 'result') ?? v;
  return pick(d, key) ?? d;
}

function asArray(v: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(v)) return v;
  const d = pick(v, 'data', 'result') ?? v;
  if (Array.isArray(d)) return d;
  const inner = pick(d, ...keys);
  return Array.isArray(inner) ? inner : [];
}

function normalizeLine(l: unknown): OrderLine {
  const parts = asArray(pick(l, 'kit.parts', 'parts', 'kit_parts', 'components') ?? [], 'parts');
  const paidCents = toCents(l, ['paid_cents', 'price_paid_cents', 'amount_paid_cents', 'price_cents', 'paid', 'price_paid', 'amount_paid', 'price']);
  // Money already back with the customer: refunds and credits, or what the world says is no longer left, whichever is more.
  const backCents =
    toCents(l, ['refunded_cents', 'refunded_amount_cents', 'refunded', 'refunded_amount']) +
    toCents(l, ['credited_cents', 'credited_amount_cents', 'credited', 'credited_amount']);
  const remaining = pick(l, 'remaining_cents', 'remaining');
  const notLeftCents = typeof remaining === 'number' && remaining >= 0 && remaining <= paidCents ? paidCents - toCents(l, ['remaining_cents', 'remaining']) : 0;
  return {
    lineId: str(l, 'line_id', 'lineId', 'id', 'sku') ?? '',
    name: str(l, 'name', 'product_name', 'title', 'sku') ?? '',
    paidCents,
    finalSale: bool(l, 'final_sale', 'finalSale', 'is_final_sale'),
    refundedCents: Math.max(backCents, notLeftCents),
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

function emailOf(o: unknown): string | undefined {
  const c = pick(o, 'customer');
  if (typeof c === 'string' && c.includes('@')) return c;
  return str(o, 'customer_email', 'email', 'customer.email', 'buyer_email', 'requester.email', 'requester_email', 'from');
}

export function normalizeOrder(raw: unknown): Order {
  const o = unwrap(raw, 'order');
  const dispute = pick(o, 'open_dispute', 'dispute_open', 'dispute', 'has_open_dispute');
  const cust = pick(o, 'customer_id', 'customer.id', 'customer');
  const customerId = typeof cust === 'string' && !cust.includes('@') ? cust : undefined;
  const rawLines = pick(o, 'lines', 'items', 'line_items');
  const lines = rawLines && typeof rawLines === 'object' && !Array.isArray(rawLines) ? Object.values(rawLines) : asArray(rawLines ?? []);
  const disputeStatus = str(dispute, 'status');
  const customerEmail = emailOf(o);
  return {
    orderId: str(o, 'order_id', 'orderId', 'order_number', 'number', 'id') ?? '',
    deliveredOn: (str(o, 'delivered_on', 'delivered_at', 'delivery_date', 'deliveredOn') ?? '').slice(0, 10),
    isGift: bool(o, 'is_gift', 'gift', 'isGift'),
    shippingFeeCents: toCents(o, ['shipping_fee_cents', 'shipping_cents', 'shipping_paid_cents', 'shipping_fee', 'shipping', 'shipping_paid']),
    openDispute: dispute === true || dispute === 'open' || disputeStatus === 'open',
    ...(customerEmail ? { customerEmail } : {}),
    ...(customerId ? { customerId } : {}),
    lines: lines.map(normalizeLine),
  } as Order;
}

function notFound(e: unknown): boolean {
  return e instanceof WorldError && !e.retriable && (e.status === 404 || /not[_ ]found|no[_ ]such|unknown[_ ]order/i.test(e.message));
}

/** Preferred status values, best first; the first one the world's enum allows is sent. */
const STATUS_PREFS: Record<TicketStatus, string[]> = {
  waiting_on_customer: ['waiting_on_customer', 'pending', 'open'],
  with_person: ['with_person', 'escalated', 'assigned', 'open'],
  solved: ['solved', 'closed'],
};

export class McpDeskWorld implements DeskWorld {
  private specs?: Promise<Map<string, ToolSpec>>;

  constructor(private c: WorldClient) {}

  private catalogue(): Promise<Map<string, ToolSpec>> {
    this.specs ??= (this.c.tools ? this.c.tools() : Promise.resolve([] as ToolSpec[]))
      .then((ts) => new Map(ts.map((t) => [t.name, t])))
      .catch((e) => {
        this.specs = undefined; // try again next call
        throw e;
      });
    return this.specs;
  }

  /**
   * Call the first of `names` the world offers with the fields its schema declares.
   * `optional`: answer undefined when the world offers none of them.
   */
  private async invoke(names: string[], values: Values, o: { optional?: boolean; prefs?: Record<string, string[]> } = {}): Promise<unknown> {
    const specs = await this.catalogue();
    const name = specs.size ? names.find((n) => specs.has(n)) : names[0];
    if (!name) {
      if (o.optional) return undefined;
      throw new WorldError(`the world offers none of ${names.join(', ')}`, { retriable: false });
    }
    const schema = specs.get(name)?.inputSchema;
    const props = schema?.properties;
    let args: Values;
    if (!props) {
      args = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
    } else {
      args = {};
      for (const [p, def] of Object.entries(props)) {
        let v = values[p];
        if (v === undefined) continue;
        if (def?.enum) {
          const wanted = o.prefs?.[p] ?? [String(v)];
          const hit = wanted.find((w) => def.enum!.includes(w));
          if (!hit) continue;
          v = hit;
        }
        if (def?.type === 'integer' && typeof v === 'number') v = Math.round(v);
        args[p] = v;
      }
      const missing = (schema?.required ?? []).filter((r) => args[r] === undefined);
      if (missing.length) throw new WorldError(`${name}: cannot fill required ${missing.join(', ')}`, { retriable: false });
    }
    return this.c.call(name, args);
  }

  async getTicket(ticketId: string): Promise<Ticket> {
    const raw = await this.invoke(['helpdesk_get_ticket'], { ticket_id: ticketId });
    const t = unwrap(raw, 'ticket');
    const mergedInto = str(raw, 'merged_into', 'mergedInto', 'data.merged_into') ?? str(t, 'merged_into', 'mergedInto');
    const messages = asArray(pick(t, 'messages', 'comments') ?? []);
    // Contract guide: the customer message is the top-level `text`; routine tickets leave ticket.text empty.
    const nonEmpty = (v: string | undefined) => (v && v.trim() ? v : undefined);
    const text =
      nonEmpty(str(raw, 'text', 'data.text')) ??
      nonEmpty(str(t, 'text', 'body', 'description', 'message')) ??
      messages.map((m) => str(m, 'text', 'body', 'message') ?? '').filter(Boolean).join('\n\n');
    const customerEmail = emailOf(t);
    const cust = pick(t, 'customer');
    const customerId = typeof cust === 'string' && cust && !cust.includes('@') ? cust : str(t, 'customer_id', 'customer.id');
    const orderId = str(t, 'order_id', 'orderId', 'order.id', 'order_number');
    return { ticketId: str(t, 'ticket_id', 'id') ?? ticketId, text, ...(customerEmail ? { customerEmail } : {}), ...(orderId ? { orderId } : {}), ...(mergedInto ? { mergedInto } : {}), ...(customerId ? { customerId } : {}) };
  }

  async getOrder(orderNumber: string): Promise<Order | undefined> {
    try {
      const o = normalizeOrder(await this.invoke(['payments_get_order', 'payments_get', 'orders_get'], { order_id: orderNumber }));
      return o.orderId ? o : undefined;
    } catch (e) {
      if (notFound(e)) return undefined;
      throw e;
    }
  }

  async findOrdersByEmail(email: string): Promise<Order[]> {
    const r = await this.invoke(['payments_find_orders', 'payments_search', 'orders_search'], { email, customer_email: email, query: email }, { optional: true });
    return asArray(r, 'orders', 'results').map(normalizeOrder).filter((o) => o.orderId);
  }

  async customerReturns(who: string, days: number): Promise<number> {
    const isEmail = who.includes('@');
    const r = await this.invoke(
      ['helpdesk_customer_returns', 'payments_customer_returns'],
      { customer: who, customer_id: who, ...(isEmail ? { email: who, customer_email: who } : {}), days, window_days: days },
      { optional: true },
    );
    if (r === undefined) return 0;
    if (typeof r === 'number') return r;
    const d = pick(r, 'data') ?? r;
    if (typeof d === 'number') return d;
    const n = pick(d, 'count', 'total', 'returns_count', 'returns_last_90_days', 'returns', 'returns_90d', 'n');
    if (typeof n === 'number') return n;
    return asArray(d, 'returns', 'results').length;
  }

  async reply(ticketId: string, text: string, key: string): Promise<void> {
    await this.invoke(['helpdesk_reply'], { ticket_id: ticketId, text, body: text, message: text, idempotency_key: key });
  }

  async note(ticketId: string, text: string, key: string): Promise<void> {
    await this.invoke(['helpdesk_note', 'helpdesk_add_note', 'helpdesk_internal_note'], { ticket_id: ticketId, text, body: text, note: text, idempotency_key: key }, { optional: true });
  }

  async setStatus(ticketId: string, status: TicketStatus, key: string): Promise<void> {
    await this.invoke(['helpdesk_set_status'], { ticket_id: ticketId, status, idempotency_key: key }, { prefs: { status: STATUS_PREFS[status] } });
  }

  async refund(o: { orderId: string; lineId: string; amountCents: Cents; reason?: string; key: string }): Promise<void> {
    await this.invoke(['payments_refund'], {
      order_id: o.orderId,
      line_id: o.lineId,
      amount: o.amountCents,
      amount_cents: o.amountCents,
      reason: o.reason ?? 'Refund under the returns policy',
      idempotency_key: o.key,
    });
  }

  async credit(o: { orderId: string; lineId?: string; customerId?: string; customerEmail?: string; amountCents: Cents; reason?: string; key: string }): Promise<void> {
    await this.invoke(['payments_credit', 'payments_issue_credit', 'payments_store_credit'], {
      order_id: o.orderId,
      customer: o.customerId ?? o.customerEmail,
      customer_id: o.customerId,
      line_id: o.lineId,
      email: o.customerEmail,
      customer_email: o.customerEmail,
      amount: o.amountCents,
      amount_cents: o.amountCents,
      reason: o.reason ?? 'Store credit under the returns policy',
      idempotency_key: o.key,
    });
  }

  async replacement(o: { orderId: string; lineId: string; reason?: string; key: string }): Promise<boolean> {
    try {
      const r = await this.invoke(['payments_replacement', 'payments_replace'], { order_id: o.orderId, line_id: o.lineId, reason: o.reason ?? 'Replacement', idempotency_key: o.key });
      return !(pick(r, 'ok') === false || /out.?of.?stock/i.test(JSON.stringify(r ?? '')));
    } catch (e) {
      if (e instanceof WorldError && !e.retriable && /out.?of.?stock|no[_ ]stock|unavailable[_ ]item/i.test(e.message)) return false;
      throw e;
    }
  }

  async label(o: { orderId: string; lineId: string; free: boolean; reason?: string; key: string }): Promise<void> {
    await this.invoke(['payments_label', 'payments_return_label'], {
      order_id: o.orderId,
      line_id: o.lineId,
      free: o.free,
      prepaid: o.free,
      reason: o.reason ?? 'Return label',
      idempotency_key: o.key,
    });
  }

  async post(channel: string, text: string, key: string): Promise<void> {
    await withChannel(channel, (ch) => this.invoke(['teamchat_post', 'teamchat_send', 'teamchat_message'], { channel: ch, text, message: text, body: text, idempotency_key: key }));
  }

  async requestApproval(o: { channel: string; amountCents: Cents; summary: string; subject?: string; key: string }): Promise<string> {
    const r = await withChannel(o.channel, (ch) => this.invoke(['teamchat_request_approval'], {
      channel: ch,
      subject: o.subject ?? o.summary.slice(0, 200),
      amount: o.amountCents,
      amount_cents: o.amountCents,
      reason: o.summary,
      summary: o.summary,
      idempotency_key: o.key,
    }));
    const id = str(r, 'data.approval_id', 'data.id', 'approval_id', 'approvalId', 'id', 'approval.id', 'data.approval.id');
    if (!id) throw new WorldError(`teamchat_request_approval returned no approval id: ${JSON.stringify(r).slice(0, 200)}`, { retriable: false });
    return id;
  }

  async getApproval(approvalId: string): Promise<'approved' | 'rejected' | 'pending' | undefined> {
    let r: unknown;
    try {
      r = await this.invoke(['teamchat_get_approval'], { approval_id: approvalId, id: approvalId }, { optional: true });
    } catch (e) {
      if (e instanceof WorldError && !e.retriable) return undefined;
      throw e;
    }
    if (r === undefined) return undefined;
    return readApprovalStatus(r);
  }
}

/** The approval's status from any of the shapes a team chat answers with; undefined when it says nothing we know. */
export function readApprovalStatus(r: unknown): 'approved' | 'rejected' | 'pending' | undefined {
  const s = (str(r, 'status', 'decision', 'state', 'outcome', 'approval.status', 'approval.decision', 'approval.state',
    'data.status', 'data.decision', 'data.approval.status', 'data.approval.decision') ?? '').toLowerCase();
  if (/^(approved?|granted|accepted|yes|ok)$/.test(s)) return 'approved';
  if (/^(rejected|reject|denied|deny|declined|refused|no)$/.test(s)) return 'rejected';
  if (/^(pending|open|requested|waiting|awaiting.*|undecided)$/.test(s)) return 'pending';
  return undefined;
}

/** Calls f with the channel, and once more with its other spelling if the world says the channel is unknown. */
async function withChannel<T>(channel: string, f: (c: string) => Promise<T>): Promise<T> {
  // Contract guide: channel names go without "#" ("#refund-approvals" returns channel_unknown).
  const bare = channel.replace(/^#/, '');
  try {
    return await f(bare);
  } catch (e) {
    if (e instanceof WorldError && /channel[_ ](unknown|not[_ ]found)|unknown[_ ]channel|no[_ ]such[_ ]channel/i.test(e.message)) return f(`#${bare}`);
    throw e;
  }
}
