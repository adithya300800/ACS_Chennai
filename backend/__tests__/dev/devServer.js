'use strict';

// LOCAL DEV HARNESS (test-scoped). Boots the REAL portal Express app — the
// same `createApp()` the production entry point uses — with a local-filesystem
// BOQ storage shim instead of Cloudflare R2, so the full
//   portal UI -> portal backend -> BOQ service
// flow can be exercised locally with no cloud credentials.
//
// Scope: everything here lives under `backend/__tests__/dev/`. `src/` is not
// modified. The only "trick" is injecting the shim into `require.cache` for
// `src/lib/boqStorage` before the app loads it.
//
// Run:  node __tests__/dev/devServer.js
//   - portal backend  -> http://127.0.0.1:8080   (PORT from .env)
//   - local blob server -> http://127.0.0.1:9100
// Requires the BOQ service on BOQ_BASE_URL (default http://127.0.0.1:8000).

const path = require('path');

// NODE_ENV=test is the code's own documented escape hatch: src/lib/boqClient.js
// refuses a non-HTTPS BOQ_BASE_URL unless NODE_ENV === 'test'. It also disables
// the production-only ALLOWED_ORIGINS boot guard. No code change needed.
process.env.NODE_ENV = 'test';
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
process.env.NODE_ENV = 'test';

process.env.DEV_BLOB_DIR = process.env.DEV_BLOB_DIR || require('path').join(__dirname, '..', '..', '..', '.dev-blobs');
process.env.DEV_BLOB_URL = process.env.DEV_BLOB_URL || 'http://127.0.0.1:9100';

// 1) Install the local storage shim BEFORE src/index.js requires the BOQ route,
//    so `require('../lib/boqStorage')` inside the route resolves to the shim.
const shimPath = require.resolve('../../src/lib/boqStorage');
require.cache[shimPath] = {
  id: shimPath,
  filename: shimPath,
  loaded: true,
  exports: require('./localBoqStorage'),
};

// 2) Local blob server (the PUT/GET target of the shim's "presigned" URLs).
require('./localBlobServer').start();

// 3) The real app, with a stub blobStorage so /ready's R2 probe never leaves
//    the machine. Prisma uses DATABASE_URL from .env.
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const stubBlobStorage = {
  REQUIRED_BUCKETS: [],
  getClient() {
    return {
      send: async () => {
        const err = new Error('R2 disabled in the local dev harness');
        err.$metadata = { httpStatusCode: 404 };
        throw err;
      },
    };
  },
};

const { createApp } = require('../../src/index');
const { app } = createApp({ prisma, blobStorage: stubBlobStorage });

const PORT = Number(process.env.PORT || 8080);
// Bind to all interfaces by default so other devices on the LAN can reach the
// portal. Set DEV_BIND_HOST=127.0.0.1 to keep it loopback-only.
const BIND = process.env.DEV_BIND_HOST || '0.0.0.0';
app.listen(PORT, BIND, () => {
  console.log(`[dev-portal] backend on http://${BIND}:${PORT}`);
  console.log(`[dev-portal] BOQ_BASE_URL=${process.env.BOQ_BASE_URL}`);
  console.log(`[dev-portal] blob base URL=${process.env.DEV_BLOB_URL}`);
  console.log('[dev-portal] BOQ storage: LOCAL DISK shim (no R2)');
});
