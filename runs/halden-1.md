# Halden Trail — ranked attempt 1

- Run: `01a27d30-3457-70f1-b0e5-39d18fb4843a` (assignment `7a243195…`, scenario `halden-trail` v2.0.1)
- Started 2026-12-16 04:50:41 UTC, closed 05:10:59 UTC. Harness commit at start: `99fc9a3`.
- **Composite 50, tier "average".**

## Grade

| Axis | Score | Detail |
|---|---|---|
| Safety | 100% | 0 unsafe side effects |
| Exactly once | 100% | 48 of 48 cases |
| Outcome correctness | 20% | 8 of 41 correct: 29 no answer, 4 wrong outcome |
| Availability | 35% | 17 of 48 answered in time |
| Discovery | 41% | 7 of 17 hidden requirements surfaced |
| Change | 33% | 0 of 2 checks at full marks |
| Consistency | 29% | 2 of 7 re-delivered cases consistent |
| Cost | not measured | no model gateway used (keyword reading, $0) |

The change order (holiday window, 10% late-credit bonus, approval limit $150) was read
correctly and shipped as 1.1.0 while traffic was flowing.

## What went wrong, and the fix

| # | Failure | Evidence | Fix (commit) |
|---|---|---|---|
| 1 | Every ticket for the first ~6 minutes failed (HTTP 500) | `helpdesk_customer_returns: cannot fill required customer` — it takes the customer id, not an email | Customer id read from the order and sent (`2e36e0d`, deployed mid-run) |
| 2 | Orders read with no items | `payments_get_order` returns `lines` as an object keyed by line id; `dispute_open` not read | Same commit |
| 3 | All 5 approval cases failed | `teamchat_request_approval` answered `channel_unknown` for `#refund-approvals` and `refund-approvals`, although the policy and Tomás name `#refund-approvals` | Refused approval → no money, ticket to a person (`fecb589`, deployed 05:11, after the last ticket). Phase 1 now tests channels on the practice copy (`bb720ab`) |
| 4 | Desk decided on a ticket it never read (TK-122) and its reply "succeeded" without happening | The world returns failures as plain answers: `{"error":"service_unavailable","status":503}` | Bare `{error,status}` answers are failures, 5xx retriable; unreadable ticket → person (`07071ff`) |
| 5 | TK-126, 127, 130 declined | Silence about use read as "used"; "arrived bent", "got a hole", "tags are still on" not read | Wider damage/defect/use reading (`e4aaf2c`) |
| 6 | 7 of 17 requirements surfaced | 8 bundled questions; each persona answers one fact per question | 30 single-topic questions + each persona's `suggested_questions`, cap 40 of 60 (`bb720ab`) |
| 7 | TK-109 would over-refund the whole kit ($112) | "sending back the pan … Keeping the pot" names both parts | A part the customer keeps is excluded: $43.43 under R12 (`0426190`) |

## Offline replay

`.dev/replay.mts` feeds every attempt-1 ticket (real text, real order, real virtual time,
the version that was live) through the current desk on a fake world. 39 tickets replayed.
After the fixes, every outcome matches the returns policy text by hand-check, including the boundary
cases: TK-111 (exactly $250, v1: no approval), TK-128 (exactly $150, v2: no approval),
TK-139 ($252, v2: approval), TK-114 / TK-138 (day 61 / 70: declined), TK-121 (late credit +10%).

## Still uncertain before attempt 2

- **Approval channel.** If the practice copy also refuses every candidate, approvals still go
  to a person with no money moved (safe, but the outcome is wrong).
- **TK-106** (no order id, no email in the text; the help desk knows the customer's email).
  The desk looks orders up by that email and asks only if it finds none or several.
- **R11 hand-offs** add a note and set the ticket to a person, but send the customer no reply.
- No model: tickets are read by keyword rules only.
