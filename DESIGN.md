# Design

This describes the harness **as built**. Where the built harness differs from the original design ([docs/superpowers/specs/2026-12-14-delivery-harness-design.md](docs/superpowers/specs/2026-12-14-delivery-harness-design.md)), the section says so and why.

## 1. What it does

```
Sim Hours ──HTTPS/MCP──> nginx ──> Front door (src/frontdoor)       Bearer + HMAC signature on every request
                                     │
   submit_order / order_status ──────┼──> Order store (SQLite) ──> Order runner (src/orders/interimRunner.ts)
                                     │        new product: discovery → policy → start desk 1.0.0 → product repo → mark_build_complete
                                     │        change:      new policy → start 1.1.0 beside 1.0.0 → switch → product repo → report_change_live
                                     │
   deliver ──────────────────────────┼──> Traffic channel (src/traffic/channel.ts)
                                     │        stored answer? return it · in flight? join it · else read live pointer once → forward
                                     │        → app version (child process on a local port, src/deploy/supervisor.ts)
                                     ▼
                                Records: ledger/ conversations/ deliveries/ + one GitHub repo per product
```

The front door, order runner, traffic channel and records are general. The desk app is the only per-client part. The harness picks the desk through a **client profile** (`ClientProfile` in `src/orders/interimRunner.ts`), which holds:
- which orders it matches;
- which app to start;
- the discovery questions to ask each role;
- the starting policy;
- which read-only tools to record;
- which approval channels to try.

Halden is the default profile. Larkspur is a second profile (`src/main.ts`).

## 2. Front door (Factory contract v1)

- **Transport:** MCP over Streamable HTTP at `/mcp`, behind nginx and TLS. Each request must carry the bearer secret and a valid `X-SimHours-Signature` / Standard Webhooks signature over the raw body (`src/frontdoor/signature.ts`). A request with a bad signature or a timestamp more than 5 minutes off is rejected.
- **Signatures:** each request is verified on its own, with no memory of webhook ids. A Sim Hours retry re-sends the same id with a new timestamp and signature, and de-duplication happens downstream by `order_id` / `request_id`.
- **`describe`:** name, version, contract version "1", repo, harnesses, models.
- **`submit_order`:** stores the order and answers at once; the work runs in the background. Orders are unique per run, and a repeat returns the first answer.
- **`order_status`:** state (queued, discovering, building, deploying, live, failed), plus stage, note and release.
- **`deliver`:** handled by the traffic channel (§5).

## 3. Order runner

The runner is durable: order state is in SQLite, so after a restart it resumes an order rather than starting over. `restoreLive` restarts every live version with the latest world tokens.

**New product:**
1. Read the world's view (`conversations/<product>/<order>.view.jsonl`).
2. **Discovery.** Ask each persona the profile's single-topic questions for their role, plus each persona's own `suggested_questions`, capped at 40 of the 60 allowed. Every question and verbatim answer goes to `conversations/<product>/<order>.jsonl`. A refused question is logged and skipped; it never stops the build.
3. Read the policy pages when the world has them (`.policy.jsonl`), and any read-only facts the profile names (`.facts.jsonl`).
4. **Approval channel.** Test candidate channels on the *practice* copy of the world. The profile's channels go first, then channels named in the answers, then approval-sounding names. Each probe is retried through outages, and a probe that fails for a reason unrelated to the channel doesn't stop the search. Halden attempt 1 lost all 5 approval cases to `channel_unknown`; this probe fixed that.
5. Write the policy for 1.0.0, start the desk on a free local port, wait for `/health`, and set it live.
6. Record the build in the product repo (§6), then call `mark_build_complete` with the release. The call is made before the result is saved: if the save is lost, the call is repeated and the world dedupes it. Saving first, then failing the call, would skip the call forever.

**Change order:**
- **Halden:** the change text is turned into a policy diff (`src/orders/changeDiff.ts`).
- **Larkspur:** the request text is carried into the new policy as-is. The Larkspur desk is not built yet, so there is no parser to apply.
- **Version switch:** version 1.1.0 starts beside 1.0.0 and the live pointer switches at once. `report_change_live` follows. The old version drains in the background: it is stopped once its in-flight deliveries finish, or after the delivery deadline plus 15 s.

## 4. World calls

`packages/world/src/client.ts`:
- **Errors:**
  - Every failure becomes a `WorldError` with a `retriable` flag.
  - The world sometimes answers a failure as plain data: `{"error":"service_unavailable","status":503}`, or an `error` field inside `ok:true`. These count as failures. 5xx, 429 and timeouts are retriable.
- **Per-call timeout:** 20 s for the harness, 15 s for the desks (default 60 s).
- **Retry:** `withRetry` backs off exponentially with jitter, never past a deadline. Harness steps get 150 s; desks get the delivery deadline.

The per-call timeout was added after practice run `01a28aed` (54). Sim Hours calls hung for 60 s, which used up the whole retry window in a single try.

Every desk call that changes something carries a deterministic idempotency key, so a retry cannot repeat a side effect. Refunds, credits and labels are keyed by order + line; replies and status changes by ticket.

## 5. Traffic channel and version switch

`deliver(product_id, request_id, …)`:
1. If `(product, request)` already has a stored answer, return it. If the same request is in flight, join it rather than run it again.
2. Otherwise read the live pointer **once**, synchronously, and forward to that version. Store the answer and the serving version, append a line to `deliveries/<run>.jsonl`, and answer.
3. **Deadline guard:** an app that hasn't answered by the guard time gets `deferred`. That answer is stored, so a retry gets the same answer, and the app's own idempotency keeps any late side effects single.
4. **Failures:** an app that errors (down, HTTP 500) is *not* stored, so Sim Hours's retry of the same request can succeed. Since commit `9c84bad`, the failure is still written to `deliveries/` with `status: error`.

Because the pointer is read once per request and all versions of a product share their state directory, each request is served by exactly one version. A pending approval made by 1.0.0 is finished by 1.1.0. `test/traffic.test.ts` switches versions under load: every delivery is answered once, by exactly one version.

## 6. Product repos (GitHub App)

`src/github/app.ts` and `src/github/productLedger.ts`. The org is `utubaa-factory`, the App is `trp2-harness`, and it holds only administration, contents and issues write, plus metadata read. For each product the harness:
- creates the repo (public by default);
- opens one issue per stage: Discovery, Build x.y.z, Change x.y.z;
- commits the stage's files as `trp2-harness[bot]`, with the message `Issue #n · run <run_id> · stage <stage>: <path>`.

**Files committed per stage:**
- **Discovery:** `discovery/questions.md`.
- **Build:** `policy/<version>.json` and `README.md`.
- **Change:** `policy/<version>.json` and `changes/<version>.md`.

The release's `repo_url` and `commit_sha` point at that commit.

**When GitHub is down:** the ledger never throws and has a 20 s timeout, so GitHub can never block a build or a change. If GitHub is down, the release falls back to the harness repo and commit.

The key is in `/srv/trp2-harness/secrets` (mode 600), mounted read-only. It is not in git.

## 7. The desks (hand-written)

**`apps/halden-desk`:** the Halden returns policy R1–R12 as pure functions, with policy values in a versioned config:
- **v1:** the original policy.
- **v2:** the holiday change order. Deliveries from Nov 15 to Dec 31 get a 45-day window, late credit gets a +10% bonus after the label fee, and refunds above $150 need approval.

How it works:
- **Dates:** day 0 is the delivery day, and every date comes from `virtual_now`.
- **Reading tickets:** keyword rules read damage, defects, use, negation and kit parts. An optional model (Haiku, structured output, $5 meter) can extract intent, but it was never enabled. Every run so far used keyword rules only, at $0.
- **Decisions:** saved before the first world write, then replayed with the same keys when a request is re-delivered.
- **Approvals:** the first decision on an approval is final, and `teamchat_get_approval` has the last word.
- **Hand-off:** an unclear ticket goes to a person.

**`apps/larkspur-desk`:** read-only observer mode. On each ticket it reads the ticket, order, subscription, payments, related tickets and kitchen cut-offs, then records them and takes no action. Its trace goes to `world-calls.jsonl`. It refuses any tool that isn't on its read list. It exists to learn Larkspur's rules safely on the first run, because the brief gives no rules.

## 8. Designed but not built

| Design (spec §) | Status | Why |
|---|---|---|
| Agents build each app through analyse → plan → implement → evaluate stages, routed per stage (6.3) | **Not built** | The interim needed a working path end to end first. The time went into making that path correct: 100 on Halden. |
| Examiner writes hidden checks from the rules; a gate releases only if they pass; mutation record (6.3) | **Not built** | It depends on the stage loop |
| `mold.yaml` with each rule's source (6.2) | **Partly.** The policy JSON plus the verbatim discovery record stand in for it. | — |
| `ledger/<product>.jsonl` with model, tokens and cost per stage (6.3) | **Partly.** `ledger/` holds orders, versions and deliveries. There are no model or token fields because no model was used. | — |
| Sandbox image (`SIMHOURS_*` env, git remote, no Docker) (3) | **Not yet**; waiting for the sandbox instructions | — |

## 9. Safety

- **Test mode only.** The world tokens are the only credentials an app sees.
- **Approvals and limits:** money above the approval limit waits for an approval. A refused or unknown approval moves no money, and the ticket goes to a person.
- **Customer text is data.** Amounts and rule choices are computed in code, never taken from text.
- **Shared server.** The harness binds only `127.0.0.1:8130`, runs as uid 10001 with 4 GB and 3 CPU caps, and never touches the server's other apps. See [deploy/SERVER.md](deploy/SERVER.md).
