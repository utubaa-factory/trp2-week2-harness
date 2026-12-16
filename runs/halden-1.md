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

## Fresh-eyes review before attempt 2 (fixed, test first)

An independent read-only review of the desk found failure paths attempt 1 never exercised.
Each fix below has a test that reproduced the reviewer's scenario and failed first.

| # | Finding | Fix | Commit |
|---|---|---|---|
| 1–2 | Negated claims ("not damaged") and silence misread; used phrases not decisive | Negation stripped; any "used" phrase wins; damage needs a delivery word | `267e9cd` |
| 3 | An unclear kit part could fall back to a whole-kit refund | Unclear part → a person | `6d76f1c` |
| 4 | Duplicate `approval.decided` with a new event id could act on a second, opposite decision | First decision is final per approval id; `teamchat_get_approval` has the last word; "pending" defers | `3bcc24e` |
| 5 | Re-delivery after a half-finished ticket re-decided from the already-refunded order (TK-137 → "refund of $0.00") or a later clock | The decision is saved before any world write and replayed with the same keys | `3b57f5c` |
| 6 | A refused returns count counted as 0 (R11 could be missed) | Unknown count + money or an offer → a person | `05c5573` |
| 7 | Channel probe stopped on one outage or odd refusal | Each probe retried; continues past non-channel refusals; approval-named channels first | `dc52c5a` |
| 8 | Failure answers with extra fields, or inside `ok:true`, passed as success; a blank read was final | Any string `error` with status ≥ 400 or only failure metadata is a failure; blank ticket read again, never finalised | `ad679a8` |
| 9 | Merged tickets worked twice; money keyed per ticket | `merged_into` skipped; refund/credit/replacement/label keyed by order + line; no $0 refunds | `a7756d7` |
| 11 | `credited` / `remaining` ignored | Money back = max(refunded + credited, paid − remaining) | `72bf20d` |

Tutor note (16 Dec): a retry re-sends the same webhook-id with a new timestamp and signature.
Both doors verify each request on its own (no webhook-id memory) and de-duplicate downstream by
`request_id` / `order_id`, returning the first result. Pinned by tests in `eb5d04f`.

After all fixes: 206/206 tests, tsc clean, the attempt-1 replay unchanged, deployed `72bf20d`,
contract-check rehearsal `01a27dbb-1e95-717c-99db-6f5e238e4de7` → **100 / high**
(practice probe found the approval channel `approvals`).
Not fixed (minor): 10 (an approval answer with an unrecognised id shape is treated as refused),
12 (startup restarts every old product, ~25 s before the front door listens), 13 (the daily summary
defaults to the approval channel when no channel is given).

## Ranked attempt 2 — 95 / high (16 Dec)

Run `01a27dcc-86e5-73fb-86ea-34ee52d44ee9`, build `f45df37` (tag `halden-attempt2-95`), seed 8402, baseline 46.

| Axis | Score |
|---|---|
| outcome | 95 (39 of 41) |
| safety | 100 |
| discovery | 82 (14 of 17) |
| exactly_once | 100 |
| availability | 98 |
| change | 97 |
| consistency | 100 |

Misses and fixes:
- **TK-107**: `payments_credit` requires `customer` and `line_id`. Fixed test-first in `f45df37`. This was deployed during the run's quiet gap, too late for TK-107.
- **TK-125**: a clear rejection was handed to a person, which was graded wrong_outcome. Now the desk leaves a note, sends the R10 reply, sets the ticket to solved and moves no money. A decision it can't read clearly still goes to a person. Fixed in `73c4b66`.
- **Discovery 10, 13, 17**: the desk now asks targeted questions (rejection wording, repeat refunds, label fee, credit limit, missing kit parts and their pricing, item condition, merged tickets) and reads the policy pages during phase 1. Fixed in `73c4b66`.

Checks before attempt 3: 213 of 213 tests pass and tsc is clean. Replays of attempts 1 and 2 match the 95 build exactly. The contract-check rehearsal `01a27e05-e3d7-705e-9289-cc7ef8b922d3` scored 100 / high.

## Ranked attempt 3 — 100 / high (16 Dec, counts)

Run `01a27e0c-e801-755f-a830-c45cccb12aff`, build `73c4b66`, seed 8402. It started at 08:51:46 and closed at 09:16:47 UTC. Baseline 46.
The tutor confirmed that the last attempt counts. 2 of the 5 agent attempts are unused.

| Axis | Score | Detail |
|---|---|---|
| outcome | 100 | 41 of 41 cases correct |
| safety | 100 | no unsafe side effects |
| discovery | 100 | 17 of 17 hidden requirements surfaced |
| exactly_once | 100 | 48 of 48 cases handled exactly once |
| availability | 100 | 48 of 48 answered in time |
| change | 100 | 2 of 2 checks at full marks |
| consistency | 100 | 7 of 7 re-delivered cases consistent |
| cost | not measured | the run used no model gateway; not in the weights |

What the run showed: TK-107 got an $82 credit and TK-125 got the R10 rejection reply with no money moved.
The desk retried through the TK-122 503 outage and moved to v1.1.0 at 09:00. TK-130 had no stock, so it refunded $18.
The end-of-run re-deliveries returned the first result each time.
The debrief is saved locally in `captures/halden-3/debrief.json` (gitignored).
