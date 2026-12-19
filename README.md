# trp2-harness: Verified Delivery Harness (TRP2 Week 2)

A delivery harness for Sim Hours clients. Sim Hours sends it an order. The harness questions the client's people, deploys a desk app for the client, and serves that app's live traffic through its own front door. A mid-shift change order ships as a new version, with no delivery dropped or repeated.

- **Live front door:** `https://harness.utubaasystems.com/mcp` (Factory contract v1, MCP over Streamable HTTP). Public status page: `https://harness.utubaasystems.com/status`.
- **Interim result (Halden Trail):** 100 / high on ranked attempt 3, run `01a27e0c-e801-755f-a830-c45cccb12aff`, marked final. Source: [results/grades.json](results/grades.json), [runs/halden-1.md](runs/halden-1.md).
- **Friday result (Larkspur Pantry):** 71 / above average, the best of 3 ranked attempts (attempt 2, run `01a28de4-fb8e-73b8-b4c7-10b7d7024b40`; graded best of 9). Source: [RESULTS.md](RESULTS.md#larkspur-pantry-friday-ranked-best-of-9).
- **Product repos:** each build gets its own repo in the [`utubaa-factory`](https://github.com/utubaa-factory) organisation. The harness's GitHub App (`trp2-harness[bot]`) creates the repo, its issues and its commits.

> **Disclosure.** The desk apps in this repo are **written by hand**: `apps/halden-desk` (Halden refund desk) and `apps/larkspur-desk` (Larkspur Pantry). In the design, agents build each app and a separate examiner writes hidden checks (Plan 2). That part was **not built**. The harness does the rest itself: it runs discovery, writes the mold, deploys the hand-written desk with the policy learned in discovery, gates each version on per-rule checks before it takes traffic (Larkspur), records each stage in the product repo, serves traffic and ships change orders. The checks are hand-written by us and live in [checks/](checks). See [CLAIMS.md](CLAIMS.md) for exactly what is and isn't true.

## Documents

| File | What it holds |
|---|---|
| [DESIGN.md](DESIGN.md) | How the harness works, what was designed but not built, and why |
| [CLAIMS.md](CLAIMS.md) | Every claim, each with the file that backs it, and the disclosed gaps |
| [RESULTS.md](RESULTS.md) | Grades and delivery figures, computed from the record files |
| [RELEASES.md](RELEASES.md) | Every release the harness reported to Sim Hours, with repo and commit |
| [runs/halden-1.md](runs/halden-1.md) | Run log of the three ranked Halden attempts: failures, fixes, commits |
| [docs/superpowers/specs/2026-12-14-delivery-harness-design.md](docs/superpowers/specs/2026-12-14-delivery-harness-design.md) | The original design (all of it, including the unbuilt Plan 2) |
| [docs/larkspur-brief.md](docs/larkspur-brief.md) | The Friday client's brief and API |

## Records (written by the harness while it works)

| Folder | Contents |
|---|---|
| [ledger/](ledger) | The harness's SQLite ledger, exported: `orders.jsonl` (every order, state, release; world tokens redacted), `products.jsonl`, `versions.jsonl` (each version and whether it is live or retired), `deliveries.jsonl` (the stored answer for each request) |
| [conversations/](conversations) | Per product and order: every discovery question and its verbatim answer (`<order>.jsonl`), the world's view at order time (`.view.jsonl`), the policy pages read (`.policy.jsonl`), read-only facts (`.facts.jsonl`), and the change order text and policy diff |
| [deliveries/](deliveries) | One file per Sim Hours run: each delivery with its kind, the version that served it, status, virtual time, wall time and latency |
| [molds/](molds) | Per product: `mold.yaml`, the rules from discovery, policy pages and change orders with their sources (products built from 19 Dec 14:30 UTC) |
| [gate/](gate) | Per product and version: the gate's result, every check and the mold rules each covers |
| [results/](results) | `grades.json` (Sim Hours grades per run), `summary.json` (computed from the record files by `scripts/summarize-records.mjs`) |

`node scripts/summarize-records.mjs` regenerates `results/summary.json` and the delivery table in RESULTS.md. `scripts/export-records.mjs` re-exports `ledger/` from the running harness. `node scripts/verify-records.mjs` checks the records against each other: the ledger against the deliveries, the generated tables and RELEASES.md against their scripts, the grades against RESULTS.md, and every cited file and commit.

## Layout

```
src/frontdoor/    MCP front door: describe, submit_order, order_status, deliver; HMAC signature check
src/orders/       durable order store; order runner (discovery → deploy → release; change → new version)
src/traffic/      traffic channel: exactly-once deliver, live-version pointer, deadline guard
src/deploy/       registry (live pointer, in-flight count, drain) and supervisor (app child processes)
src/gate/         mold (rules with sources) and gate (runs a desk's checks before a version takes traffic)
checks/           the gate's checks, one per client rule, per desk (checks/larkspur/), against a fake world
src/github/       GitHub App client and the product-repo ledger (repo, issues, commits per stage)
src/records/      JSONL record writer
packages/world/   Sim Hours world MCP client: retriable errors, per-call timeout, deadline-bounded retry, $5 spend meter
apps/halden-desk/ hand-written Halden refund desk (R1–R12, policy v1/v2)
apps/larkspur-desk/ hand-written Larkspur desk: observe mode (attempt 1) and act mode
deploy/           Dockerfile, compose (127.0.0.1:8130), nginx site, SERVER.md
test/             vitest suites (310 tests)
```

## Run it

```powershell
npm ci
```

```powershell
npm test
```

```powershell
npm run gh:check
```

Settings come from the environment; see [.env.example](.env.example). Secrets live only in the server's `.env` and `secrets/` and are never committed. To deploy on the server, see [deploy/SERVER.md](deploy/SERVER.md).

## Stack

Node 24, TypeScript, npm workspaces, express 5, `@modelcontextprotocol/sdk`, zod, `node:sqlite`, vitest. One Docker container (`trp2-harness-1`) behind nginx, on a shared server.
