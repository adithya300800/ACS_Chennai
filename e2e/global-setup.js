// Sign in ONCE and reuse the session — the documented Playwright pattern.
//
// Why not drive the login form in every test: it is slower, it couples every
// journey to the login markup, and it spends the backend's 5-attempts-per-minute
// login limiter. The app keeps its session in localStorage under `acs_auth`
// (see src/contexts/AuthContext.jsx), so the state file is a localStorage entry
// on the portal origin rather than a cookie.
//
// The account is the dev harness seed (backend/__tests__/dev/devSeed.js).

const fs = require('fs');
const path = require('path');
const { request } = require('@playwright/test');

const PORTAL = 'http://127.0.0.1:5173';
const API = process.env.E2E_API_URL || 'http://127.0.0.1:8080';
const AUTH_DIR = path.join(__dirname, '.auth');

const ACCOUNTS = {
  admin: { email: 'admin@acschennai.com', password: 'admin123' },
};

module.exports = async function globalSetup() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });

  const ctx = await request.newContext();
  try {
    for (const [role, creds] of Object.entries(ACCOUNTS)) {
      const res = await ctx.post(`${API}/api/auth/login`, { data: creds });
      if (!res.ok()) {
        throw new Error(
          `[e2e] could not sign in as ${role} (${res.status()}). The dev harness seeds `
          + 'admin@acschennai.com / admin123 — run `node backend/__tests__/dev/devSeed.js` '
          + 'against the same DATABASE_URL if the account is missing.',
        );
      }
      const body = await res.json();

      // The shape AuthContext restores from. Keep this in step with
      // src/contexts/AuthContext.jsx if the storage key or payload changes.
      //
      // storageState() with no argument returns the live state; we write it
      // ourselves so the localStorage entry is explicit rather than relying on
      // the app having already stored it. (A second `storageState({ path })`
      // call used to sit here — the writeFileSync below immediately overwrote
      // the file it produced, so it only cost a round trip.)
      const state = await ctx.storageState();
      state.origins = [{
        origin: PORTAL,
        localStorage: [
          { name: 'acs_auth', value: JSON.stringify({ accessToken: body.accessToken, employee: body.employee }) },
          { name: 'acs_refresh', value: body.refreshToken || '' },
        ],
      }];
      fs.writeFileSync(path.join(AUTH_DIR, `${role}.json`), JSON.stringify(state, null, 2));
      // eslint-disable-next-line no-console
      console.log(`[e2e] signed in as ${role} (${body.employee?.email || creds.email})`);
    }
  } finally {
    await ctx.dispose();
  }
};
