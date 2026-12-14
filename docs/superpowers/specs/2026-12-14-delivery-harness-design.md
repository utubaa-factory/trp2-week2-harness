# TRP2 Week 2: Verified Delivery Harness — Design

Date: 2026-12-14 · Status: draft for approval

Sources: the three Week 2 documents in the "Technical Challenge" Drive folder (the brief, the
interim page and the finals page). Section names below ("Factory contract v1", "R1–R12") are the
brief's.

## 1. Intent and why

Build a delivery harness that takes a client's request from Sim Hours, finds out what the client's
people know, has agents build an app, checks it with checks the builders cannot see, deploys it,
serves its live traffic through the harness's own front door, and ships a change order mid-shift
without dropping traffic.

It is graded four times: Wednesday's Halden Trail run (interim), and on Saturday the Friday
client's run, a sandbox run of the same harness as a container, and the code with its records.
The Friday run and the code carry the most weight. Every figure in the code submission must have a
file behind it, so the harness writes its own records as it works instead of us writing them later.

## 2. Goals, non-goals, anti-goals

Goals
- Wednesday: the whole path works on Halden Trail: order → questions → release → shift →
  approvals → change order live → close, with correct outcomes and no repeated side effects.
- Friday: the harness builds an unknown client's app from what its people say, and beats the no-app
  run on outcomes and safety.
- Saturday: the same harness runs unattended in the Sim Hours sandbox; the repositories show that
  the harness, not a person, built each product, and every claim cites a file.

Non-goals
- A general product for any client. The harness only has to handle Sim Hours-style service apps
  (a request arrives, the app calls the world's services, answers).
- A user interface. The only surfaces are the MCP front door and the record files.
- Optional "watching" (item 10 of the brief) beyond the logs we need for deliveries/ and the ledger.

Anti-goals (would count as failure even if it runs)
- Money moved twice, against the policy, or before an approval.
- Following instructions found in customer text.
- A figure, commit or claim in the submission that is not backed by a file.
- Any harm to the production apps on the shared server (section 4).

## 3. Constraints

- Deadlines (UTC): interim Wed 2026-12-16 20:00; Friday scenario opens Fri 2026-12-18 06:00;
  all finals Sat 2026-12-19 20:00. Up to 3 runs per scenario.
- Gates: Friday-product commits must be dated after Fri 06:00 UTC; every RELEASES.md commit must be
  in its product repo; undisclosed gaps cap every row at 3; a fabricated figure disqualifies.
- Factory contract v1 as written in the brief (tools, inputs, outputs, time limits, HMAC header).
- Sandbox image: linux/amd64 OCI, front door on `$PORT`, models only via `SIMHOURS_MODEL_*` within
  `SIMHOURS_BUDGET_USD`, repos pushed to `SIMHOURS_GIT_REMOTE`, files in `SIMHOURS_WORKDIR`, no
  internet beyond world, model service, git remote and a package mirror. **Apps built in the sandbox
  run inside the same container**, so nothing may depend on Docker-in-Docker.
- The user's local network is slow. Heavy work (installs, builds, model calls, Sim Hours traffic)
  runs on the server; the laptop only edits text and pushes to GitHub.
- **Model spend cap: $5.00 total for the whole week on the user's own keys** (user decision,
  2026-12-14). Every model call goes through one metered wrapper that records cost to
  `ledger/spend.jsonl` and refuses calls once the cap would be crossed. Cheapest adequate model per
  task; free NVIDIA Nemotron where quality allows. Calls through a Sim Hours `model_gateway` or the
  sandbox gateway are paid by Sim Hours and do not count against the cap, but stay metered.
  Consequence: the examiner uses Sonnet 5.5 or a free model rather than Opus, unless the Sim Hours
  gateway is offered.
- Models available: Anthropic (Sonnet 5.5, Haiku 5.5, Opus 5.5), NVIDIA Nemotron 3 Ultra (free),
  OpenRouter. In the sandbox, whatever the Sim Hours gateway offers.

## 4. Where it runs: the shared server

Server `156.67.103.57` (Ubuntu 24.04, 6 CPU, 11 GiB RAM, ~8 GiB free, **no swap**, 173 GB free
disk, Docker 29 + Compose). It already serves production apps (restaurant platform, invoice app,
a Next.js app on :3002, a Node app on :3001, MySQL, Postgres, nginx on 80/443).

Rules for the harness on this server:
- Everything under `/srv/trp2-harness`, Compose project name `trp2`, its own Docker network.
- Binds only `127.0.0.1:8130`. Its own SQLite files; never touches MySQL/Postgres.
- Memory/CPU limits on every container (harness total ≤ 4 GiB, 3 CPUs), because without swap an
  uncapped build could get production processes killed.
- No `docker system prune`, no image/volume removal outside the `trp2` project, no edits to existing
  nginx files, no nginx restart.
- Public address: `harness.utsolutionsplc.com` (DNS A record added by the user) → a **new** nginx
  site file proxying to `127.0.0.1:8130`, certificate from Let's Encrypt (certbot). Applied with
  `nginx -t` then a graceful `systemctl reload nginx`.
- Deploy loop: edit locally → push to GitHub → server `git pull` → `docker compose -p trp2 up -d --build`.

## 5. Approaches considered

**A. What stands behind the front door on Wednesday** (decided: A1)
- A1. A hand-written Halden refund desk behind the real front door, version router and blue-green
  switch. Safe for the interim; the factory replaces it from Thursday and must rebuild Halden
  Trail itself before Saturday (the code rubric wants a harness-made Halden repo). *Chosen.*
- A2. The factory builds Halden by Wednesday. Proves more, but if any stage fails the interim fails.
- A3. A model answering each delivery from the brief. Allowed, but teaches nothing for Friday and
  scores worse on exactly-once and consistency.

**B. Public address** (decided: B1)
- B1. New subdomain on the server's nginx with Let's Encrypt. Stable address. *Chosen.*
- B2. Named Cloudflare Tunnel: needs the domain on Cloudflare.
- B3. Quick tunnel: address changes every restart, so Sim Hours must be re-registered each time.

**C. How app versions run** (my call: C1)
- C1. Each version is a checked-out commit run as a **child Node process** on its own local port,
  supervised by the harness. Works identically on the server and in the sandbox. *Chosen.*
- C2. Each version is a Docker container: cleaner isolation, but impossible in the sandbox.

**D. Who writes the code** (my call: D1)
- D1. Pi with the Week 1 copperline-router plugin as the coding harness for plan/implement stages;
  the brief explicitly allows Week 1's plugin to route models inside. Reuses our routing, ledger
  format and evidence. Fallback coding harness: Claude Code CLI (`claude -p`), registered in
  `describe`. *Chosen.*
- D2. Claude Code / Codex CLI only: less of our own work to show in "Routing and cost".

## 6. Architecture

One TypeScript service on Node 24 (same stack as Week 1), one container image used both on the
server and in the sandbox.

```
Sim Hours ──HTTPS/MCP──> nginx ──> Front door (MCP, HMAC check)
                                      │
     submit_order / order_status ─────┤──> Order runner (background, durable in SQLite)
                                      │       discovery → mold → repo+issues → stage loop
                                      │       → examiner checks (holdout) → gate → deploy
     deliver ─────────────────────────┤──> Traffic channel
                                      │       idempotency table → live-version pointer
                                      │       → app version (child process, local port)
                                      ▼
                                 Records writer: ledger/, conversations/, deliveries/,
                                 RELEASES.md (generated), run logs
```

### 6.1 Front door (Factory contract v1)
- MCP server over Streamable HTTP at `/mcp`. Every request: `Authorization: Bearer <secret>` and
  `X-SimHours-Signature: t=…,v1=…` = HMAC-SHA256(secret, `"<t>.<raw body>"`), compared in constant
  time; reject if `t` is more than 5 minutes off. The raw body is captured before JSON parsing.
- `describe` (≤5 s): contract_version "1", name, version, repo_url, harnesses (`pi+copperline-router`,
  `claude-code`), models.
- `submit_order` (≤10 s): stored in SQLite keyed by `order_id`; a repeat returns the first answer.
  Work continues in the background. `kind=change` targets an existing `product_id`.
- `order_status` (≤5 s): state ∈ queued, discovering, building, testing, deploying, live, failed,
  plus stage, note and release.
- `deliver`: see 6.4.
- The registration secret is given by the user at deploy time as an environment variable, never in git.

### 6.2 Order runner and the mold
- Durable state machine per order in SQLite, so a restart resumes rather than restarts an order.
- **Discovery:** a model drafts questions per persona from the request and the world's `view`;
  answers go into `conversations/<product>/<order>.jsonl` verbatim. Budget: ≤ 40 of the 60
  questions on a new product, ≤ 10 on a change. Questions target what the request does not say:
  thresholds, exceptions, who approves, what goes to a person, error behaviour, reply style.
- **Mold** (`mold.yaml` in the product repo): purpose, rules (id, text, source persona + question
  id, or `default: true` with the reason), services used, decisions with reasons, success measures,
  version. Defaults are marked; nothing unmarked lacks a source.
- On a change order: discovery for what changed only → new mold version → same stage loop.

### 6.3 Stage loop, examiner and gate
- **Product repo** per product, created by a GitHub App owned by the harness (the user creates the
  App; its key is a secret). Issues are opened per stage/rule group; every commit message carries
  `Issue #n · run <run_id> · stage <stage>`. In the sandbox the same flow pushes to
  `SIMHOURS_GIT_REMOTE` (no issues API there; issues are kept as `issues/*.md` in the repo).
- **Stages:** analyse (mold → spec for the app), plan, implement, evaluate. Each routed by a
  routing table (stage → harness, model, effort) kept in the harness repo; changes to that table are
  logged with reason and measured effect for RESULTS.md.
- **Ledger:** `ledger/<product>.jsonl`, one line per stage run: product, order, stage, harness,
  model, tokens in/out, cost USD, wall time, outcome, commit. Pi's per-call JSONL from the
  copperline-router is summed into it.
- **Examiner:** a separate process with its own model (Opus 5.5; builders use Haiku/Sonnet via the
  router) writes checks from the **mold's rules only**, never from the code. Checks live in a
  separate private repo (`trp2-checks`) that only the examiner's credentials can read. On the
  server and in the sandbox the checks directory belongs to a different Unix user than the builder
  processes, which run as an unprivileged user with no read access. Each check names the rule id it
  covers.
- **Check form:** scenario tests that drive the app's `/deliver` endpoint against the practice
  copy of the world (and a local fake of it for speed), asserting end state: amounts to the cent,
  statuses, approvals, replies cite rules. Money-moving checks run 3× (pass^3).
- **Mutation record:** the examiner plants a fixed set of bugs (off-by-one day, wrong threshold
  comparison, missing idempotency key, fee applied twice, approval skipped) into a copy of the
  build, runs the checks, and writes `checks/mutations/<release>.json` with which were caught.
- **Gate:** releases a version only if all checks pass; writes `gate/<product>/<version>.json` with
  check ids, rule coverage, pass counts and the commit. Builders get only pass/fail per rule id and a
  failure summary, never the check source.

### 6.4 Deployment, traffic channel and change-over
- **App contract** (what every built app must implement, part of the stage-loop prompt and checked
  by the examiner): `POST /deliver {request_id, kind, virtual_now, payload} → {status, summary}`,
  `GET /health`, env `WORLD_MCP_URL`, `APP_TOKEN`, `STATE_DIR`, `PORT`. App state (pending
  approvals, processed event ids) lives in a SQLite file in `STATE_DIR`, **shared by all versions of
  a product**, so a pending approval made by blue is finished by green.
- **Deploy:** checkout of the release commit into `versions/<product>/<version>/`, install, start
  as a child process on a free local port, poll `/health`. The harness records which version is live.
- **deliver:**
  1. Look up `(product_id, request_id)` in the deliveries table. Done → return the stored result.
     In flight → wait on the same promise (a retry during processing joins, never re-runs).
  2. Otherwise read the live pointer once, forward to that version, store result + version, answer.
  3. Deadline guard: if the app has not answered by deadline − 10 s, return `deferred` with a
     note and let the app finish (the stored result is then the deferred answer, so a retry is
     consistent).
  4. Every delivery is appended to `deliveries/<run_id>.jsonl` (request id, kind, version, status,
     virtual time, wall time, latency).
- **Change-over (blue-green):** build and gate the change → start green beside blue → health check
  → atomically swap the live pointer → blue keeps finishing its in-flight requests, then stops after
  a drain period → `report_change_live`. Because the pointer is read once per request and both
  versions share state and idempotency keys, no delivery is dropped or doubled during the switch.

### 6.5 Guiderails
- Test mode only; the world tokens are the only credentials the app sees.
- Per-run budget (USD) checked before every model call; a kill switch (`POST /admin/kill` on
  localhost, and a file flag) stops all stages and model calls for a run.
- Money above the approval limit always waits for `approval.decided`; the limit comes from the mold.
- Customer text is data: models used inside apps return a fixed JSON schema (intents, items,
  flags such as injury/legal/defect), never amounts or actions; amounts and rule choices are code.
- Every world call that changes something carries a deterministic idempotency key
  (`<ticket>:<line>:<action>`), and 503s are retried with backoff inside the delivery deadline.

### 6.6 The Wednesday refund desk (approach A1)
A hand-written app that obeys the app contract in 6.4, so the same front door, router and
change-over are exercised on Wednesday:
- Pure functions for R1–R12 with policy values in a versioned config (v1; v2 = the holiday change:
  45-day window for deliveries Nov 15–Dec 31, +10% credit bonus after label fee, approval > $150).
  Day 0 = delivery day, all dates from `virtual_now`, R10 strictly greater than the limit.
- Haiku 5.5 extracts intent from the ticket into a fixed schema, with a keyword fallback if the
  model is down; the extraction never sets amounts.
- Unit tests from E1–E10 and the change-order examples, written before the code.
- Labelled in the repo as hand-written (interim only), and replaced by the harness-built version.

### 6.7 Records for the code submission
Generated by the harness, committed by it: `ledger/`, `conversations/`, `deliveries/`,
`RELEASES.md` (from the gate and deploy records), and the raw inputs of `RESULTS.md` (cost/time per
stage, change and delivery, computed by a script from the ledger and deliveries). `DESIGN.md`,
`README.md` and `CLAIMS.md` are written by us, citing those files.

## 7. Schedule

| When (UTC) | What |
|---|---|
| Mon–Tue | Repo, server setup, nginx + certificate, front door + contract check passing; traffic channel, idempotency, blue-green; Halden desk with E1–E10 tests |
| Tue night–Wed | Halden runs in Sim Hours (up to 3), fix, mark the best before 20:00 |
| Wed–Thu | Discovery + mold, GitHub App repos/issues, stage loop with Pi+router, ledger, examiner + checks repo, gate, mutations; harness rebuilds Halden end to end |
| Fri 06:00 → | Friday scenario runs; fixes between runs |
| Fri–Sat | Container image for the sandbox (gateway env vars, git remote, no Docker), sandbox run, RESULTS/CLAIMS/DESIGN/README |

## 8. What the user must do (actions only they can take)
- Add DNS: `harness.utsolutionsplc.com` A → 156.67.103.57.
- Create the GitHub App (and the empty `trp2-checks` private repo) and give its key to the server.
- Register the harness in Sim Hours (the registration secret is shown once) and put the secret in the
  server's `.env`. Start runs and mark the submitted run.
- Provide model keys on the server (`.env`, never in git).

## 9. Settled after the builder check

- **Time to go live.** For a new product the brief says the build phase "has no fixed pace; the
  virtual clock waits", so the full pipeline (discovery, stages, examiner, pass^3, mutations) runs
  before `mark_build_complete`. A change order arrives *during* the shift and is scored on how soon
  decisions follow it, so changes take a **fast path** (my call): targeted discovery (≤ 3
  questions), one implement stage, the examiner's checks for the changed rules plus a smoke subset
  run once, gate, switch, `report_change_live`. The full check set ×3 and the mutation run follow
  after the switch and are recorded; a failure there triggers a fix release.
- **Sandbox model gateway and budget** (my call). The brief names OpenAI- and Anthropic-style base
  URLs and a budget shown on the Sim Hours assignment. The routing table is per environment
  (`routing/server.yaml`, `routing/sandbox.yaml`); in the sandbox the examiner uses the strongest
  model the gateway lists that differs from the builders' model, and mutations/pass^3 scale down if
  the budget is tight, with the reduction logged. Checked against the assignment page as soon as it
  is visible in Sim Hours, before the Fri–Sat container work.
- **Hiding checks in the sandbox** (my call). Primary: separate Unix users if the container may
  start as root (entrypoint drops builders to an unprivileged user). Fallback if it starts as a
  fixed non-root user: the examiner is a separate process that holds the check set encrypted at
  rest with a key only in its own environment; builder processes are started with a scrubbed
  environment and only get verdicts over a local socket. The checks are pushed to the git remote
  only **after** the gate, on a separate branch, as evidence. CLAIMS.md states which mode each run used.
- **Wednesday's change order** (my call). The hand-written desk takes policy values from a config;
  the change handler turns the change text into a config diff (model-drafted, validated against a
  schema, logged to conversations/). The brief's holiday terms are the expected case and a unit
  test, not hard-coded. CLAIMS.md discloses that the interim desk was hand-written.

## 10. Left to the builder
- Exact MCP SDK usage and Sim Hours tool argument shapes (check against the contract check
  scenario and the `view` tool).
- Discovery prompt wording and question ordering.
- Port allocation, drain period, retry backoff numbers within the stated limits.
- Directory layout inside the harness repo beyond the named record folders.
