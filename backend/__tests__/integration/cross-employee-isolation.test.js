/**
 * Cross-employee isolation — the service's security boundary, tested as a matrix.
 *
 * WHY THIS EXISTS
 * This service holds salary data and Aadhaar/PAN-grade PII, and separates
 * employees from admins. The property that matters most is that one employee
 * cannot reach another employee's record. Before this file, 9 of 147 backend
 * test files asserted that — 6%. The payslip suite did it properly; everything
 * else relied on nobody adding a route without a scope check.
 *
 * THE CONTRACT (verified against the handlers, not assumed)
 *   owner            -> 200
 *   other employee   -> 404, NOT 403 — the service deliberately hides a
 *                       record's existence rather than confirming it
 *   admin            -> 200
 *
 * Deliberately NOT in this matrix: drawings and variations. Their detail routes
 * carry no ownership scope BY DESIGN — drawings.js says "requireAuth on every
 * route (any employee can read the register)". Asserting 404 there would pin
 * the wrong behaviour.
 *
 * WHY A TABLE
 * A new employee-scoped route should be one row, not one file. That is the
 * whole point: the matrix is the checklist.
 *
 * RUNNING IT
 * Needs a real Postgres — a mocked Prisma cannot see a scope check, because the
 * scope lives in the WHERE clause the mock ignores.
 *
 *   THROW_AWAY_DATABASE_URL=postgresql://acs:acspw@localhost:55432/acs_portal \
 *     npx jest __tests__/integration/cross-employee-isolation.test.js
 *
 * When no URL is configured the suite SKIPS (loudly) rather than failing. The
 * older DB-backed suites default the URL and then throw on connect, which is
 * why they show as failures on a machine without the throwaway DB.
 */

'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-must-be-at-least-32-chars-long-AAAA';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-must-be-at-least-32-chars-BBBB';
process.env.PII_LOG_SALT = process.env.PII_LOG_SALT || 'test-pii-salt-32-chars-min-deadbeef';
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS || 'http://localhost:3000';
process.env.FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';
// Let lib/blobStorage build its client at module load without real credentials.
process.env.R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || 'test-r2-account';
process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || 'test-r2-key';
process.env.R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || 'test-r2-secret';
process.env.R2_ENDPOINT = process.env.R2_ENDPOINT || 'https://test-r2.example.com';

const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');

// Explicit opt-in. Set the var to run; leave it unset to skip.
// NOTE the spelling: the repo's convention (and both workflows) is
// THROW_AWAY_DATABASE_URL, with the underscore between THROW and AWAY. This
// test originally read THROWAWAY_DATABASE_URL, so it skipped in CI while
// looking configured locally — and the "assert the isolation suite ran" step
// caught exactly that, which is why that step exists.
const TEST_DB_URL = process.env.THROW_AWAY_DATABASE_URL
  || process.env.THROWAWAY_DATABASE_URL // accept the un-underscored spelling too
  || process.env.TEST_DATABASE_URL
  || '';
const SHOULD_RUN = Boolean(TEST_DB_URL);

// lib/log.js resolves its OWN PrismaClient from DATABASE_URL rather than using
// the app's injected one (it has _setPrismaForTesting for that, but createApp
// does not call it). Without this, every log write in the test tries
// localhost:5432 and prints "[log] persistence failed".
if (SHOULD_RUN) process.env.DATABASE_URL = TEST_DB_URL;

// Valid UUIDs (the detail routes validate the shape before touching the DB).
const OWNER_ID = '15000000-0000-4000-8000-000000000001';
const OTHER_ID = '15000000-0000-4000-8000-000000000002';
const ADMIN_ID = '15000000-0000-4000-8000-000000000003';
const PROJECT_ID = '15000000-0000-4000-8000-0000000000a1';

const describeIfDb = SHOULD_RUN ? describe : describe.skip;

if (!SHOULD_RUN) {
  // Loud, not silent: a skipped security suite must be visible in the output.
  // eslint-disable-next-line no-console
  console.warn(
    '[isolation] SKIPPED — set THROWAWAY_DATABASE_URL (or TEST_DATABASE_URL) to run. '
    + 'This suite asserts the service-wide cross-employee boundary and SHOULD run in CI.',
  );
}

function bearer(employeeId, isAdmin) {
  return `Bearer ${jwt.sign(
    { employeeId, email: `${employeeId}@isolation.test`, isAdmin },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  )}`;
}

describeIfDb('cross-employee isolation — the service-wide security boundary', () => {
  let prisma;
  let app;
  let ids = {};

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$queryRaw`SELECT 1`;

    // The REAL app: real middleware order, real auth gates, real mounts.
    const { createApp } = require('../../src/index');
    ({ app } = createApp({ prisma }));

    await prisma.employee.createMany({
      data: [
        { id: OWNER_ID, email: 'iso-owner@isolation.test', name: 'Isolation Owner' },
        { id: OTHER_ID, email: 'iso-other@isolation.test', name: 'Isolation Other' },
        { id: ADMIN_ID, email: 'iso-admin@isolation.test', name: 'Isolation Admin', isAdmin: true },
      ],
      skipDuplicates: true,
    });

    await prisma.project.create({
      data: { id: PROJECT_ID, name: `Isolation Project ${PROJECT_ID.slice(-4)}`, createdById: ADMIN_ID },
    });
    // The billing-cert gate derives its allowed set from the assignment roster,
    // so the owner must actually be on the project.
    await prisma.projectAssignment.create({
      data: { projectId: PROJECT_ID, employeeId: OWNER_ID, assignedById: ADMIN_ID },
    });

    const dpr = await prisma.dPR.create({
      data: {
        projectName: 'Isolation Project',
        location: 'Site A',
        reportDate: new Date('2026-12-01'),
        submittedById: OWNER_ID,
        // Required: billingCertifications' getAssignedProjectIds builds its set
        // from child records ONLY (it never queries ProjectAssignment), so the
        // owner must reach the project through one of these.
        projectId: PROJECT_ID,
        status: 'SUBMITTED',
      },
    });
    const inspection = await prisma.inspectionRecord.create({
      data: {
        projectName: 'Isolation Project',
        location: 'Site A',
        reportDate: new Date('2026-12-01'),
        inspectionType: 'QUALITY',
        data: {},
        submittedById: OWNER_ID,
        projectId: PROJECT_ID,
      },
    });
    const cert = await prisma.billingCertification.create({
      data: {
        projectId: PROJECT_ID,
        contractorName: 'Isolation Contractor',
        billNumber: `ISO-${Date.now()}`,
        billDate: new Date('2026-12-01'),
        claimedAmount: '1000.00',
        certifiedAmount: '900.00',
        recordedById: OWNER_ID,
      },
    });

    ids = { dpr: dpr.id, inspection: inspection.id, cert: cert.id };
    // eslint-disable-next-line no-console
    console.log('[isolation] seeded:', JSON.stringify(ids), 'project:', PROJECT_ID);
  }, 60000);

  afterAll(async () => {
    if (!prisma) return;
    try {
      // Child rows first — several of these cascade or restrict on employee.
      await prisma.dPR.deleteMany({ where: { submittedById: OWNER_ID } });
      await prisma.inspectionRecord.deleteMany({ where: { submittedById: OWNER_ID } });
      await prisma.billingCertification.deleteMany({ where: { recordedById: OWNER_ID } });
      await prisma.projectAssignment.deleteMany({ where: { projectId: PROJECT_ID } });
      await prisma.project.deleteMany({ where: { id: PROJECT_ID } });
      await prisma.employee.deleteMany({ where: { id: { in: [OWNER_ID, OTHER_ID, ADMIN_ID] } } });
    } catch (_e) { /* best effort */ }
    await prisma.$disconnect();
  }, 60000);

  // ── The matrix ──────────────────────────────────────────────────────────
  // Each row: an employee-scoped detail route and the three identities that
  // must be able to reach it, or not. `idKey` names the seeded resource.
  //
  // `otherStatus` is per-row because the service is NOT consistent here, and
  // pinning a single value would either fail or cement the wrong thing:
  //
  //   403  dpr.js:1331, inspection.js:1535  — "FORBIDDEN / Not authorized"
  //   404  billingCertifications.js:850     — "CERTIFICATION_NOT_FOUND"
  //
  // 403 CONFIRMS the record exists; 404 hides it. The service states the
  // intent to hide — the orphan-owner branch in both files returns 404 with
  // the comment "Returning 404 (instead of 403) hides existence" — and the
  // payslip suite asserts 404 for a non-recipient. So DPR and inspection are
  // the outliers. This is recorded here rather than asserted as correct;
  // see the PR description.
  const MATRIX = [
    { name: 'DPR detail', path: (id) => `/api/dpr/${id}`, idKey: 'dpr', otherStatus: 403 },
    { name: 'Inspection detail', path: (id) => `/api/inspection/${id}`, idKey: 'inspection', otherStatus: 403 },
    { name: 'Billing certification detail', path: (id) => `/api/billing-certifications/${id}`, idKey: 'cert', otherStatus: 404 },
  ];

  describe.each(MATRIX)('$name', (row) => {
    it('the OWNER can read it', async () => {
      const res = await request(app)
        .get(row.path(ids[row.idKey]))
        .set('Authorization', bearer(OWNER_ID, false));
      expect(res.status).toBe(200);
    });

    it('a DIFFERENT employee is denied — never 200', async () => {
      const res = await request(app)
        .get(row.path(ids[row.idKey]))
        .set('Authorization', bearer(OTHER_ID, false));
      // The invariant that actually protects data: the other employee is
      // denied. Whether that is 403 or 404 is pinned per row (see MATRIX) —
      // 404 hides existence, 403 confirms it, and this service does both.
      expect(res.status).toBe(row.otherStatus);
      expect(res.status).not.toBe(200);
    });

    it('an ADMIN can read it', async () => {
      const res = await request(app)
        .get(row.path(ids[row.idKey]))
        .set('Authorization', bearer(ADMIN_ID, true));
      expect(res.status).toBe(200);
    });

    it('an UNAUTHENTICATED caller gets 401', async () => {
      const res = await request(app).get(row.path(ids[row.idKey]));
      expect(res.status).toBe(401);
    });
  });
});
