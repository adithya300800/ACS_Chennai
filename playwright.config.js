// Playwright configuration — browser journeys for the ACS Chennai portal.
//
// FLAKE POLICY (read this before adding retries)
//   A test that fails reliably is worth more than a test that is flaky, so:
//     - retries: 1 on CI, 0 locally. A local run must reproduce a failure the
//       first time or it is not a reproduction.
//     - a test that passes only on retry is still reported as flaky by the
//       `list` reporter, and the trace from the first attempt is kept. Silent
//       retries hide real bugs.
//     - trace: 'on-first-retry' only. The docs are explicit that 'on' is heavy
//       enough to distort timings; a trace on every test is how a suite starts
//       failing for its own reasons.
//     - video: off. Screenshots on failure only.
//   Anything that turns out to be environment-dependent rather than
//   product-dependent gets quarantined with an issue reference, not retried
//   until it goes away.
//
// WHAT IT BOOTS
//   The dev harness (backend/__tests__/dev/devServer.js) — the REAL portal
//   Express app with local-filesystem shims for R2 — plus the Vite dev server.
//   It needs a Postgres reachable at DATABASE_URL.
//
//   The Python BOQ service is deliberately NOT booted: no journey here needs a
//   quantity take-off, and requiring a Python venv would make the suite
//   unrunnable for most contributors.
//
// RUNNING IT
//   npx playwright install chromium      # once
//   npx playwright test                  # the stack starts automatically

const { defineConfig, devices } = require('@playwright/test');

const PORTAL = 'http://127.0.0.1:5173';
const API = 'http://127.0.0.1:8080';

module.exports = defineConfig({
  testDir: './e2e',
  // Sign in once and reuse the storage state rather than driving the login form
  // in every test — the documented pattern, and it keeps the login rate limiter
  // out of the picture.
  globalSetup: './e2e/global-setup.js',
  timeout: 45_000,
  expect: { timeout: 10_000 },

  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],

  use: {
    baseURL: PORTAL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'off',
    // Chromium only. The docs are explicit that installing every browser on CI
    // costs download time and disk for coverage this project does not need.
  },

  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],

  webServer: [
    {
      command: 'node backend/__tests__/dev/devServer.js',
      url: `${API}/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: 'npm run dev -- --host 127.0.0.1',
      url: PORTAL,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
