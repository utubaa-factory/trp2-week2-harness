import { withRetry, type WorldClient } from '@trp2/world';

export type Delivery = { request_id: string; kind: string; virtual_now?: string; payload?: unknown };
export type DeskResult = { status: 'handled' | 'deferred' | 'rejected'; summary: string };
export type Desk = { policyVersion: string; handle(d: Delivery): Promise<DeskResult> };

/**
 * The only tools the observer may call. Larkspur's write tools (replies, statuses, merges, address
 * and subscription changes, refunds, credits, posts, approvals, the packing report) are absent by design.
 */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  'helpdesk_get_ticket',
  'helpdesk_search',
  'orders_get',
  'orders_search',
  'orders_get_subscription',
  'payments_get',
  'kitchen_get_cutoffs',
  'teamchat_get_approval',
  'policy_list',
  'policy_read',
]);

/** First string (or number) found under any of the keys, searched one level into nested objects. */
function pick(o: unknown, ...keys: string[]): string | undefined {
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number): string | undefined => {
    if (!v || typeof v !== 'object' || seen.has(v) || depth > 2) return undefined;
    seen.add(v);
    const r = v as Record<string, unknown>;
    for (const k of keys) {
      const x = r[k];
      if (typeof x === 'string' && x) return x;
      if (typeof x === 'number') return String(x);
    }
    for (const x of Object.values(r)) {
      const found = walk(x, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  return walk(o, 0);
}

/**
 * Larkspur observer desk (recon). For each ticket it reads everything the real desk will need to
 * decide (ticket, order, subscription, payments, the customer's other orders and tickets, the
 * kitchen cutoffs) and changes nothing. Every read is traced by main.ts, so one run gives the
 * real ticket texts and data shapes the real desk is built and replayed against.
 */
export function createObserverDesk(deps: { world: WorldClient; deadlineMs: number; policyVersion?: string }): Desk {
  const { world } = deps;
  let cutoffs: Promise<unknown> | undefined;

  async function read(tool: string, args: Record<string, unknown>, deadlineAt: number, notes: string[]): Promise<unknown> {
    if (!READ_TOOLS.has(tool)) throw new Error(`observer refused non-read tool ${tool}`);
    try {
      const r = await withRetry(() => world.call(tool, args), { deadlineAt: Math.min(deadlineAt, Date.now() + 8_000) });
      notes.push(tool);
      return r;
    } catch (e) {
      notes.push(`${tool} failed (${String(e instanceof Error ? e.message : e).slice(0, 80)})`);
      return undefined;
    }
  }

  async function onTicket(dl: Delivery, deadlineAt: number): Promise<DeskResult> {
    const notes: string[] = [];
    const ticketId = pick(dl.payload, 'ticket_id', 'ticketId') ?? dl.request_id;
    const ticket = await read('helpdesk_get_ticket', { ticket_id: ticketId }, deadlineAt, notes);
    const orderId = pick(dl.payload, 'order_id', 'orderId') ?? pick(ticket, 'order_id', 'orderId', 'order');
    const order = orderId ? await read('orders_get', { order_id: orderId }, deadlineAt, notes) : undefined;
    const subscriptionId = pick(order, 'subscription_id', 'subscriptionId', 'subscription') ?? pick(ticket, 'subscription_id');
    const customer = pick(ticket, 'customer', 'customer_id', 'customerId', 'email') ?? pick(order, 'customer', 'customer_id', 'email');
    await Promise.all([
      subscriptionId ? read('orders_get_subscription', { subscription_id: subscriptionId }, deadlineAt, notes) : undefined,
      orderId ? read('payments_get', { order_id: orderId }, deadlineAt, notes) : undefined,
      orderId ? read('helpdesk_search', { query: orderId }, deadlineAt, notes) : undefined,
      customer ? read('orders_search', { customer }, deadlineAt, notes) : undefined,
      customer ? read('helpdesk_search', { query: customer }, deadlineAt, notes) : undefined,
      (cutoffs ??= read('kitchen_get_cutoffs', {}, deadlineAt, notes)),
    ]);
    return { status: 'handled', summary: `observed ${ticketId}${orderId ? ` (order ${orderId})` : ''}: ${notes.join(', ')}; no action taken (observe mode)` };
  }

  return {
    policyVersion: deps.policyVersion ?? 'observe',
    async handle(dl) {
      const deadlineAt = Date.now() + deps.deadlineMs;
      if (dl.kind === 'ticket.created') return onTicket(dl, deadlineAt);
      return { status: 'handled', summary: `recorded ${dl.kind}; no action taken (observe mode)` };
    },
  };
}
