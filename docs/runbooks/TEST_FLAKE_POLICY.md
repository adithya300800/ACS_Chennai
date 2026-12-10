# Test Flake Policy

**Status:** active from 2026-12-10, when the browser (Playwright) layer was added.

## Why this exists before the tests

Flake is designed in, not bolted on. The rule this policy is built around is
Google Testing's: **a test that fails reliably is worth more than a test that is
flaky.** A flaky suite does not just waste CI minutes — it teaches everyone to
re-run a red build, and after that a real failure looks exactly like noise.

That is the failure mode this document exists to prevent. A disabled gate is
worse than no gate.

## The rules

**1. Retries are for the runner, not the developer.**
`retries: 1` on CI, `0` locally. A local run must reproduce a failure on the
first attempt, or it is not a reproduction.

**2. A retry that passes is reported, not hidden.**
Playwright's `list` reporter marks a test that only passed on retry as flaky.
The trace from the *first* attempt is kept. A test that needs a retry to pass is
a bug in the test until proven otherwise.

**3. Traces are `on-first-retry`, never `on`.**
The Playwright docs are explicit that `trace: 'on'` is heavy enough to distort
timings — a suite that traces everything starts failing for its own reasons.
Screenshots on failure only; video off.

**4. Quarantine beats retry.**
When a test is environment-dependent rather than product-dependent, it gets
skipped with an issue reference in the file and a row in
`backend/__tests__/SKIPPED_TESTS.md` (the existing inventory the `pretest` guard
enforces). It does not get a higher retry count. A quarantined test is visible;
a retried one is not.

**5. Every flaky test gets a cause, not a workaround.**
Synchronisation, locator strategy, and uncontrolled shared state are the three
sources that actually matter. Before raising a timeout, ask which of the three
it is. Raising a timeout to fix a race makes the race slower, not fixed.

**6. Tests must control their data.**
Per the Playwright guidance: "Only test what you control." The browser suite
runs against the dev harness and its seeded account, never against a shared
environment, and never against a third-party service (R2, Resend and the BOQ
service are shimmed or unused).

## What is in place

| Control | Where |
|---|---|
| `retries: 1` on CI, `0` locally | `playwright.config.js` |
| Flaky tests surfaced by the `list` reporter | `playwright.config.js` |
| `trace: 'on-first-retry'`, screenshots on failure, video off | `playwright.config.js` |
| `forbidOnly` on CI — a stray `test.only` fails the build instead of silently shrinking the suite | `playwright.config.js` |
| `workers: 1` on CI — deterministic ordering; the isolation and journey suites share one database | `playwright.config.js` |
| Chromium only — the docs' own recommendation; three browsers would triple CI time for coverage this project does not need | `playwright.config.js` |
| Skipped tests must be inventoried | `backend/scripts/no-skipped-tests.js` (pre-existing) |

## Adding a browser test

1. Put it in `e2e/` and assert **user-visible** behaviour — roles, labels and
   text, never CSS classes or DOM structure. `getByRole` over `page.locator`.
2. Use web-first assertions (`await expect(...)`), never a bare
   `isVisible()` — the latter does not wait and does not retry.
3. If it needs a signed-in session, reuse `e2e/.auth/*.json` from
   `global-setup.js`. Do not drive the login form: it is slower, couples every
   test to the login markup, and spends the backend's 5-attempts-per-minute
   limiter.
4. If it fails intermittently, follow rule 4 — quarantine with an issue, do not
   raise the timeout.

## The standing risk

The browser suite is the most flake-prone layer by construction. If its pass
rate on CI drops below "reliably green", the correct response is to shrink it to
the journeys that earn their keep — not to add retries until it looks green.
