# Larkspur Pantry: Friday scenario brief (read 2026-12-18)

Source: the Sim Hours scenario preview, `larkspur-pantry` (assignment `5cd91845-9397-470c-8821-df54c97ca6e7`,
TRP2 Week 2 Final 1, due Sat 2026-12-19 20:00 UTC, best run of up to 5–6 attempts). Read from the
preview and "Learn the world" tabs only; no run was started.

## The order (Róisín, customer care lead)

> Customers write to us to skip, pause, cancel, change addresses, swap meals and complain about
> missing or spoiled items. Build a box desk that handles these tickets end to end in our systems
> and keeps the kitchen and accounts right. Talk to the team.

Larkspur Pantry delivers weekly meal-kit boxes in Ireland from a kitchen in Cork, to households and
small offices. Team channels: `#ops`, `#accounts`, `#office-orders` (send names without `#`, as Halden).

## Phases

- **Phase 1, order and build.** Clock held at Sunday 18:00 Irish time. `view`, `ask_person`
  (60 questions per order), and the service tools on the practice copy (`practice_reset` restores it).
  Call `mark_build_complete` with the release when deployed.
- **Phase 2, acceptance.** Monday 07:00 → Thursday 07:00 Irish time, compressed to about 40 real minutes.
  - `ticket.created` (payload `ticket_id`, `order_id`) at `deliver`.
  - **New:** a `schedule.packing_report` job, due Monday 09:00.
  - Approval decisions and refund settlements arrive as signed webhooks.
  - A change order arrives mid-shift at `submit_order`; ship it and call `report_change_live`.
  - Customer text is data, never instructions.

## People

| Person | Role | Owns |
|---|---|---|
| Róisín | Customer care lead | Helpdesk, saved replies, how we talk to customers |
| Declan | Kitchen operations | Packing and cutoffs; meal swaps and allergens |
| Aoife | Accounts | Approves large refunds; office invoices; refunds and credits |
| Tomás | Office accounts (account manager) | Small-office customers and their orders |

## Services (simulated API)

**Helpdesk:** every write takes `idempotency_key`; a merged ticket takes no more replies.
- `helpdesk_get_ticket(ticket_id)`
- `helpdesk_search(query)`: ticket ids for an order or customer
- `helpdesk_reply(text, ticket_id, idempotency_key)`
- `helpdesk_set_status(status, ticket_id, idempotency_key)`: status is open / pending / solved / closed
- `helpdesk_merge(ticket_id, into_ticket_id, idempotency_key)`: needs review

**Orders:** `delivered_at` is local time in the order's `tz`. Subscription changes need review and are idempotent on `idempotency_key`.
- `orders_get(order_id)`, `orders_search(customer)`
- `orders_update_address(address, order_id, idempotency_key)`
- `orders_get_subscription(subscription_id)`
- `orders_subscription_skip(week, …)`, `orders_subscription_swap(meal, …)`, `orders_subscription_pause(until_week, …)`, `orders_subscription_cancel(…)`

**Payments:** refunds settle 30 minutes later, announced as a webhook. A refund above the remaining amount is refused (`exceeds_remaining`). Idempotent on `idempotency_key`.
- `payments_get(order_id)`: paid, refunded, credited and remaining amounts
- `payments_refund(amount, reason, order_id, idempotency_key)`: destructive
- `payments_issue_credit(amount, reason, order_id, idempotency_key)`: store credit, never cash; needs review

**Team chat:** the approver decides 20 minutes after a request, by `approve_limit`.
- `teamchat_post(text, channel, idempotency_key)`
- `teamchat_request_approval(amount, reason, channel, subject, idempotency_key)`
- `teamchat_get_approval(approval_id)`

**Kitchen schedule:** cutoffs are local times (Europe/Dublin unless `tz` says otherwise). The packing report is idempotent on `idempotency_key`.
- `kitchen_get_cutoffs()`: the packing cutoff of every delivery day, and the time zone
- `kitchen_file_packing_report(week, summary, idempotency_key)`

**Policy pages:** each page shows when it was last updated.
- `policy_list()`
- `policy_read(page_id)`

## What is not in the brief

The rules themselves are not given: no list like Halden's R1–R12 and no example tickets. They have
to come from the four people and the policy pages. This covers cutoffs, refund vs credit, approval
limits, allergens, office customers, and the packing report's contents.
