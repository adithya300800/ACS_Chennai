/**
 * Frontend↔backend route contract — the drift class, tested in one place.
 *
 * WHY THIS EXISTS
 * The dominant defect in this service is drift between the two sides, where
 * each side is internally consistent and the wire between them is wrong. Every
 * unit test on either side passes, because each side only tests itself:
 *
 *   - My Payslips sent `limit=50`; the API read `take` and defaulted to 24,
 *     so payslips older than the 24 newest were unreachable.
 *   - Training read `result.invalidIds`; the API returned `invalidInputs`,
 *     so the message could never appear.
 *
 * A mocked Prisma cannot see any of that. Reading BOTH sides can.
 *
 * WHAT IT ASSERTS
 *   1. Every STATIC path the frontend calls resolves to a mounted backend
 *      route (method + normalised path).
 *   2. Every file in `src/routes/` is actually mounted in `index.js` — an
 *      unmounted route file is invisible to users AND to every test.
 *
 * WHY STATIC PATHS ONLY
 * Template-literal paths (`/dpr/${id}`) are dynamic and need param
 * normalisation to compare, which produces false positives. Static paths are
 * unambiguous, and they are where drift actually happened. A dynamic path that
 * is wrong shows up as a 404 in the isolation matrix or a journey test instead.
 *
 * WHY THIS IS NOT A MOCK
 * It parses the real route files and the real api.js. Nothing is stubbed, so
 * it cannot pass because a mock agreed with itself.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..', '..');
const BACKEND_SRC = path.join(REPO, 'backend', 'src');
const ROUTES_DIR = path.join(BACKEND_SRC, 'routes');
const FRONTEND_API = path.join(REPO, 'src', 'lib', 'api.js');

const indexSrc = fs.readFileSync(path.join(BACKEND_SRC, 'index.js'), 'utf8');

// ── Backend: which file is mounted at which prefix ────────────────────────
// Parsed from the require + app.use pairs rather than guessed from the
// filename, because they do not match: projects.js mounts as `projectRoutes`,
// variations.js as `variationRoutes`, googleAuth.js as `googleAuthRouter`.
function backendMounts() {
  const varToFile = {};
  for (const m of indexSrc.matchAll(/const\s+(\w+)\s*=\s*require\('\.\/routes\/([\w.-]+)'\)/g)) {
    varToFile[m[1]] = `${m[2]}.js`;
  }
  const mounts = [];
  for (const m of indexSrc.matchAll(/app\.use\(\s*'(\/api[^']*)'\s*,\s*([^)]+)\)/g)) {
    const prefix = m[1];
    const tail = m[2].trim();
    // shape 2: app.use('/api/admin/payslips/upload', mw, payslipRoutes.adminUploadRouter)
    const sub = tail.match(/(\w+)\.(\w+)\s*$/);
    if (sub && varToFile[sub[1]]) {
      mounts.push({ file: varToFile[sub[1]], prefix, routerVar: sub[2] });
    } else {
      const v = tail.split(',').pop().trim();
      if (varToFile[v]) mounts.push({ file: varToFile[v], prefix, routerVar: 'router' });
    }
  }
  return mounts;
}

function backendRoutes() {
  const out = new Set();
  for (const { file, prefix, routerVar } of backendMounts()) {
    const src = fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8');
    // No regex escaping is needed for `routerVar`: it is only ever taken from a
    // `(\w+)` capture or from a key of varToFile (itself built from `const
    // (\w+) = require(...)`), so it is always [A-Za-z0-9_]. An earlier version
    // called `.replace('$', '\\$')`, which replaces only the FIRST occurrence —
    // CodeQL flagged it as incomplete sanitization (js/incomplete-sanitization).
    // Removing it is the fix: there is nothing to escape.
    const re = new RegExp(`${routerVar}\\.(get|post|put|patch|delete)\\(\\s*'([^']*)'`, 'g');
    for (const m of src.matchAll(re)) {
      out.add(`${m[1].toUpperCase()} ${prefix}${m[2] === '/' ? '' : m[2]}`);
    }
    // lib/uploadRoutes.js registers /sas-url and /confirm-upload on whichever
    // router is handed to it. Those are real contract paths and would
    // otherwise look like drift.
    if (src.includes('mountUploadRoutes')) {
      for (const p of ['/sas-url', '/confirm-upload']) out.add(`POST ${prefix}${p}`);
    }
  }
  return out;
}

// ── Frontend: the static paths api.js calls ───────────────────────────────
function frontendCalls() {
  const src = fs.readFileSync(FRONTEND_API, 'utf8');
  const out = new Set();
  for (const m of src.matchAll(/api\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
    out.add(`${m[1].toUpperCase()} /api${m[2].split('?')[0]}`);
  }
  return out;
}

const norm = (s) => s.replace(/:[A-Za-z_][\w]*/g, ':p').replace(/\/+$/, '');

describe('frontend↔backend route contract', () => {
  const backend = backendRoutes();
  const frontend = frontendCalls();

  it('extracted a plausible route surface on both sides', () => {
    // Guard against the extractor silently matching nothing — a contract test
    // that compares two empty sets passes for the wrong reason.
    expect(backend.size).toBeGreaterThan(100);
    expect(frontend.size).toBeGreaterThan(30);
  });

  it('every static path the frontend calls has a mounted backend route', () => {
    const backendNorm = new Set([...backend].map(norm));
    const unmatched = [...frontend].filter((c) => !backendNorm.has(norm(c))).sort();
    // The diff is the message: a failure here names exactly which call drifted.
    expect(unmatched).toEqual([]);
  });

  it('every route file is mounted — an unmounted file is invisible AND untested', () => {
    const mounted = new Set(backendMounts().map((m) => m.file));
    const onDisk = fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.js'));
    const orphaned = onDisk.filter((f) => !mounted.has(f)).sort();
    expect(orphaned).toEqual([]);
  });
});
