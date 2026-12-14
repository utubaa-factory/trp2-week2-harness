# Public pages for harness.utubaasystems.com (short design)

**Why:** graders and the Parrot interviewer open the harness URL; today `/` is a bare 404.
**Audience:** technical reviewers (user decision 2026-12-14: "for the graders").

**What:**
- `/` landing: what the harness is, live status, the pipeline as a railway track diagram
  (order → discover → build → check → deploy, then points switching live traffic from
  blue v1.0.0 to green v1.1.0), the three guarantees, and live public facts.
- `/docs`: contract tools and limits, request signing (scheme only), deliver statuses,
  versions and change orders, records, operating limits, security.
- `GET /status`: public JSON (name, version, commit, contract, models, uptime, live product count).

**Constraints:** served by the harness itself (express static, no nginx change); no outside
requests (system fonts, strict CSP); never shows secrets, tokens, order ids or ticket content;
`/mcp` and `/healthz` unchanged; responsive, keyboard focus visible, reduced motion respected.

**Approaches considered:** separate static site behind nginx (rejected: touches the server's
nginx config and a second deploy path); single-page app with a build step (rejected: no need);
plain HTML/CSS/JS from the harness (chosen).

**Visual direction (my call):** railway signalling. Bahnschrift/DIN signage type, enamel grey
paper, navy ink, blue and green track lines, amber only for "deferred". One animation: the points flip once.
