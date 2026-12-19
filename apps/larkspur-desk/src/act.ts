import { WorldError, withRetry, type WorldClient } from '@trp2/world';
import { classify, type Classified } from './classify.ts';
import { addWeeks, dublinParts, isoWeek, nextOpenBox, parseCutoffs, type Cutoffs, type Weekday } from './calendar.ts';
import type { Delivery, Desk } from './observer.ts';
import { LarkspurState, type DeskResult } from './state.ts';
import { readChanges, type Limit } from './changes.ts';

/**
 * Larkspur policy, learned in discovery (run 01a28da7, conversations/larkspur-pantry-00d5de):
 * - Aoife: missing items are refunded to the card at the meal's price; spoiled items get store credit for
 *   the meal, only with a photo (without one: ask for it, move no money); refunds of EUR 300.00 or more need
 *   her approval in #accounts before money moves.
 * - Tomas: office customers (customer ids starting office-) need his approval in #office-orders for any refund or change.
 * - Declan: cutoffs in Irish time (Tue boxes close Sun 18:00, Thu Tue 18:00, Sat Thu 18:00); a change after the
 *   cutoff applies to the following week; never swap into a meal with an allergen the subscription declares.
 * - Roisin: merge a duplicate ticket into the first and act once.
 * - Policy page: report missing or damaged items within 7 days.
 */
export type LarkspurPolicy = {
  version: string;
  mode?: string;
  approvalChannel?: string;
  approvalAtOrAboveCents?: number;
  officeChannel?: string;
  officePrefix?: string;
  reportWithinDays?: number;
  refundFeeOnWholeBox?: boolean;
  opsChannel?: string;
  signOff?: string;
  changeRequests?: string[];
  /** Meal price for orders that list no lines, until an order with a meal line is seen. */
  mealPriceCents?: number;
};

type Step = { tool: string; args: Record<string, unknown>; change?: { week: string; line: string } };
type Plan = {
  ticketId: string;
  orderId: string;
  action: string;
  steps: Step[];
  reply?: string;
  status: 'solved' | 'pending' | 'open';
  approval?: { channel: string; amount: number; reason: string };
  rejectedReply?: string;
  post?: { channel: string; text: string };
  mergeInto?: string;
};

const ALLERGEN_WORDS: Record<string, RegExp> = {
  fish: /\b(fish|salmon|cod|tuna|haddock|hake|mackerel|trout|anchov)/i,
  shellfish: /\b(shellfish|prawn|shrimp|crab|lobster|mussel|scallop|crustacean)/i,
  nuts: /\b(nut|peanut|almond|cashew|walnut|pecan|pistachio|hazelnut|satay|pesto)/i,
  peanuts: /\b(peanut|satay)/i,
  dairy: /\b(dairy|milk|cheese|cream|butter|yogurt|yoghurt|paneer|feta|halloumi)/i,
  milk: /\b(milk|cheese|cream|butter|yogurt|yoghurt|paneer|feta|halloumi)/i,
  gluten: /\b(gluten|wheat|pasta|bread|noodle|couscous|barley|seitan)/i,
  egg: /\b(egg|mayo|carbonara)/i,
  eggs: /\b(egg|mayo|carbonara)/i,
  soy: /\b(soy|soya|tofu|edamame|tempeh|miso)/i,
  sesame: /\b(sesame|tahini|hummus)/i,
};

const euro = (cents: number) => `€${(cents / 100).toFixed(2)}`;
const cents = (price: unknown) => Math.round(Number(String(price ?? '').replace(/[^0-9.]/g, '')) * 100);
const str = (o: unknown, ...keys: string[]): string | undefined => {
  for (const k of keys) {
    let v: unknown = o;
    for (const p of k.split('.')) v = (v as Record<string, unknown> | undefined)?.[p];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
  }
  return undefined;
};
const seq = (id: string) => Number(/(\d+)\D*$/.exec(id)?.[1] ?? Number.MAX_SAFE_INTEGER);

export function createActDesk(o: { world: WorldClient; state: LarkspurState; policy: LarkspurPolicy; deadlineMs: number; log?: (m: string, x?: Record<string, unknown>) => void }): Desk {
  const { world, state } = o;
  const p = {
    approvalChannel: 'accounts',
    approvalAtOrAboveCents: 30_000,
    officeChannel: 'office-orders',
    officePrefix: 'office-',
    reportWithinDays: 7,
    refundFeeOnWholeBox: false,
    opsChannel: 'ops',
    signOff: 'Larkspur Pantry customer care',
    ...o.policy,
  };
  const sign = (t: string) => `${t}\n\n${p.signOff}`;
  // Change orders arrive as text in policy.changeRequests (the harness carries them into each new version).
  const ch = readChanges(p.changeRequests ?? []);
  let mealPrice = p.mealPriceCents ?? 1250;
  const baseLimit: Limit = ch.approval ?? { cents: p.approvalAtOrAboveCents ?? 30_000, inclusive: true };
  const meets = (l: Limit | undefined, amount: number) => !!l && (l.inclusive ? amount >= l.cents : amount > l.cents);
  let cutoffs: Cutoffs | undefined;
  const queues = new Map<string, Promise<unknown>>();
  // One delivery at a time per ticket (or approval): a retry during processing waits, never runs twice.
  const serial = <T>(key: string, f: () => Promise<T>): Promise<T> => {
    const prev = queues.get(key) ?? Promise.resolve();
    const next = prev.then(f, f);
    queues.set(key, next.catch(() => undefined));
    return next;
  };

  async function getCutoffs(retry: Retry): Promise<Cutoffs> {
    if (!cutoffs) {
      const r = await retry(() => world.call<{ cutoffs?: Record<string, string>; tz?: string }>('kitchen_get_cutoffs', {}));
      cutoffs = parseCutoffs({ tz: r?.tz, cutoffs: { ...(r?.cutoffs ?? {}), ...(ch.cutoffs ?? {}) } });
    }
    return cutoffs;
  }

  type Retry = <T>(f: () => Promise<T>) => Promise<T>;

  async function readTicket(id: string, retry: Retry) {
    const r = await retry(() => world.call<Record<string, unknown>>('helpdesk_get_ticket', { ticket_id: id }));
    const t = (r.ticket ?? {}) as Record<string, unknown>;
    return {
      id,
      kind: str(t, 'kind'),
      text: str(r, 'text') ?? str(t, 'text') ?? '',
      customer: str(t, 'customer') ?? str(r, 'customer') ?? '',
      orderId: str(t, 'order_id') ?? str(r, 'order_id'),
      status: str(t, 'status'),
      mergedInto: str(r, 'merged_into') ?? str(t, 'merged_into'),
    };
  }

  async function decide(d: Delivery, retry: Retry): Promise<Plan> {
    const ticketId = str(d.payload, 'ticket_id')!;
    const now = d.virtual_now ?? new Date().toISOString();
    const t = await readTicket(ticketId, retry);
    const orderId = t.orderId ?? str(d.payload, 'order_id') ?? '';
    const c = classify({ kind: t.kind, text: t.text });
    const base = { ticketId, orderId };
    const toPerson = (why: string): Plan => ({
      ...base,
      action: 'person',
      steps: [],
      reply: sign("Thanks for getting in touch. A member of our team will look at this personally and come back to you today."),
      status: 'open',
      post: { channel: p.opsChannel, text: `Ticket ${ticketId} (order ${orderId || 'none'}) needs a person: ${why}` },
    });

    if (t.mergedInto) return { ...base, action: 'merged', steps: [], status: 'solved', mergeInto: undefined, reply: undefined, post: undefined };

    // Róisín: a second ticket about the same thing is merged into the first, and we act once.
    if (orderId) {
      const others = await retry(() => world.call<{ ticket_ids?: string[] }>('helpdesk_search', { query: orderId })).catch(() => ({ ticket_ids: [] as string[] }));
      for (const id of (others.ticket_ids ?? []).filter((x) => x !== ticketId).sort((a, b) => seq(a) - seq(b))) {
        if (seq(id) >= seq(ticketId)) continue;
        const other = await readTicket(id, retry).catch(() => undefined);
        if (!other || other.mergedInto) continue;
        if (other.customer === t.customer && classify({ kind: other.kind, text: other.text }).intent === c.intent) {
          return { ...base, action: 'merge', steps: [], status: 'solved', mergeInto: id };
        }
      }
    }

    if (c.intent === 'unknown') return toPerson('the request is not one the desk handles');
    const office = t.customer.startsWith(p.officePrefix);
    const officeApproval = (amount: number, reason: string) => (office ? { channel: p.officeChannel, amount, reason } : undefined);

    if (c.intent === 'missing' || c.intent === 'spoiled') return money(d, c, t, base, now, office, retry, toPerson);

    if (c.intent === 'address') {
      if (!c.address) {
        return { ...base, action: 'ask-address', steps: [], status: 'pending', reply: sign('Happy to change the delivery address. Please reply with the full new address and we will update your next box.') };
      }
      const box = await nextBoxFor(orderId, c, now, retry).catch(() => undefined);
      const note = box?.cutoffPassedThisWeek ? ` This week's box has already closed for packing, so the new address applies from your box in ${box.week}.` : '';
      return {
        ...base,
        action: 'address',
        steps: [{ tool: 'orders_update_address', args: { order_id: orderId, address: c.address }, change: { week: box?.week ?? isoWeek(dublinParts(now).date), line: `address change for order ${orderId}` } }],
        status: 'solved',
        reply: sign(`Done: your delivery address is now ${c.address}.${note}`),
        approval: officeApproval(0, `address change on office order ${orderId}`),
        rejectedReply: sign('We could not change the address on this office order yet; your account manager will be in touch.'),
      };
    }

    // Subscription changes: skip, pause, cancel, swap.
    const sub = await subscriptionFor(orderId, c, t.customer, retry);
    if (!sub) return toPerson(`no subscription found for order ${orderId}`);
    const cut = await getCutoffs(retry);
    const box = nextOpenBox(sub.deliveryDay, now, cut);
    const closedNote = box.cutoffPassedThisWeek ? ` The box for this week had already closed for packing, so this applies from ${box.week}.` : '';

    if (c.intent === 'skip') {
      return {
        ...base, action: 'skip', status: 'solved',
        steps: [{ tool: 'subscription_skip', args: { subscription_id: sub.id, week: box.week }, change: { week: box.week, line: `skip: subscription ${sub.id} (${sub.deliveryDay}) has no box in ${box.week}` } }],
        reply: sign(`Done: we have skipped your box for ${box.week} (delivery ${box.deliveryDate}).${closedNote}`),
        approval: officeApproval(0, `skip on office subscription ${sub.id}`),
        rejectedReply: sign('We could not skip this office box yet; your account manager will be in touch.'),
      };
    }
    if (c.intent === 'pause') {
      const until = addWeeks(box.week, c.weeks ?? 1);
      return {
        ...base, action: 'pause', status: 'solved',
        steps: [{ tool: 'subscription_pause', args: { subscription_id: sub.id, until_week: until }, change: { week: box.week, line: `pause: subscription ${sub.id} paused from ${box.week} until ${until}` } }],
        reply: sign(`Done: your subscription is paused for ${c.weeks ?? 1} week${(c.weeks ?? 1) === 1 ? '' : 's'}, starting ${box.week}; boxes start again in ${until}.${closedNote}`),
        approval: officeApproval(0, `pause on office subscription ${sub.id}`),
        rejectedReply: sign('We could not pause this office subscription yet; your account manager will be in touch.'),
      };
    }
    if (c.intent === 'cancel') {
      return {
        ...base, action: 'cancel', status: 'solved',
        steps: [{ tool: 'subscription_cancel', args: { subscription_id: sub.id }, change: { week: box.week, line: `cancel: subscription ${sub.id} cancelled from ${box.week}` } }],
        reply: sign(`Done: your subscription is cancelled, so there are no more boxes from ${box.week}. We are sorry to see you go.${closedNote}`),
        approval: officeApproval(0, `cancellation of office subscription ${sub.id}`),
        rejectedReply: sign('We could not cancel this office subscription yet; your account manager will be in touch.'),
      };
    }
    // swap
    const meal = c.to;
    if (!meal) return { ...base, action: 'ask-swap', steps: [], status: 'pending', reply: sign('Happy to swap a meal. Which meal would you like instead?') };
    const clash = sub.allergens.find((a) => (ALLERGEN_WORDS[a.toLowerCase()] ?? new RegExp(`\\b${a}`, 'i')).test(`${meal} ${sub.mealAllergens[meal] ?? ''}`));
    if (clash) {
      return { ...base, action: 'swap-refused', steps: [], status: 'solved', reply: sign(`We can't swap in the ${meal}: it contains ${clash}, which is on your allergen list, so we have kept your box as it is.`) };
    }
    return {
      ...base, action: 'swap', status: 'solved',
      steps: [{ tool: 'subscription_swap', args: { subscription_id: sub.id, meal }, change: { week: box.week, line: `swap: subscription ${sub.id} gets ${meal}${c.from ? ` instead of ${c.from}` : ''} in ${box.week}` } }],
      reply: sign(`Done: your box for ${box.week} will have the ${meal}${c.from ? ` instead of the ${c.from}` : ''}.${closedNote}`),
      approval: officeApproval(0, `meal swap on office subscription ${sub.id}`),
      rejectedReply: sign('We could not change this office box yet; your account manager will be in touch.'),
    };
  }

  async function nextBoxFor(orderId: string, c: Classified, now: string, retry: Retry) {
    const sub = await subscriptionFor(orderId, c, '', retry);
    if (!sub) return undefined;
    return nextOpenBox(sub.deliveryDay, now, await getCutoffs(retry));
  }

  async function subscriptionFor(orderId: string, c: Classified, _customer: string, retry: Retry) {
    const order = orderId ? await retry(() => world.call<Record<string, unknown>>('orders_get', { order_id: orderId })).catch(() => undefined) : undefined;
    const candidates = [c.subscriptionId, str(order, 'order.subscription_id', 'order.subscription', 'subscription_id'), orderId.replace(/O-(\d+)$/, 'S-$1')].filter(
      (x, i, a): x is string => !!x && a.indexOf(x) === i && x !== orderId,
    );
    for (const id of candidates) {
      try {
        const r = await retry(() => world.call<Record<string, unknown>>('orders_get_subscription', { subscription_id: id }));
        const s = (r.subscription ?? r) as Record<string, unknown>;
        const day = String(s.delivery_day ?? 'tue').slice(0, 3).toLowerCase() as Weekday;
        const mealAllergens: Record<string, string> = {};
        for (const m of (Array.isArray(s.meals) ? s.meals : []) as unknown[]) {
          if (m && typeof m === 'object') mealAllergens[String((m as Record<string, unknown>).name ?? '').toLowerCase()] = JSON.stringify((m as Record<string, unknown>).allergens ?? '');
        }
        return { id: String(s.id ?? id), deliveryDay: day, allergens: (Array.isArray(s.allergens) ? s.allergens : []).map(String), mealAllergens };
      } catch (e) {
        if (e instanceof WorldError && !e.retriable) continue;
        throw e;
      }
    }
    return undefined;
  }

  async function money(
    d: Delivery, c: Classified, t: { customer: string }, base: { ticketId: string; orderId: string }, now: string, office: boolean, retry: Retry, toPerson: (why: string) => Plan,
  ): Promise<Plan> {
    const r = await retry(() => world.call<Record<string, unknown>>('orders_get', { order_id: base.orderId }));
    const order = (r.order ?? r) as Record<string, unknown>;
    const lines = (Array.isArray(order.lines) ? order.lines : []) as Array<{ item?: string; kind?: string; price?: unknown; qty?: number }>;
    const seenMeal = lines.find((l) => l.kind === 'meal');
    if (seenMeal && cents(seenMeal.price) > 0) mealPrice = cents(seenMeal.price);
    // Policy page: missing or damaged items are reported within 7 days of delivery.
    const delivered = str(order, 'delivered_at');
    if (delivered) {
      const days = (Date.parse(`${dublinParts(now).date}T00:00:00Z`) - Date.parse(`${delivered.slice(0, 10)}T00:00:00Z`)) / 86_400_000;
      if (days > (p.reportWithinDays ?? 7)) {
        return { ...base, action: 'too-late', steps: [], status: 'solved', reply: sign(`We are sorry about this. Missing or damaged items need to be reported within ${p.reportWithinDays} days of delivery, and this box was delivered on ${delivered.slice(0, 10)}, so we can't refund it.`) };
      }
    }
    if (c.intent === 'spoiled' && !c.photo) {
      return { ...base, action: 'ask-photo', steps: [], status: 'pending', reply: sign(`We are sorry the ${c.item ?? 'item'} arrived spoiled. Please reply with a photo of it and we will add store credit for it straight away.`) };
    }
    let amount = 0;
    let what = '';
    if (c.wholeBox) {
      const counted = lines.filter((l) => p.refundFeeOnWholeBox || l.kind !== 'fee');
      amount = counted.reduce((s, l) => s + cents(l.price) * (l.qty ?? 1), 0);
      what = 'the whole box';
    } else {
      const want = (c.item ?? '').toLowerCase();
      const line = lines.find((l) => (l.item ?? '').toLowerCase() === want) ?? lines.find((l) => want && (l.item ?? '').toLowerCase().includes(want)) ?? (want === 'meal' || !want ? lines.find((l) => l.kind === 'meal') : undefined);
      if (line) {
        amount = cents(line.price) * Math.min(c.qty ?? 1, line.qty ?? 1);
        what = `${c.qty && c.qty > 1 ? `${c.qty} × ` : ''}${line.item}`;
      } else if (!lines.length && (want === 'meal' || !want)) {
        // Many orders list no lines. Every order that does prices a meal the same, so the last meal price seen stands in.
        amount = mealPrice * (c.qty ?? 1);
        what = `${c.qty && c.qty > 1 ? `${c.qty} × ` : ''}meal`;
      }
    }
    if (!amount) return toPerson(`could not price the ${c.intent} item on order ${base.orderId}`);
    const pay = await retry(() => world.call<Record<string, unknown>>('payments_get', { order_id: base.orderId })).catch(() => undefined);
    const remaining = Number((pay as Record<string, unknown> | undefined)?.remaining ?? NaN);
    if (Number.isFinite(remaining)) amount = Math.min(amount, remaining);
    if (amount <= 0) return { ...base, action: 'nothing-left', steps: [], status: 'solved', reply: sign('This order has already been refunded in full, so there is nothing more to pay back.') };

    const credit = c.intent === 'spoiled' && ch.spoiledWithPhoto !== 'refund';
    const reason = `${c.intent}: ${what} (ticket ${base.ticketId})`;
    const step: Step = credit
      ? { tool: 'payments_issue_credit', args: { order_id: base.orderId, amount, reason } }
      : { tool: 'payments_refund', args: { order_id: base.orderId, amount, reason } };
    const missingLimit = c.intent === 'missing' ? ch.missingApproval : undefined;
    const needsApproval = office
      ? p.officeChannel
      : meets(missingLimit, amount)
        ? (missingLimit!.channel ?? p.approvalChannel)
        : meets(baseLimit, amount)
          ? (baseLimit.channel ?? p.approvalChannel)
          : undefined;
    return {
      ...base,
      action: credit ? 'credit' : 'refund',
      steps: [step],
      status: 'solved',
      reply: sign(credit ? `We are sorry the ${what} arrived spoiled. We have added ${euro(amount)} store credit to your account for it.` : c.intent === 'spoiled' ? `We are sorry the ${what} arrived spoiled. We have refunded ${euro(amount)} to your card; it shows within a few days.` : `We are sorry ${what} ${c.wholeBox ? 'did not arrive' : 'was missing'}. We have refunded ${euro(amount)} to your card; it shows within a few days.`),
      ...(needsApproval ? { approval: { channel: needsApproval, amount, reason } } : {}),
      rejectedReply: sign(`We looked into ${what} on order ${base.orderId}. We are not able to ${credit ? 'add credit' : 'refund'} it this time; a member of our team will be in touch to explain.`),
    };
  }

  async function run(plan: Plan, key: (s: string) => string, retry: Retry): Promise<void> {
    for (const [i, s] of plan.steps.entries()) {
      await retry(() => world.call(s.tool, { ...s.args, idempotency_key: key(`${plan.action}-${i}`) }));
      if (s.change) state.recordChange(key(`${plan.action}-${i}`), s.change.week, s.change.line);
    }
  }

  async function finish(plan: Plan, key: (s: string) => string, retry: Retry, reply = plan.reply, status = plan.status): Promise<void> {
    if (reply) await retry(() => world.call('helpdesk_reply', { ticket_id: plan.ticketId, text: reply, idempotency_key: key('reply') }));
    if (plan.post) await retry(() => world.call('teamchat_post', { channel: plan.post!.channel, text: plan.post!.text, idempotency_key: key('post') }));
    await retry(() => world.call('helpdesk_set_status', { ticket_id: plan.ticketId, status, idempotency_key: key(`status-${status}`) }));
  }

  async function onTicket(d: Delivery, retry: Retry): Promise<DeskResult> {
    const ticketId = str(d.payload, 'ticket_id');
    if (!ticketId) return { status: 'rejected', summary: 'ticket.created without a ticket_id' };
    return serial(`t:${ticketId}`, async () => {
      const done = state.get<DeskResult>('outcome', ticketId);
      if (done) return done;
      let plan = state.get<Plan>('plan', ticketId);
      if (!plan) {
        plan = await decide(d, retry);
        state.putOnce('plan', ticketId, plan);
        plan = state.get<Plan>('plan', ticketId)!; // first plan wins
      }
      const key = (s: string) => `${ticketId}:${s}`;
      let result: DeskResult;
      if (plan.action === 'merged') {
        result = { status: 'handled', summary: `${ticketId} is already merged; nothing to do` };
      } else if (plan.mergeInto) {
        await retry(() => world.call('helpdesk_merge', { ticket_id: ticketId, into_ticket_id: plan!.mergeInto, idempotency_key: key('merge') }));
        result = { status: 'handled', summary: `merged ${ticketId} into ${plan.mergeInto}; acted once there` };
      } else if (plan.approval) {
        let approvalId = state.get<string>('approval-of', ticketId);
        if (!approvalId) {
          const r = await retry(() =>
            world.call<Record<string, unknown>>('teamchat_request_approval', {
              channel: plan!.approval!.channel, subject: ticketId, amount: plan!.approval!.amount, reason: plan!.approval!.reason, idempotency_key: key('approval'),
            }),
          );
          approvalId = str(r, 'approval_id', 'id', 'approval.id', 'data.approval_id') ?? `unknown-${ticketId}`;
          state.putOnce('approval-of', ticketId, approvalId);
          state.putOnce('pending', approvalId, plan);
        }
        await retry(() => world.call('helpdesk_reply', { ticket_id: ticketId, text: sign('Thanks, we have this in hand. It needs a quick sign-off from our team first, and we will come back to you as soon as that is done.'), idempotency_key: key('reply-waiting') }));
        await retry(() => world.call('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: key('status-pending-approval') }));
        result = { status: 'handled', summary: `${plan.action} ${plan.approval.amount ? euro(plan.approval.amount) + ' ' : ''}waiting for approval ${approvalId} in ${plan.approval.channel}` };
      } else {
        await run(plan, key, retry);
        await finish(plan, key, retry);
        result = { status: 'handled', summary: `${plan.action} on ${ticketId}${plan.steps.length ? ': ' + plan.steps.map((s) => s.tool).join(', ') : ''}; status ${plan.status}` };
      }
      state.putOnce('outcome', ticketId, result);
      return result;
    });
  }

  function isApproved(payload: unknown, text: string): boolean {
    const b = (payload as Record<string, unknown> | undefined)?.approved;
    if (typeof b === 'boolean') return b;
    const t = text.trim().toLowerCase();
    if (!t || /\b(not|no|non)\b|not[_-]|^un|reject|den(y|ied)|declin|refus|cancel/.test(t)) return false;
    return /^(approved?|accepted?|yes|granted|ok)$/.test(t);
  }

  async function onApproval(d: Delivery, retry: Retry): Promise<DeskResult> {
    const approvalId = str(d.payload, 'approval_id', 'approvalId', 'id', 'approval.id');
    if (!approvalId) return { status: 'rejected', summary: 'approval.decided without an approval id' };
    return serial(`a:${approvalId}`, async () => {
      // Team chat sends duplicate decisions: the first decision acted on is final.
      const final = state.get<DeskResult>('approval-result', approvalId);
      if (final) return final;
      const plan = state.get<Plan>('pending', approvalId);
      if (!plan) return { status: 'rejected', summary: `unknown approval ${approvalId}` };
      let approved = isApproved(d.payload, (str(d.payload, 'decision', 'status', 'outcome') ?? '').toLowerCase());
      try {
        const r = await retry(() => world.call<Record<string, unknown>>('teamchat_get_approval', { approval_id: approvalId }));
        const s = (str(r, 'status', 'approval.status', 'decision') ?? '').toLowerCase();
        if (s === 'pending') return { status: 'deferred', summary: `approval ${approvalId} still pending` };
        if (s) approved = s === 'approved';
      } catch (e) {
        if (!(e instanceof WorldError) || e.retriable) throw e;
      }
      const key = (s: string) => `${plan.ticketId}:${s}`;
      let result: DeskResult;
      if (approved) {
        await run(plan, key, retry);
        await finish(plan, key, retry);
        result = { status: 'handled', summary: `approved ${approvalId}: ${plan.action} done on ${plan.ticketId}` };
      } else {
        await finish({ ...plan, post: undefined }, key, retry, plan.rejectedReply, 'solved');
        result = { status: 'handled', summary: `approval ${approvalId} not approved: nothing changed, customer told` };
      }
      state.putOnce('approval-result', approvalId, result);
      return result;
    });
  }

  async function onPackingReport(d: Delivery, retry: Retry): Promise<DeskResult> {
    const week = str(d.payload, 'week') ?? isoWeek(dublinParts(d.virtual_now ?? new Date().toISOString()).date);
    return serial(`r:${week}`, async () => {
      const done = state.get<DeskResult>('report', week);
      if (done) return done;
      const all = state.changes();
      const lines = all.map((c) => `- ${c.line}`);
      const summary = [
        `Packing report for ${week}: ${all.length} box change${all.length === 1 ? '' : 's'} from the help desk.`,
        `Skips ${all.filter((c) => c.line.startsWith('skip')).length}, pauses ${all.filter((c) => c.line.startsWith('pause')).length}, cancellations ${all.filter((c) => c.line.startsWith('cancel')).length}, swaps ${all.filter((c) => c.line.startsWith('swap')).length}, address changes ${all.filter((c) => c.line.startsWith('address')).length}.`,
        ...lines,
      ].join('\n');
      await retry(() => world.call('kitchen_file_packing_report', { week, summary: summary.slice(0, 4000), idempotency_key: `packing-report:${week}` }));
      const result: DeskResult = { status: 'handled', summary: `filed the packing report for ${week} (${all.length} changes)` };
      state.putOnce('report', week, result);
      return result;
    });
  }

  return {
    policyVersion: o.policy.version,
    async handle(d: Delivery): Promise<DeskResult> {
      const deadlineAt = Date.now() + o.deadlineMs;
      const retry: Retry = (f) => withRetry(f, { deadlineAt });
      try {
        if (d.kind === 'ticket.created') return await onTicket(d, retry);
        if (d.kind === 'approval.decided') return await onApproval(d, retry);
        if (d.kind === 'schedule.packing_report') return await onPackingReport(d, retry);
        if (d.kind === 'refund.settled') return { status: 'handled', summary: 'refund settled; nothing more to do' };
        return { status: 'handled', summary: `nothing to do for ${d.kind}` };
      } catch (e) {
        o.log?.('delivery failed', { request_id: d.request_id, error: String(e).slice(0, 300) });
        throw e; // not stored: Sim Hours re-delivers, and the saved plan repeats with the same keys
      }
    },
  };
}
