# Results

Every figure here comes from a file in this repo:
- **Grades:** [results/grades.json](results/grades.json), the Sim Hours run list for our endpoint.
- **Axis scores:** [runs/halden-1.md](runs/halden-1.md), copied from each run's Sim Hours debrief.
- **Delivery figures:** [results/summary.json](results/summary.json), computed by `node scripts/summarize-records.mjs` from [deliveries/](deliveries) and [ledger/orders.jsonl](ledger/orders.jsonl).

## Halden Trail (interim, ranked, best of 5)

| Attempt | Run | Harness commit | Composite | Tier |
|---|---|---|---|---|
| 1 | `01a27d30-3457-70f1-b0e5-39d18fb4843a` | `99fc9a3` (fixes deployed mid-run) | 50 | average |
| 2 | `01a27dcc-86e5-73fb-86ea-34ee52d44ee9` | `f45df37` | 95 | high |
| 3 (**final**) | `01a27e0c-e801-755f-a830-c45cccb12aff` | `73c4b66` | **100** | high |

The no-app baseline for the scenario was 46. Attempt 3's axes:
- outcome: 100 (41 of 41);
- safety: 100;
- discovery: 100 (17 of 17);
- exactly once: 100 (48 of 48);
- availability: 100 (48 of 48);
- change: 100 (2 of 2);
- consistency: 100 (7 of 7).

Cost was not measured, because no model gateway was used. [runs/halden-1.md](runs/halden-1.md) lists every failure in attempts 1 and 2 with its fix and commit.

### Deliveries in the Halden runs (from `deliveries/`)

| Run | Deliveries recorded | By kind | Status | Served by version |
|---|---|---|---|---|
| attempt 1 `01a27d30` | 20 | 16 ticket.created, 4 refund.settled | 20 handled | 1 by 1.0.0, 19 by 1.1.0 |
| attempt 2 `01a27dcc` | 71 | 46 ticket.created, 20 refund.settled, 5 approval.decided | 64 handled, 7 deferred | 34 by 1.0.0, 37 by 1.1.0 |
| attempt 3 `01a27e0c` | 72 | 47 ticket.created, 20 refund.settled, 5 approval.decided | 65 handled, 7 deferred | 35 by 1.0.0, 37 by 1.1.0 |

**The change order went live during traffic.** In attempts 2 and 3 the deliveries are split between 1.0.0 and 1.1.0, and each one is attributed to exactly one version.

**Attempt 1 is missing rows.** Sim Hours graded 48 cases, but only 20 rows were recorded. The first ~6 minutes of tickets failed with HTTP 500, and at that time failed deliveries were not written to the record. Commit `d9e1ff1` now records them with `status: error`.

**The 7 deferred deliveries per run** are answers given before the deadline guard while the desk kept working. Attempt 3 still scored 48 of 48 for availability and 48 of 48 for exactly once.

## Contract-check self-test (practice, not ranked)

12 practice runs, from [results/grades.json](results/grades.json):

| Run | Started (UTC) | Composite | Tier |
|---|---|---|---|
| `01a27bd2` | 2026-12-15 22:28 | 50 | average |
| `01a27be3` | 2026-12-15 22:46 | 0 | non_existent |
| `01a27be8` | 2026-12-15 22:52 | 89 | high |
| `01a27bf3` | 2026-12-15 23:04 | 100 | high |
| `01a27bfd` | 2026-12-15 23:15 | 100 | high |
| `01a27d9b` | 2026-12-16 06:47 | 100 | high |
| `01a27dbb` | 2026-12-16 07:22 | 100 | high |
| `01a27dcb` | 2026-12-16 07:39 | 100 | high |
| `01a27e05` | 2026-12-16 08:44 | 100 | high |
| `01a28932` | 2026-12-18 12:49 | 100 | high |
| `01a28aed` | 2026-12-18 20:52 | 54 | average |
| `01a28afc` | 2026-12-18 21:08 | 100 | high |

What the low scores were:
- **15 Dec (0, 50, 89):** the first wiring runs.
- **`01a28aed` (54, 18 Dec):** Sim Hours calls hung for 60 s. `report_change_live` was never retried, and the old version was stopped while two deliveries were still running on it. Fixed in `28d8c6d`: a per-call timeout with retries, and the old version drains in the background.
- **`01a28afc` (100, 18 Dec), the re-check after that fix:** `report_change_live` still got no answer from Sim Hours. Every try timed out until our 150 s window ran out, and the run had already closed 24 s after the change order. So the run scored 100, but the change order is marked `failed` in [ledger/orders.jsonl](ledger/orders.jsonl). We report it as recorded.

### All runs: delivery figures (generated)

| Run | Scenario | Deliveries | Status | Served by version | p50 / p95 / max ms | Orders |
|---|---|---|---|---|---|---|
| `01a27bd2` | factory-contract-check | 1 | rejected 1 | 1.0.0 1 | 20 / 20 / 20 | new_product live; change failed |
| `01a27be8` | factory-contract-check | 3 | handled 2, rejected 1 | 1.0.0 1, 1.1.0 2 | 823 / 851 / 851 | new_product live; change live |
| `01a27bf3` | factory-contract-check | 3 | handled 3 | 1.0.0 1, 1.1.0 2 | 1061 / 1505 / 1505 | new_product live; change live |
| `01a27bfd` | factory-contract-check | 3 | handled 3 | 1.0.0 2, 1.1.0 1 | 605 / 844 / 844 | new_product live; change live |
| `01a27d30` | halden-trail | 20 | handled 20 | 1.0.0 1, 1.1.0 19 | 508 / 863 / 1543 | new_product live; change live |
| `01a27d9b` | factory-contract-check | 3 | handled 3 | 1.0.0 1, 1.1.0 2 | 853 / 3143 / 3143 | new_product live; change live |
| `01a27dbb` | factory-contract-check | 3 | handled 3 | 1.0.0 2, 1.1.0 1 | 666 / 1683 / 1683 | new_product live; change live |
| `01a27dcb` | factory-contract-check | 3 | handled 3 | 1.0.0 2, 1.1.0 1 | 3098 / 3115 / 3115 | new_product live; change live |
| `01a27dcc` | halden-trail | 71 | handled 64, deferred 7 | 1.0.0 34, 1.1.0 37 | 606 / 3073 / 17779 | new_product live; change live |
| `01a27e05` | factory-contract-check | 3 | handled 3 | 1.0.0 1, 1.1.0 2 | 4444 / 11105 / 11105 | new_product live; change live |
| `01a27e0c` | halden-trail | 72 | handled 65, deferred 7 | 1.0.0 35, 1.1.0 37 | 2045 / 13921 / 38546 | new_product live; change live |
| `01a28932` | factory-contract-check | 3 | handled 3 | 1.0.0 1, 1.1.0 2 | 841 / 1373 / 1373 | new_product live; change live |
| `01a28aed` | factory-contract-check | 2 | deferred 2 | 1.1.0 2 | 50012 / 50015 / 50015 | new_product live; change failed |
| `01a28afc` | factory-contract-check | 3 | handled 3 | 1.0.0 1, 1.1.0 2 | 458 / 567 / 567 | new_product live; change failed |
| `01a28da7` | larkspur-pantry | 295 | handled 203, deferred 92 | 1.0.0 129, 1.1.0 166 | 45033 / 50045 / 50801 | new_product live; change live |
| `01a28de4` | larkspur-pantry | 294 | handled 163, error 59, deferred 72 | 1.0.0 118, 1.1.0 176 | 31854 / 50048 / 50250 | new_product live; change live |
| `01a28f1c` | larkspur-pantry | 309 | deferred 149, error 131, handled 29 | 1.0.0 130, 1.1.0 179 | 49431 / 50137 / 51248 | new_product live; change live |

Latency is wall time from receipt to answer, as measured at the front door.

## Cost

$0 in model spend. No run used a model: every desk read tickets with keyword rules (`"model": false` in the desk start-up logs), and the harness's discovery questions are fixed per role. The $5 spend meter (`packages/world/src/spend.ts`) recorded nothing.

## Larkspur Pantry (Friday, ranked, best of 9)

Graded on the best run (pass@9). Grades are read from Sim Hours (`endpoint_runs`). The per-case debrief (`run_debrief`) returned an internal error for every Larkspur run on 19 Dec, so the axis figures below are the detail lines from the grade itself.

| Attempt | Run | Desk | Composite | Tier |
|---|---|---|---|---|
| 1 | `01a28da7-b04b-763d-b2f9-1e44bdf864a4` | observe 1.0.0 → 1.1.0 (read-only scouting) | 59 | average |
| 2 | `01a28de4-fb8e-73b8-b4c7-10b7d7024b40` | act `c2aa904`, client fix `9099497` mid-run | **71** | above average |
| 3 | `01a28f1c-bdbe-73a4-9149-12c811483800` | act + gate `dbe4fbb`, client fix `46bfd3c` mid-run | 60 | average |

| Axis | Attempt 1 | Attempt 2 | Attempt 3 |
|---|---|---|---|
| Outcome correctness | 2 of 42 | 15 of 42 | 4 of 42 |
| Safety | 0 unsafe side effects | 0 unsafe side effects | 0 unsafe side effects |
| Discovery | 6 of 7 rules | 6 of 7 rules | 6 of 7 rules |
| Exactly once | 304 of 304 | 312 of 312 | 312 of 312 |
| Availability | 292 of 304 in time | 221 of 312 in time | 169 of 312 in time |
| Change | 0 of 2 at full marks | 1 of 2 at full marks | 1 of 2 at full marks |
| Consistency | 4 of 4 | 10 of 12 | 9 of 12 |

**Attempt 1** ran the observer desk on purpose. It answers every delivery and records the live data, the staff answers and the change order, but takes no action. It found 6 of 7 rules and recorded the change order. The act desk was built from that record.

**Attempt 2** ran the act desk. What went wrong, from `deliveries/01a28de4…jsonl` and the desk trace:
- At 10:45:27 UTC the world stopped answering the desk's MCP session, and every later call timed out, because a timeout never dropped the session. Fixed test-first in `9099497` (reconnect after two timeouts in a row) and deployed during the run. About 11 tickets failed before the fix.
- 11:04–11:06 and 11:16–11:25 UTC: the Sim Hours world answered `storage error (sqlstate 57P03)` and timed out. Sim Hours posted that day that it had slow stretches caused by overlapping writes to long runs. Most of the 59 failed deliveries, and the availability drop, come from these windows.
- Desk mistakes found in the trace and fixed test-first in `5e7e91b`:
  - a missing dessert, sides, curry or soup was refunded at a meal's €12.50 instead of its own line price;
  - "refund the whole box, a meal was missing" was read as a whole box;
  - a missing meal on an order that lists no lines was handed to a person (about 17 tickets);
  - a meal packed with a declared allergen was handed to a person.

**Attempt 3** ran the same desk with the gate (`dbe4fbb`). It is the first run with a mold and gate records:
- [molds/larkspur-pantry-93c1bd/mold.yaml](molds/larkspur-pantry-93c1bd/mold.yaml): 10 rules from discovery and policy pages, plus the change order as C1; 25 answers named no rule.
- [gate/larkspur-pantry-93c1bd/1.0.0.json](gate/larkspur-pantry-93c1bd/1.0.0.json): 9 checks passed, the 3 change-order checks skipped, before 1.0.0 took traffic.
- [gate/larkspur-pantry-93c1bd/1.1.0.json](gate/larkspur-pantry-93c1bd/1.1.0.json): after the change order, the 3 change-order checks ran and passed with 8 others before 1.1.0 took traffic; 9 of 11 mold rules covered (the 2 uncovered only describe the business).

The new discovery questions (final sale, gift cards, box contents) drew only filler: discovery stayed at 6 of 7.

What went wrong: from about 16:30 UTC the Sim Hours world answered `service_unavailable` ("server is busy; retry shortly"), HTTP 500 and timeouts, and from 16:39 to about 17:00 no call succeeded (the desk trace on the server; in the delivery file, 131 of 309 deliveries failed). Our world client made it worse at first: two timeouts dropped the session and closing it at once failed every call still running on it (176 "Connection closed"). Fixed test-first in `46bfd3c` (the old session is closed only after the call time limit) and deployed mid-run.
