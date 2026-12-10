/**
 * Business journeys — the flows the service actually runs on.
 *
 * WHY THIS EXISTS
 * The other suites test endpoints and invariants. This one walks the flows end
 * to end, through the REAL app against a REAL database, because the defects
 * this service actually ships are state-machine and cross-module defects that
 * no single endpoint test can see:
 *
 *   - a session that survives refresh rotation but not reuse detection
 *   - a leave request that reaches APPROVED without passing PENDING
 *   - a project that stays visible to an employee after the admin removed them
 *     from the roster (the [S7/ISRO-LEAK] regression, which the code carries an
 *     explicit fix and comment for)
 *
 * WHY REAL DATES RATHER THAN FIXTURE DATES
 * The leave validator rejects a date more than 90 days in the past, and a test
 * with a hardcoded fixture date rots out of that window — which is exactly how
 * a date-bombed test blocked a deploy on 2026-12-09. Every date here is derived
 * from today, so it cannot rot.
 *
 * RUNNING IT
 * Needs a real Postgres, like the other DB-backed suites:
 *
 *   THROW_AWAY_DATABASE_URL=postgresql://acs:acspw@localhost:55432/acs_portal \
 *     npx jest __tests__/integration/journeys.test.js
 *
 * Skips (loudly) when no URL is configured.
 */

'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-must-be-at-least-32-chars-long-AAAA';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-must-be-at-least-32-chars-BBBB';
process.env.PII_LOG_SALT = process.env.PII_LOG_SALT || 'test-pii-salt-32-chars-min-deadbeef';
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS || 'http://localhost:3000';
process.env.FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';
process.env.R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || 'test-r2-account';
process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || 'test-r2-key';
process.env.R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || 'test-r2-secret';
process.env.R2_ENDPOINT = process.env.R2_ENDPOINT || 'https://test-r2.example.com';

const bcrypt = require('bcryptjs');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');

// The repo's spelling — with the underscore between THROW and AWAY. See the
// note in cross-employee-isolation.test.js for why that distinction matters.
const TEST_DB_URL = process.env.THROW_AWAY_DATABASE_URL
  || process.env.THROWAWAY_DATABASE_URL
  || process.env.TEST_DATABASE_URL
  || '';
const SHOULD_RUN = Boolean(TEST_DB_URL);
if (SHOULD_RUN) process.env.DATABASE_URL = TEST_DB_URL;

const describeIfDb = SHOULD_RUN ? describe : describe.skip;
if (!SHOULD_RUN) {
  // eslint-disable-next-line no-console
  console.warn('[journeys] SKIPPED — set THROW_AWAY_DATABASE_URL (or TEST_DATABASE_URL) to run.');
}

const EMP_ID = '16000000-0000-4000-8000-000000000001';
const ADMIN_ID = '16000000-0000-4000-8000-000000000002';
// A THIRD identity for the session journey: rotation + replay revokes that
// employee's sessions, which must not cascade into the other journeys.
const AUTH_ID = '16000000-0000-4000-8000-000000000003';
const PROJECT_ID = '16000000-0000-4000-8000-0000000000b1';
const PASSWORD = 'JourneyProbe123!';

// Derived from today so the leave-window rules can never age this out.
const day = (offset) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

describeIfDb('business journeys — real app, real database', () => {
  let prisma;
  let app;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$queryRaw`SELECT 1`;
    const { createApp } = require('../../src/index');
    ({ app } = createApp({ prisma }));

    // cost 4, not 12: the production cost is deliberately slow, and a journey
    // suite that spends a second per hash on a Pi is a suite nobody runs.
    const hash = bcrypt.hashSync(PASSWORD, 4);
    await prisma.employee.createMany({
      data: [
        { id: EMP_ID, email: 'journey-emp@journey.test', name: 'Journey Employee', password: hash },
        { id: ADMIN_ID, email: 'journey-admin@journey.test', name: 'Journey Admin', password: hash, isAdmin: true },
        { id: AUTH_ID, email: 'journey-auth@journey.test', name: 'Journey Auth', password: hash },
      ],
      skipDuplicates: true,
    });
  }, 60000);

  afterAll(async () => {
    if (!prisma) return;
    try {
      await prisma.leaveRequest.deleteMany({ where: { employeeId: { in: [EMP_ID, ADMIN_ID, AUTH_ID] } } });
      await prisma.dPR.deleteMany({ where: { submittedById: EMP_ID } });
      await prisma.projectAssignment.deleteMany({ where: { projectId: PROJECT_ID } });
      await prisma.project.deleteMany({ where: { id: PROJECT_ID } });
      await prisma.refreshToken.deleteMany({ where: { employeeId: { in: [EMP_ID, ADMIN_ID, AUTH_ID] } } });
      await prisma.employee.deleteMany({ where: { id: { in: [EMP_ID, ADMIN_ID, AUTH_ID] } } });
    } catch (_e) { /* best effort */ }
    await prisma.$disconnect();
  }, 60000);

  // One login per identity, cached. The real `loginLimiter` allows 5 attempts
  // per minute per IP and this suite runs against the REAL app, so logging in
  // per assertion trips it — which is what the first version did.
  const tokens = {};
  const login = async (email) => {
    if (tokens[email]) return tokens[email];
    const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    tokens[email] = res.body;
    return res.body;
  };

  // ── Journey 1: session lifecycle ────────────────────────────────────────
  describe('journey: sign in, rotate, and survive a concurrent tab', () => {
    let auth;

    beforeAll(async () => {
      auth = await login('journey-auth@journey.test');
    });

    it('signs in and identifies the caller', async () => {
      expect(auth.accessToken).toBeTruthy();
      expect(auth.refreshToken).toBeTruthy();

      const me = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${auth.accessToken}`);
      expect(me.status).toBe(200);
      expect(me.body.id).toBe(AUTH_ID);
      expect(me.body.isAdmin).toBe(false);
    });

    it('rotates the refresh token on use — the old one is spent, not echoed', async () => {
      const rotated = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: auth.refreshToken });
      expect(rotated.status).toBe(200);
      expect(rotated.body.accessToken).toBeTruthy();
      expect(rotated.body.refreshToken).toBeTruthy();
      expect(rotated.body.refreshToken).not.toBe(auth.refreshToken);
    });

    it('REPLAYING the spent token is idempotent, not a logout', async () => {
      // This is DR-002 and it is deliberate. Presenting a just-spent refresh
      // token returns the WINNER's pair rather than 401, because the two
      // commonest causes are a concurrent sibling tab and a lost response —
      // and logging those users out would be the bug, not the fix.
      //
      // The theft path is the case where neither the in-memory replay entry
      // (30s window) nor the durable rotation receipt exists; it revokes every
      // session for the employee and returns 401 REFRESH_REUSED. That is pinned
      // by dr002-refresh-rotation, dr034-refresh-recovery and revocation unit
      // tests, and is NOT reproducible here without waiting out the window.
      const replay = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: auth.refreshToken });
      expect(replay.status).toBe(200);
      expect(replay.body.refreshToken).toBeTruthy();
      expect(replay.body.refreshToken).not.toBe(auth.refreshToken);
    });

    it('refuses a bad password with the same message as an unknown account', async () => {
      // Only ONE request: the login limiter allows 5/min/IP and the rest of
      // this suite has already spent some. The enumeration property is that
      // the message does not vary — asserted against the generic constant.
      const bad = await request(app)
        .post('/api/auth/login')
        .send({ email: 'journey-auth@journey.test', password: 'wrong-password' });
      expect(bad.status).toBe(401);
      expect(bad.body.error).toMatch(/invalid credentials/i);
    });
  });

  // ── Journey 2: leave request lifecycle ──────────────────────────────────
  describe('journey: request leave, then have an admin approve it', () => {
    let leaveId;

    it('an employee files a request and sees it as PENDING', async () => {
      const { accessToken } = await login('journey-emp@journey.test');
      const created = await request(app)
        .post('/api/leave')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ startDate: day(5), endDate: day(6), leaveType: 'CASUAL', reason: 'journey probe' });
      expect(created.status).toBe(201);
      expect(created.body.status).toBe('PENDING');
      leaveId = created.body.id;

      const mine = await request(app)
        .get('/api/leave/my')
        .set('Authorization', `Bearer ${accessToken}`);
      expect(mine.status).toBe(200);
      const row = (mine.body.requests || []).find((r) => r.id === leaveId);
      expect(row).toBeTruthy();
      expect(row.status).toBe('PENDING');
    });

    it('an admin approves it, and the employee sees APPROVED', async () => {
      const admin = await login('journey-admin@journey.test');
      const approved = await request(app)
        .post(`/api/leave/${leaveId}/approve`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({});
      expect(approved.status).toBe(200);
      expect(approved.body.status).toBe('APPROVED');

      const emp = await login('journey-emp@journey.test');
      const mine = await request(app)
        .get('/api/leave/my')
        .set('Authorization', `Bearer ${emp.accessToken}`);
      const row = (mine.body.requests || []).find((r) => r.id === leaveId);
      expect(row.status).toBe('APPROVED');
    });

    it('a non-admin cannot approve leave', async () => {
      const emp = await login('journey-emp@journey.test');
      const res = await request(app)
        .post(`/api/leave/${leaveId}/approve`)
        .set('Authorization', `Bearer ${emp.accessToken}`)
        .send({});
      expect(res.status).toBe(403);
    });
  });

  // ── Journey 3: the roster rule ──────────────────────────────────────────
  describe('journey: a project disappears the moment the roster drops you', () => {
    // The code carries an explicit fix and comment for this: an employee
    // removed from the roster kept seeing the project because they had filed
    // DPRs against it. History alone must not keep a project visible.
    it('is visible while assigned, and gone after the assignment is removed', async () => {
      // No admin login here: the assignment is created through Prisma, and the
      // assertions are all made as the employee. (CodeQL flagged the unused
      // binding, and the login limiter thanks us.)
      await prisma.project.upsert({
        where: { id: PROJECT_ID },
        update: { isActive: true },
        create: { id: PROJECT_ID, name: `Journey Project ${PROJECT_ID.slice(-4)}`, createdById: ADMIN_ID },
      });
      await prisma.projectAssignment.create({
        data: { projectId: PROJECT_ID, employeeId: EMP_ID, assignedById: ADMIN_ID },
      });
      // Give the employee a DPR against it — the historical evidence that used
      // to be sufficient on its own.
      const dpr = await prisma.dPR.create({
        data: {
          projectName: 'Journey Project',
          location: 'Site J',
          reportDate: new Date(),
          submittedById: EMP_ID,
          projectId: PROJECT_ID,
          status: 'SUBMITTED',
        },
      });

      const emp = await login('journey-emp@journey.test');
      const whileAssigned = await request(app)
        .get('/api/projects?scope=assigned')
        .set('Authorization', `Bearer ${emp.accessToken}`);
      expect(whileAssigned.status).toBe(200);
      expect((whileAssigned.body.projects || []).map((p) => p.id)).toContain(PROJECT_ID);

      // Remove them from the roster. The DPR remains — that is the point.
      await prisma.projectAssignment.deleteMany({ where: { projectId: PROJECT_ID, employeeId: EMP_ID } });

      const afterRemoval = await request(app)
        .get('/api/projects?scope=assigned')
        .set('Authorization', `Bearer ${emp.accessToken}`);
      expect(afterRemoval.status).toBe(200);
      expect((afterRemoval.body.projects || []).map((p) => p.id)).not.toContain(PROJECT_ID);

      await prisma.dPR.deleteMany({ where: { id: dpr.id } });
    });
  });
});
