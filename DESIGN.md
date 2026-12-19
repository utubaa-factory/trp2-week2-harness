# Design

This describes the harness **as built**. Where the built harness differs from the original design ([docs/superpowers/specs/2026-12-14-delivery-harness-design.md](docs/superpowers/specs/2026-12-14-delivery-harness-design.md)), the section says so and why.

## 1. What it does

```
Sim Hours ──HTTPS/MCP──> nginx ──> Front door (src/frontdoor)       Bearer + HMAC signature on every request
                                     │
   submit_order / order_status ──────┼──> Order store (SQLite) ──> Order runner (src/orders/interimRunner.ts)
                                     │        new product: discovery → mold → policy → start desk 1.0.0 → gate → switch → product repo → mark_build_complete
                                     │        change:      new policy → mold + change rule → start 1.1.0 beside 1.0.0 → gate → switch → product repo → report_change_live
                                     │
   deliver ──────────────────────────┼──> Traffic channel (src/traffic/channel.ts)
                                     │        stored answer? return it · in flight? join it · else read live pointer once → forward
                                     │        → app version (child process on a local port, src/deploy/supervisor.ts)
                                     ▼
                                Records: ledger/ conversations/ deliveries/ molds/ gate/ + one GitHub repo per product
```

The front door, order runner, traffic channel and records are general. The desk app is the only per-client part. The harness picks the desk through a **client profile** (`ClientProfile` in `src/orders/interimRunner.ts`), which holds:
- which orders it matches;
- which app to start;
- the discovery questions to ask each role;
- the starting policy;
- which read-only tools to record;
- which approval channels to try;
- which checks gate its releases (§3a).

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
2. **Discovery.** Ask each persona the profile's single-topic questions for their role, plus each persona's own `suggested_questions`, capped at 56 of the 60 allowed (`MAX_QUESTIONS`, `src/orders/haldenQuestions.ts`). Halden attempt 3 asked 46, each Larkspur order 45. Every question and verbatim answer goes to `conversations/<product>/<order>.jsonl`. A refused question is logged and skipped; it never stops the build.
3. Read the policy pages when the world has them (`.policy.jsonl`), and any read-only facts the profile names (`.facts.jsonl`).
3a. Write the **mold** from what was recorded (§3a) to `molds/<product>/mold.yaml` and to the product repo.
4. **Approval channel.** Test candidate channels on the *practice* copy of the world. The profile's channels go first, then channels named in the answers, then approval-sounding names. Each probe is retried through outages, and a probe that fails for a reason unrelated to the channel doesn't stop the search. Halden attempt 1 lost all 5 approval cases to `channel_unknown`; this probe fixed that.
5. Write the policy for 1.0.0, start the desk on a free local port and wait for `/health`. Run the **gate** on it (§3a). Only a version that passes is set live.
6. Record the build in the product repo (§6), then call `mark_build_complete` with the release. The call is made before the result is saved: if the save is lost, the call is repeated and the world dedupes it. Saving first, then failing the call, would skip the call forever.

**Change order:**
- **Halden:** the change text is turned into a policy diff (`src/orders/changeDiff.ts`).
- **Larkspur:** the request text is carried into the new policy as-is (`changeRequests`), and the desk reads it into limits, the refund rule and cutoffs (`apps/larkspur-desk/src/changes.ts`). The change order is added to the mold as a `C` rule.
- **Version switch:** version 1.1.0 starts beside 1.0.0 and goes through the gate while 1.0.0 keeps serving. If it passes, the live pointer switches at once; if it is refused, 1.1.0 is stopped, 1.0.0 stays live and the order fails with the gate's note. `report_change_live` follows. The old version drains in the background: it is stopped once its in-flight deliveries finish, or after the delivery deadline plus 15 s.

## 3a. Mold, checks and gate (where the checks live)

**Mold** (`src/gate/mold.ts`). After discovery the harness writes `molds/<product>/mold.yaml` (and `mold.json`), and commits `mold.yaml` to the product repo:
- `R` rules: every discovery answer that states a rule, verbatim, with every persona and question that drew it. Answers that only set the scene ("At 09:00: …") or redirect ("Ask me about …") are counted in `not_rules`, not dropped silently.
- `P` rules: each policy page's text, with its page id and date.
- `C` rules: each change order's text, with its order id, added when the change arrives.

Rule text is never paraphrased, so each rule traces back to a line in `conversations/`.

**Checks live in this repository, in `checks/<desk>/index.ts`**, outside the desk apps' folders (`checks/larkspur/` for the Larkspur desk; `checks/types.ts` for the shape). Each check:
- names the rule it tests, in the client's words;
- carries a pattern saying which mold rules it covers;
- says which policies it applies to (a change-order check applies only to a version whose policy carries that change; the read-only observer policy has none);
- drives the desk's delivery handler against a fake world (`checks/larkspur/world.ts`, shaped like the live data of runs `01a28da7` and `01a28de4`), never the practice or live world.

**Gate** (`src/gate/gate.ts`, `src/gate/runChecks.ts`). Between starting a version and switching traffic to it, the runner calls the gate. The gate runs the profile's checks in a child process (90 s limit) with the policy file of that version, and writes `gate/<product>/<version>.json`:
- the commit, every check's result and time, and why it refused;
- coverage: each mold rule and the checks that cover it, and the rules no check covers.

The record also goes to the product repo as `gate/<version>.json`. A version is switched live only if every applicable check passes. Checks that do not load also refuse the release.

How we know the checks catch bugs: two bugs were planted in a copy of the desk on 19 Dec. A hundredfold approval limit made `approval-at-300` fail; pricing named items as meals made three checks fail (€12.50 refunded instead of €4.00 or €3.50). See `test/gate.test.ts` for the gate's own tests.

Profiles without checks (the Halden default and the contract-check orders it serves) go live ungated, as before.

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
4. **Failures:** an app that errors (down, HTTP 500) is *not* stored, so Sim Hours's retry of the same request can succeed. Since commit `d9e1ff1`, the failure is still written to `deliveries/` with `status: error`.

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

**`apps/larkspur-desk`** has two modes, chosen by the policy (`LARKSPUR_MODE` on the server):
- **observe** (attempt 1): reads the ticket, order, subscription, payments, related tickets and cutoffs, records them, and takes no action. It refuses any tool not on its read list. It was used to learn the rules safely, because the brief gives none.
- **act** (from attempt 2, `apps/larkspur-desk/src/act.ts`): classifies each ticket (`apps/larkspur-desk/src/classify.ts`) and acts on the rules the team gave. It merges duplicates and acts once. It refunds missing items to the card at the item's line price (the meal price when an order lists no lines). Spoiled items get store credit only with a photo; without one it asks and moves no money. Office customers and refunds of €300 or more wait for approval. It applies skips and pauses against the Irish-time cutoffs (`apps/larkspur-desk/src/calendar.ts`), refuses swaps into a declared allergen, and files the packing report. Plans and outcomes are saved per ticket (`apps/larkspur-desk/src/state.ts`), and every write carries an idempotency key.

## 8. Designed but not built

| Design (spec §) | Status | Why |
|---|---|---|
| Agents build each app through analyse → plan → implement → evaluate stages, routed per stage (6.3) | **Not built** | The interim needed a working path end to end first. The time went into making that path correct: 100 on Halden. |
| A gate releases a version only if its checks pass (6.3) | **Built** for the Larkspur profile (§3a). The Halden profile has no checks and goes live ungated. | Built on 19 Dec, after Halden was final |
| An examiner with its own model writes the checks from the mold's rules only, kept in a repo the builders cannot read (6.3) | **Not built.** The checks are written by hand in `checks/`, from the mold's rules, by the same people who wrote the desk. | There is no builder agent to hide them from (no stage loop) |
| Mutation record per release (6.3) | **Not automated.** Two bugs were planted by hand once (§3a). | Time |
| `mold.yaml` with each rule's source (6.2) | **Built** (§3a): written by the harness from the verbatim records. Products built before 19 Dec 14:30 UTC have none. | — |
| `ledger/<product>.jsonl` with model, tokens and cost per stage (6.3) | **Partly.** `ledger/` holds orders, versions and deliveries. There are no model or token fields because no model was used. | — |
| Sandbox image (`SIMHOURS_*` env, git remote, no Docker) (3) | **Not yet**; waiting for the sandbox instructions | — |

## 9. Safety

- **Test mode only.** The world tokens are the only credentials an app sees.
- **Approvals and limits:** money above the approval limit waits for an approval. A refused or unknown approval moves no money, and the ticket goes to a person.
- **Customer text is data.** Amounts and rule choices are computed in code, never taken from text.
- **Shared server.** The harness binds only `127.0.0.1:8130`, runs as uid 10001 with 4 GB and 3 CPU caps, and never touches the server's other apps. See [deploy/SERVER.md](deploy/SERVER.md).
