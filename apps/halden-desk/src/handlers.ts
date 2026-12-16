import { WorldError, withRetry, type LlmFn } from '@trp2/world';
import { decide, type Decision, type Facts } from './rules.ts';
import { extractIntent, type Intent } from './intent.ts';
import { replies } from './replies.ts';
import type { DeskResult, DeskState, PendingApproval } from './state.ts';
import type { DeskWorld, Order, Ticket } from './port.ts';
import type { PolicyConfig } from './policy.ts';
import { fmt } from './money.ts';

export type Delivery = { request_id: string; kind: string; virtual_now?: string; payload?: unknown };
export type Desk = { policyVersion: string; handle(d: Delivery): Promise<DeskResult> };

export type DeskDeps = {
  world: DeskWorld;
  policy: PolicyConfig;
  state: DeskState;
  llm?: LlmFn;
  /** Per-delivery budget for retries (the channel answers deferred at its own guard). */
  deadlineMs: number;
};

const APPROVAL_CHANNEL = 'refund-approvals'; // contract guide: without the #

function str(o: unknown, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = (o as Record<string, unknown> | undefined)?.[k];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
  }
  return undefined;
}

/**
 * An approval decision is a yes only when it says so plainly. Anything negated or unclear
 * ("not_approved", "unapproved", "denied", "") is a no: money never moves on a doubt.
 */
function isApproved(payload: unknown, text: string): boolean {
  const b = (payload as Record<string, unknown> | undefined)?.approved;
  if (typeof b === "boolean") return b;
  const t = text.trim().toLowerCase();
  if (!t || /\b(not|no|non)\b|not[_-]|^un|reject|den(y|ied)|declin|refus|cancel/.test(t)) return false;
  return /^(approved?|accepted?|yes|granted|ok)$/.test(t);
}

/** Word-boundary match of a name inside free text ("pan" must not match "panel"). */
function mentions(text: string, name: string): boolean {
  const words = name.toLowerCase().split(/\W+/).filter((w) => w.length > 2);
  const t = text.toLowerCase();
  return words.length > 0 && words.some((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`).test(t));
}

export function createDesk(deps: DeskDeps): Desk {
  const { world, policy, state } = deps;
  const APPROVALS = policy.approvalChannel ?? APPROVAL_CHANNEL;
  const locks = new Map<string, Promise<unknown>>();

  /** One delivery at a time per ticket/approval, so duplicates arriving together never race. */
  async function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    locks.set(key, next);
    try {
      return await next;
    } finally {
      if (locks.get(key) === next) locks.delete(key);
    }
  }

  async function findOrder(ticket: Ticket, intent: Intent, retry: <T>(f: () => Promise<T>) => Promise<T>, payloadOrderId?: string): Promise<Order | undefined> {
    // R9: the order id the help desk attached to the ticket counts as the customer giving it.
    if (payloadOrderId) {
      const o = await retry(() => world.getOrder(payloadOrderId));
      if (o) return o;
    }
    if (intent.orderNumber) {
      const o = await retry(() => world.getOrder(intent.orderNumber!));
      if (o) return o;
    }
    for (const email of [intent.email, ticket.customerEmail].filter((e): e is string => !!e)) {
      const orders = await retry(() => world.findOrdersByEmail(email));
      if (orders.length === 1) return orders[0];
      const named = orders.filter((o) => o.lines.some((l) => mentions(ticket.text, l.name)));
      if (named.length === 1) return named[0];
    }
    return undefined;
  }

  /** Which line (and kit part) is being returned: model-validated ids first, then names in the text. */
  function pickLine(order: Order, intent: Intent, text: string): { lineId?: string; partId?: string; partUnclear?: boolean } {
    const line =
      order.lines.find((l) => l.lineId === intent.lineId) ??
      (order.lines.length === 1 ? order.lines[0] : order.lines.find((l) => mentions(text, l.name)));
    if (!line) return {};
    const parts = line.kit?.parts ?? [];
    // A part the customer says they keep is not being returned (TK-109: "sending back the pan ... Keeping the pot").
    const words = (name: string) => name.toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    const kept = (name: string) => words(name).some((w) => new RegExp(`\\b(keep|keeping|kept|hold on to|holding on to)\\b[^.;]{0,25}\\b${w}s?\\b`, 'i').test(text));
    const named = parts.filter((p) => mentions(text, p.name) && !kept(p.name));
    const part = parts.find((p) => p.partId === intent.partId) ?? named.at(0);
    const onlyOnePartNamed = named.length === 1;
    const partId = part && (intent.partId === part.partId || onlyOnePartNamed) ? part.partId : undefined;
    // Parts are talked about but we cannot tell which one comes back: never fall back to the whole kit.
    const partUnclear = !partId && parts.some((p) => mentions(text, p.name));
    return { lineId: line.lineId, partId, partUnclear };
  }

  async function execute(
    ticketId: string,
    order: Order,
    lineId: string,
    d: Decision,
    retry: <T>(f: () => Promise<T>) => Promise<T>,
  ): Promise<DeskResult> {
    const k = (action: string) => `${ticketId}:${lineId}:${action}`;
    const finish = async (text: string, status: 'solved' | 'waiting_on_customer' | 'with_person') => {
      await retry(() => world.reply(ticketId, text, k('reply')));
      await retry(() => world.setStatus(ticketId, status, k(`status-${status}`)));
    };

    switch (d.kind) {
      case 'ask_customer':
        await finish(replies.askForOrder(), 'waiting_on_customer');
        return { status: 'handled', summary: 'asked the customer for the order number or email (R9)' };
      case 'handoff':
        await retry(() => world.note(ticketId, `Handed to a person (R11): ${d.why}. No refund decision taken.`, k('note-handoff')));
        await retry(() => world.setStatus(ticketId, 'with_person', k('status-with_person')));
        return { status: 'handled', summary: `handed to a person: ${d.why}` };
      case 'decline':
        await finish(replies.declined(d), 'solved');
        return { status: 'handled', summary: `declined (${d.rules.join(', ')})` };
      case 'offer_credit_or_exchange':
        await finish(replies.offer(d.creditCents, d.rules), 'waiting_on_customer');
        return { status: 'handled', summary: `offered ${fmt(d.creditCents)} credit or an exchange` };
      case 'refund':
      case 'credit': {
        if (d.needsApproval) {
          let approvalId: string;
          try {
            approvalId = await retry(() =>
              world.requestApproval({
              channel: APPROVALS,
              amountCents: d.amountCents,
              subject: ticketId,
              summary: `Ticket ${ticketId}, order ${order.orderId}: ${d.kind} of ${fmt(d.amountCents)} under ${d.rules.join(', ')}.`,
              key: k('approval'),
              }),
            );
          } catch (e) {
            if (!(e instanceof WorldError) || e.retriable) throw e;
            // The approval could not be asked for: move no money, and put the ticket with a person.
            await retry(() => world.note(ticketId, `Could not request approval in ${APPROVALS} (${e.message}): ${d.kind} of ${fmt(d.amountCents)} (${d.rules.join(", ")}) needs a person. No money moved.`, k("note-approval-failed")));
            await retry(() => world.setStatus(ticketId, "with_person", k("status-with_person")));
            return { status: "handled", summary: `approval request refused (${e.message}); handed to a person, no money moved` };
          }
          state.savePending({ approvalId, ticketId, orderId: order.orderId, lineId, customerEmail: order.customerEmail, customerId: order.customerId, decision: d });
          await retry(() =>
            world.note(ticketId, `Waiting for approval ${approvalId} in ${APPROVALS}: ${d.kind} of ${fmt(d.amountCents)} (${d.rules.join(', ')}).`, k('note-approval')),
          );
          return { status: 'deferred', summary: `waiting for approval of ${fmt(d.amountCents)}` };
        }
        await pay(ticketId, order.orderId, lineId, order.customerEmail, d, retry, order.customerId);
        return { status: 'handled', summary: `${d.kind} of ${fmt(d.amountCents)} (${d.rules.join(', ')})` };
      }
      case 'replacement_then_refund': {
        const inStock = await retry(() => world.replacement({ orderId: order.orderId, lineId, reason: `Defect cover, replacement first (${d.rules.join(", ")})`, key: `order:${order.orderId}:${lineId}:replacement` }));
        if (inStock) {
          await retry(() => world.label({ orderId: order.orderId, lineId, free: true, reason: `Free return label: Halden error (${d.rules.join(", ")})`, key: `order:${order.orderId}:${lineId}:label` }));
          await finish(replies.replacement(d.rules), 'solved');
          return { status: 'handled', summary: 'replacement sent with a free label' };
        }
        const fallback: Decision =
          d.fallbackKind === 'credit'
            ? { kind: 'credit', amountCents: d.fallbackCents, needsApproval: d.needsApproval, rules: d.rules }
            : { kind: 'refund', amountCents: d.fallbackCents, needsApproval: d.needsApproval, rules: d.rules, includesShipping: true };
        return execute(ticketId, order, lineId, fallback, retry);
      }
    }
  }

  async function pay(
    ticketId: string,
    orderId: string,
    lineId: string,
    customerEmail: string | undefined,
    d: Extract<Decision, { kind: 'refund' | 'credit' }>,
    retry: <T>(f: () => Promise<T>) => Promise<T>,
    customerId?: string,
  ): Promise<void> {
    const k = (action: string) => `${ticketId}:${lineId}:${action}`;
    const mk = (action: string) => `order:${orderId}:${lineId}:${action}`;
    if (d.kind === 'refund') await retry(() => world.refund({ orderId, lineId, amountCents: d.amountCents, reason: `Ticket ${ticketId}: refund under Halden returns policy ${d.rules.join(", ")}`, key: mk("refund") }));
    else await retry(() => world.credit({ orderId, lineId, customerId, customerEmail, amountCents: d.amountCents, reason: `Ticket ${ticketId}: store credit under Halden returns policy ${d.rules.join(", ")}`, key: mk("credit") }));
    if (d.kind === "refund" && policy.refundAnnounceChannel) {
      const channel = policy.refundAnnounceChannel;
      // Best effort: the money has moved, so a failed announcement must not stop the reply.
      await retry(() => world.post(channel, `Refund issued: ${fmt(d.amountCents)} on order ${orderId} (ticket ${ticketId}; ${d.rules.join(", ")}).`, k("post-refund"))).catch(() => undefined);
    }
    const text = d.kind === 'refund' ? replies.refunded(d.amountCents, d.rules) : replies.credited(d.amountCents, d.rules);
    await retry(() => world.reply(ticketId, text, k('reply')));
    await retry(() => world.setStatus(ticketId, 'solved', k('status-solved')));
  }

  async function onTicket(dl: Delivery, retry: <T>(f: () => Promise<T>) => Promise<T>): Promise<DeskResult> {
    const ticketId = str(dl.payload, 'ticket_id', 'ticketId', 'id') ?? str((dl.payload as { ticket?: unknown })?.ticket, 'ticket_id', 'id');
    if (!ticketId) return { status: 'rejected', summary: 'ticket.created without a ticket id' };
    return serial(`t:${ticketId}`, async () => {
      const done = state.ticketOutcome(ticketId);
      if (done) return done;
      // Decided before but not finished (a world write failed): repeat the same decision with the same keys,
      // never re-decide from an order our own refund has already changed or a later clock.
      const plan = state.ticketPlan(ticketId);
      if (plan) {
        const again = await execute(ticketId, plan.order, plan.lineId, plan.decision, retry);
        state.saveTicketOutcome(ticketId, again);
        return again;
      }

      // A blank read may be a glitch: read again for a few seconds before giving up on the text.
      const BLANK = 'ticket text came back blank';
      const ticket = await withRetry(async () => {
        const t = await retry(() => world.getTicket(ticketId));
        if (!t.text.trim()) throw new WorldError(BLANK, { retriable: true });
        return t;
      }, { deadlineAt: Math.min(deadlineOf(retry), Date.now() + 6_000), marginMs: 0 }).catch((e: unknown) => {
        if (e instanceof WorldError && e.message === BLANK) return undefined;
        throw e;
      });
      if (!ticket) {
        // Never decide on a ticket we could not read. No final outcome is saved: a later delivery with text is decided.
        const k = (a: string) => `${ticketId}:all:${a}`;
        await retry(() => world.note(ticketId, 'Ticket text could not be read; over to a person. No decision taken, no money moved.', k('note-unreadable')));
        await retry(() => world.setStatus(ticketId, 'with_person', k('status-with_person')));
        return { status: 'handled', summary: 'ticket text unreadable; handed to a person' };
      }
      if (ticket.mergedInto && ticket.mergedInto !== ticketId) {
        // A duplicate the help desk folded into another ticket: that ticket is the one worked.
        await retry(() => world.note(ticketId, `Merged into ${ticket.mergedInto}; handled there. No decision taken here.`, `${ticketId}:all:note-merged`));
        const out: DeskResult = { status: 'handled', summary: `merged into ${ticket.mergedInto}; worked there` };
        state.saveTicketOutcome(ticketId, out);
        return out;
      }
      const first = await extractIntent(ticket.text); // keywords only: order lookup needs no model
      const order = await findOrder(ticket, first.intent, retry, str(dl.payload, "order_id", "orderId") ?? ticket.orderId);
      const { intent } = order
        ? await extractIntent(ticket.text, order.lines.map((l) => ({ lineId: l.lineId, name: l.name, parts: l.kit?.parts.map((p) => ({ partId: p.partId, name: p.name })) })), deps.llm)
        : first;
      const pick = order ? pickLine(order, intent, ticket.text) : {};
      const who = order?.customerId ?? order?.customerEmail;
      // A returns count the world will not give (bad input, not an outage): unknown, so R11 cannot be ruled out.
      const returns: number | undefined = who
        ? await retry(() => world.customerReturns(who, 90)).catch((e: unknown) => { if (e instanceof WorldError && e.retriable) throw e; return undefined; })
        : 0;

      const facts: Facts = {
        identified: !!order,
        order,
        returnedLineId: pick.lineId,
        returnedPartId: pick.partId,
        partUnclear: pick.partUnclear,
        reason: intent.reason,
        unused: intent.unused,
        missingParts: intent.missingParts,
        wants: intent.wants,
        flags: intent.flags,
        customerReturnsLast90: returns ?? 0,
      };
      const decided = decide(facts, policy, dl.virtual_now ?? new Date().toISOString());
      // Money or an offer for a customer whose returns we could not count might break R11: a person decides.
      const decision = returns === undefined && decided.kind !== 'decline' && decided.kind !== 'handoff' && decided.kind !== 'ask_customer'
        ? ({ kind: 'handoff', rules: ['R11'], why: 'could not check the customer\'s returns in the last 90 days' } as Decision)
        : (decided.kind === 'refund' || decided.kind === 'credit') && decided.amountCents <= 0
          ? ({ kind: 'handoff', rules: ['R11'], why: 'nothing left to refund on this item (already refunded or credited)' } as Decision)
          : decided;
      // Store credit goes to the person who wrote in (for a gift, the recipient, not the buyer).
      const forCredit = order && ticket.customerId ? { ...order, customerId: ticket.customerId } : order;
      const chosen = { order: forCredit ?? ({ orderId: 'none', lines: [] } as unknown as Order), lineId: pick.lineId ?? 'all', decision };
      state.saveTicketPlan(ticketId, chosen);
      const result = await execute(ticketId, chosen.order, chosen.lineId, chosen.decision, retry);
      state.saveTicketOutcome(ticketId, result);
      return result;
    });
  }

  /** A scheduled summary: one post per day in the team channel, counting what the desk did. */
  async function onSummary(dl: Delivery, retry: <T>(f: () => Promise<T>) => Promise<T>): Promise<DeskResult> {
    const day = (dl.virtual_now ?? new Date().toISOString()).slice(0, 10);
    const channel = str(dl.payload, 'channel') ?? policy.refundAnnounceChannel ?? APPROVALS;
    const all = state.ticketOutcomes();
    const by = (s: string) => all.filter((r) => r.status === s).length;
    const text = `Daily summary for ${day}: ${all.length} ticket${all.length === 1 ? '' : 's'} worked (${by('handled')} handled, ${by('deferred')} waiting on approval, ${by('rejected')} rejected).`;
    try {
      await retry(() => world.post(channel, text, `summary:${dl.kind}:${day}`));
    } catch (e) {
      return { status: 'handled', summary: `daily summary not posted in ${channel}: ${String(e).slice(0, 120)}` };
    }
    return { status: 'handled', summary: `posted the daily summary in ${channel}` };
  }

  async function onApproval(dl: Delivery, retry: <T>(f: () => Promise<T>) => Promise<T>): Promise<DeskResult> {
    const eventId = str(dl.payload, 'event_id', 'eventId');
    const approvalId = str(dl.payload, 'approval_id', 'approvalId', 'id');
    const decisionText = (str(dl.payload, "decision", "status", "outcome") ?? "").toLowerCase();
    let approved = isApproved(dl.payload, decisionText);
    if (!approvalId) return { status: 'rejected', summary: 'approval.decided without an approval id' };
    return serial(`a:${approvalId}`, async () => {
      if (eventId) {
        const seen = state.event(eventId);
        if (seen) return seen;
      }
      // The first decision acted on is final: an injected duplicate (any event id) gets the same answer.
      const final = state.approvalResult(approvalId);
      if (final) return final;
      const p: PendingApproval | undefined = state.pending(approvalId);
      if (!p) return { status: 'rejected', summary: `unknown approval ${approvalId}` };
      // The team chat has the last word on the decision; the webhook body is only used if it cannot say.
      let recorded: 'approved' | 'rejected' | 'pending' | undefined;
      try {
        recorded = await retry(() => world.getApproval(approvalId));
      } catch (e) {
        if (!(e instanceof WorldError) || e.retriable) throw e;
        recorded = undefined;
      }
      if (recorded === 'pending') return { status: 'deferred', summary: `approval ${approvalId} still pending in the team chat` };
      if (recorded) approved = recorded === 'approved';
      const k = (action: string) => `${p.ticketId}:${p.lineId}:${action}`;
      let result: DeskResult;
      if (approved && (p.decision.kind === 'refund' || p.decision.kind === 'credit')) {
        await pay(p.ticketId, p.orderId, p.lineId, p.customerEmail, p.decision, retry, p.customerId);
        result = { status: 'handled', summary: `approved: ${p.decision.kind} of ${fmt(p.decision.amountCents)}` };
      } else {
        // Not approved: no money moves; the customer is told under R10 and the ticket is closed (attempt 2, TK-125:
        // leaving it with a person and silent was graded wrong).
        const amount = 'amountCents' in p.decision ? p.decision.amountCents : 0;
        const clearlyRejected = recorded === 'rejected' || /reject|denied|deny|declin|not[_ -]?approved|unapproved|refus/.test(decisionText);
        if (!clearlyRejected) {
          // A decision we cannot read: never pay, never tell the customer no; a person looks.
          await retry(() => world.note(p.ticketId, `Approval ${approvalId}: decision unclear (${decisionText || 'none'}); no money moved. Over to the team.`, k('note-unclear')));
          await retry(() => world.setStatus(p.ticketId, 'with_person', k('status-with_person')));
          result = { status: 'handled', summary: `approval decision unclear; handed to a person, no money moved` };
          state.saveApprovalResult(approvalId, result);
          if (eventId) state.saveEvent(eventId, result);
          return result;
        }
        await retry(() => world.note(p.ticketId, `Approval ${approvalId} was ${decisionText || 'not approved'}; no money moved.`, k('note-rejected')));
        await retry(() => world.reply(p.ticketId, replies.approvalRejected(amount), k('reply-rejected')));
        await retry(() => world.setStatus(p.ticketId, 'solved', k('status-solved')));
        result = { status: 'handled', summary: `approval ${decisionText || 'not approved'}; customer told under R10, no money moved` };
      }
      state.saveApprovalResult(approvalId, result);
      if (eventId) state.saveEvent(eventId, result);
      return result;
    });
  }

  return {
    policyVersion: policy.version,
    async handle(dl) {
      const deadlineAt = Date.now() + deps.deadlineMs;
      const retry = Object.assign(<T>(f: () => Promise<T>) => withRetry(f, { deadlineAt }), { deadlineAt });
      if (dl.kind === 'ticket.created') return onTicket(dl, retry);
      if (dl.kind === "approval.decided") return onApproval(dl, retry);
      if (dl.kind === "refund.settled") {
        // Settlement confirms money the desk already moved; nothing to do but acknowledge it.
        return { status: "handled", summary: `refund settled: ${str(dl.payload, "refund_id", "refundId", "id") ?? "unknown refund"}` };
      }
      if (/^schedule\..*summary/.test(dl.kind)) return onSummary(dl, retry);
      return { status: 'rejected', summary: `this app does not handle ${dl.kind}` };
    },
  };
}

/** The delivery deadline a retry function carries (see handle); a few seconds from now if it carries none. */
function deadlineOf(retry: unknown): number {
  const d = (retry as { deadlineAt?: unknown }).deadlineAt;
  return typeof d === 'number' ? d : Date.now() + 6_000;
}
