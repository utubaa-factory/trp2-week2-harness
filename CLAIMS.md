# Claims

Each claim names the file that backs it. A claim with no file behind it is not made.

## What the harness does

| # | Claim | Evidence |
|---|---|---|
| C1 | The harness serves Factory contract v1 at `https://harness.utubaasystems.com/mcp` and passes Sim Hours's contract check. | `src/frontdoor/`; contract-check runs in [results/grades.json](results/grades.json) |
| C2 | Every front-door request is checked for the bearer secret and an HMAC signature over the raw body. Each request is verified on its own. | `src/frontdoor/signature.ts`, `test/signature.test.ts`, `test/signature-std.test.ts` |
| C3 | Orders are durable and idempotent: a repeated `submit_order` returns the first answer, and a restart resumes. | `src/orders/store.ts`, `test/orders.test.ts` |
| C4 | Discovery: the harness asks each persona single-topic questions for their role, within the 60-question budget per order (46 for Halden attempt 3, 45 for each Larkspur order), and records every question and answer verbatim. | `src/orders/haldenQuestions.ts`, `src/orders/larkspurQuestions.ts`, [conversations/](conversations) |
| C5 | Halden attempt 3 surfaced 17 of 17 hidden requirements. | [runs/halden-1.md](runs/halden-1.md) (debrief axes), [conversations/halden-trail-41ae2d/](conversations/halden-trail-41ae2d) |
| C6 | The approval channel is learned by testing candidates on the practice copy of the world, never assumed. | `src/orders/interimRunner.ts` (`learnApprovalChannel`), `test/runner.test.ts` |
| C7 | Each delivery is answered exactly once, by exactly one version, including during a version switch. | `src/traffic/channel.ts`, `test/traffic.test.ts` ("switch under load"); Halden attempt 3: 48 of 48 exactly once ([runs/halden-1.md](runs/halden-1.md)) |
| C8 | Change orders ship as a new version beside the live one, with no traffic dropped. | [deliveries/01a27e0c-e801-755f-a830-c45cccb12aff.jsonl](deliveries/01a27e0c-e801-755f-a830-c45cccb12aff.jsonl) (35 deliveries by 1.0.0, then 37 by 1.1.0); [ledger/versions.jsonl](ledger/versions.jsonl) |
| C9 | Every side-effecting desk call carries a deterministic idempotency key, and decisions are saved before the first world write. | `apps/halden-desk/src/world-adapter.ts`, `apps/halden-desk/src/handlers.ts`, `apps/halden-desk/test/` |
| C10 | Every product gets its own repo in `utubaa-factory`. The harness's GitHub App (`trp2-harness[bot]`) creates it, opens issues per stage, and commits each stage's files. | `src/github/`, `test/github-app.test.ts`, `test/product-ledger.test.ts`; e.g. [utubaa-factory/contract-check-shop-90af69](https://github.com/utubaa-factory/contract-check-shop-90af69); [RELEASES.md](RELEASES.md) |
| C11 | Halden Trail: 100 / high on the final ranked attempt. | [results/grades.json](results/grades.json), [runs/halden-1.md](runs/halden-1.md) |
| C12 | Model spend: $0. No run used a model. | [RESULTS.md](RESULTS.md#cost); `apps/halden-desk/src/main.ts` (model only with `ANTHROPIC_API_KEY`, unset on the server) |
| C13 | No secret is in git. World tokens in the exported ledger are redacted. | `.gitignore`; `scripts/export-records.mjs` (redaction); [ledger/orders.jsonl](ledger/orders.jsonl) (`"[redacted]"`) |
| C14 | Larkspur Pantry: best ranked attempt 71 / above average (attempt 2 of 3), up from 59 on the read-only scouting attempt; attempt 3 scored 60 during a Sim Hours outage. | [results/grades.json](results/grades.json), [RESULTS.md](RESULTS.md#larkspur-pantry-friday-ranked-best-of-9), [deliveries/01a28de4-fb8e-73b8-b4c7-10b7d7024b40.jsonl](deliveries/01a28de4-fb8e-73b8-b4c7-10b7d7024b40.jsonl) |
| C15 | The records agree with each other: the ledger holds exactly the handled deliveries of every run, every delivery names a recorded version, the generated tables and RELEASES.md match their scripts, every grade is in RESULTS.md, and every file and commit these documents cite exists. | `scripts/verify-records.mjs` (`node scripts/verify-records.mjs`, exits 1 on any mismatch) |
| C16 | Before a version takes traffic, the harness runs its desk's checks against it and switches it live only if they pass; a refused change leaves the old version live. | [gate/larkspur-pantry-93c1bd/](gate/larkspur-pantry-93c1bd) (attempt 3: 1.0.0 and the change order's 1.1.0 both gated); `src/gate/gate.ts`, `src/gate/runChecks.ts`, `src/orders/interimRunner.ts` (`gateOrRefuse`), `checks/larkspur/index.ts`, `test/gate.test.ts`, `test/runner.test.ts` ("the gate refusing a change …") |
| C17 | The harness writes each product's mold: every rule-bearing answer, policy page and change order verbatim, with the persona and question, page or order it came from. | [molds/larkspur-pantry-93c1bd/mold.yaml](molds/larkspur-pantry-93c1bd/mold.yaml); `src/gate/mold.ts`, `test/gate.test.ts` (built from [conversations/larkspur-pantry-b33f87/](conversations/larkspur-pantry-b33f87)) |

## Disclosed gaps

| # | Gap | Detail |
|---|---|---|
| G1 | **The desk apps are written by hand, not built by agents.** | `apps/halden-desk` and `apps/larkspur-desk` were written by us (with Claude Code as the coding assistant). The harness questions the client and writes each product's policy, then deploys, versions, records and serves the desk. It does **not** write the app's code. The designed stage loop (agents build each app from the discovered rules) was not built. See [DESIGN.md §8](DESIGN.md#8-designed-but-not-built). |
| G2 | **The checks are written by hand and are not hidden; there is no examiner and no automated mutation record.** | The gate is built (C16), but its checks in `checks/` were written by the same people who wrote the desks, and the desks' authors can read them. The design's examiner (its own model, checks from the mold only, in a repo the builders cannot read) was not built, because there is no builder agent to hide them from (G1). Bugs were planted by hand once to show the checks catch them ([DESIGN.md §3a](DESIGN.md#3a-mold-checks-and-gate-where-the-checks-live)). The Halden profile has no checks. |
| G3 | **Only products built after the gate was deployed have a mold.** | The harness writes `mold.yaml` from 19 Dec 14:30 UTC (C17). Earlier products, including every Halden build, have none: their rules are in the policy JSON in each product repo and in [conversations/](conversations). |
| G4 | **Halden releases cite the repo `github.com/Jogoraa/trp2-week2-harness`, a fork of this repo.** | The Halden-period releases name that URL with harness commits up to `73c4b66`. The repo was first published on 18 Dec as `utubaa-factory/trp2-week2-harness`, and `Jogoraa/trp2-week2-harness` was forked from it on 19 Dec so those links resolve. All 9 cited commits (`eae1d04` … `73c4b66`, `f45df37`) open on both with the same ids (checked 19 Dec). Product repos per build exist only from 18 Dec (`e7cbc89`). |
| G5 | **The record is missing Halden attempt 1's failed deliveries.** | Sim Hours graded 48 cases, but `deliveries/01a27d30…jsonl` has 20 rows: failed deliveries were not recorded then. Fixed in `d9e1ff1`. |
| G6 | **Contract-check run `01a28afc`: the change order is marked `failed` in our ledger, though the run scored 100.** | Sim Hours never answered `report_change_live` (every try timed out), and the run had closed 24 s after the change order. See [RESULTS.md](RESULTS.md#contract-check-self-test-practice-not-ranked). |
| G7 | **Larkspur attempt 1 was read-only on purpose.** | Attempt 1 (59) ran the observer desk to record the live data and staff answers. The act desk (`apps/larkspur-desk/src/act.ts`) was built from that record and ran from attempt 2 (71). See [RESULTS.md](RESULTS.md#larkspur-pantry-friday-ranked-best-of-9). |
| G8 | **No sandbox image yet.** | Waiting for the sandbox instructions. |
| G9 | **The cutover isn't proven exactly-once for failed deliveries.** | A delivery that fails is not stored, so the Sim Hours retry can be served by the next version. That is intended: no side effect happened, and the desks' idempotency keys cover the case where one did. |

## How the work was done

The harness and both desks were written in pair-programming sessions with Claude Code, test first. The commit history is the record. Every fix after a run cites the run evidence that prompted it ([runs/halden-1.md](runs/halden-1.md)).
