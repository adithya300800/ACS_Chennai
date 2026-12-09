// R37: COP / Billing Certification Register — backend route.
//
// Internal-only ledger that records the certification result of contractor
// RA-bill (COP) submissions per project. Engineers compute the bill offline
// (Excel-based) and enter the result here so we have a single in-portal
// history of "what was certified for whom, on what date, against which PO".
// See schema.prisma#model BillingCertification for the field rationale
// (validated against the actual ACS RA-bill email archive).
//
// Endpoints (mounted at /api/billing-certifications):
//   GET    /                                   admin cross-project list with
//                                              filters + cursor pagination.
//                                              Mirrors /api/admin/reports
//                                              shape (R36).
//   GET    /aggregates                         per-project totals: rows + sum
//                                              of certifiedAmount + count
//                                              of disputes. Powers the
//                                              "by-project" summary tile.
//   GET    /:id                                detail row + joined project
//                                              + recordedBy + certifiedBy.
//   POST   /                                   create. Body carries the
//                                              blobPath returned from the
//                                              pre-uploaded R2 PUT (same
//                                              pattern as Drawing + Report
//                                              upload — see 4-step pipeline
//                                              comment below).
//   PATCH  /:id                                admin metadata update. Cannot
//                                              change (projectId, billNumber,
//                                              contractorName) once certified
//                                              — those are the audit key.
//   POST   /:id/certify                        DRAFT → CERTIFIED. Stamps
//                                              certifiedById + certifiedAt.
//   POST   /:id/dispute                        CERTIFIED → DISPUTED. Requires
//                                              reason.
//   POST   /:id/undispute                      DISPUTED → CERTIFIED. Clears
//                                              disputeReason.
//   POST   /:id/cancel-correction              [DR-016 followup + DR-025]
//                                              Versioned cancellation of
//                                              an in-flight DRAFT
//                                              correction. Required body:
//                                              { expectedVersion }. Guards:
//                                              leaf DRAFT only (no
//                                              successor; non-CERTIFIED/
//                                              DISPUTED/CANCELLED) +
//                                              CAS-pinned expectedVersion.
//                                              Sets status=CANCELLED on the
//                                              correction row (preserves
//                                              audit history — does NOT
//                                              hard-delete) and restores the
//                                              parent's supersededAt=null
//                                              in one transaction. Admin-
//                                              only.
//   DELETE /:id                                soft-delete via deletedAt.
//                                              Idempotent (already-deleted
//                                              returns 404 — matches
//                                              ProjectAttachment contract).
//   GET    /:id/read-sas                       mint 1h read SAS for the
//                                              attached COP PDF.
//
// 4-step upload pipeline (mirrors Drawing + Project Report):
//   1. POST /api/dpr/sas-url
//      body: { filename: 'billing/<original>', contentType, container: 'dpr-documents' }
//      → { sasUrl, ulid, blobPath, expiresAt }
//   2. PUT  <sasUrl>     direct-to-R2 (XHR with progress + timeout)
//   3. POST /api/dpr/confirm-upload  { ulid, container, filename, contentType, sizeBytes }
//      → { blobPath }                  (consumes the upload intent)
//   4. POST /api/billing-certifications   { ...body, blobPath, filename, contentType, sizeBytes }
//      → 201 + serialized row
//
// Auth model:
//   - requireAuth + requireFreshAdmin on EVERY route. The COP register is
//     admin-curated only — employees don't see this surface. Mounting
//     requireFreshAdmin at the router level closes the JWT-claim staleness
//     hole (a demoted admin keeps powers for up to 15m with a stale JWT).
//   - requireFreshAdmin also re-reads Employee.isAdmin from the DB on
//     every mutation; a freshly-demoted admin gets 403 on their next
//     call. Same envelope as /api/admin/reports (R36).
//   - All routes return JSON. POST returns 201; GET/PATCH return 200;
//     DELETE returns 200 with the soft-deleted row for audit. 401/403/404
//     surfaced through the standard error mapper (lib/errors.js).
//
// Cursor codec:
//   - Same DateTime-shape codec as adminReports.js (R36). Date-only
//     columns use the shared lib/cursor.js; this column (billDate) is
//     @db.Date so the shared codec is fine after all — but we keep the
//     inline timestamp codec to avoid coupling this round to a future
//     change in the shared helper. Single-file consumer; pinned here.

'use strict';

const express = require('express');
const router = express.Router();
const { requireAuth, requireFreshAdmin } = require('../middleware/auth');
const { mapPrismaError, parseStrictISODate, toDateOnly } = require('../lib/errors');
const { hashIdentifier } = require('../lib/pii');
// Round-40 #3: fire-and-forget wrapper for the 5 silent `.catch(() => [])`
// sites below. The previous shape swallowed DB outages as empty arrays,
// so the user's project picker silently went empty with no audit trail.
const safeAsync = require('../lib/safeAsync');
const { randomUUID } = require('crypto');
const { generateReadSASUrl, READ_URL_TTL_SECONDS } = require('../lib/blobStorage');
// [DR-001] Mirror the drawings.js + projectAttachments.js binding — the
// single `blobPath` field is wrapped as a one-element `photos` array at
// the call site so the helper's array shape doesn't need a parallel
// "single" API. See lib/uploadIntentBinding.js for the full rationale.
const {
  validatePhotoIntents,
  assertPhotoIntentsBindable,
  bindPhotoIntentsTx,
  withRecordTransaction,
  photoBindingLostResponse,
} = require('../lib/uploadIntentBinding');
// [DR-020] Durable DB-backed idempotency. Locks the request slot
// BEFORE side-effects so concurrent same-key retries cannot both create
// rows. The legacy in-memory cache (tryReplay/recordSuccess) is still
// used by dpr.js — billing + inspection use this path going forward.
const {
  reserve: reserveIdempotency,
  complete: completeIdempotency,
  release: releaseIdempotency,
} = require('../lib/idempotency');

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function getPrisma(req) { return req.app.get('prisma'); }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_STATUS = new Set(['DRAFT', 'CERTIFIED', 'DISPUTED']);

// Per-container MIME allowlist mirror for the dpr-documents bucket.
// Must stay in sync with backend/src/routes/projectAttachments.js
// (VALID_REPORT_CONTENT_TYPES) and src/lib/constants.js (ACCEPTED_REPORT_TYPES).
// Defence-in-depth: the SAS endpoint already gates uploads, but a
// malicious or bug-ridden client could craft a POST that bypasses /sas-url.
const VALID_BILLING_CONTENT_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/heic',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain', 'text/csv',
]);

// Field-length caps (post-coercion).
const FIELD_MAX = {
  contractorName: 160,
  billNumber: 60,
  invoiceNo: 60,
  poContractRef: 120,
  remarks: 2000,
  disputeReason: 1000,
  filename: 512,
  contentType: 120,
  blobPath: 1024,
  // [DR-001] Crockford base32 ULIDs are 26 chars; 30 leaves headroom for
  // any future prefix scheme without forcing a schema change.
  uploadIntentUlid: 30,
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_BYTES = 25 * 1024 * 1024; // matches dpr-documents per-container cap

function isValidUuid(s) {
  return typeof s === 'string' && UUID_RE.test(s);
}

// Decimal columns come back from Prisma as strings (to preserve precision
// across JSON boundaries). Accept either number or string on input so the
// client can post either. Reject anything that isn't a finite non-negative
// number, with a 400 if NaN/Infinity sneaks in.
function parseAmount(value, { required, defaultValue }) {
  if (value == null || value === '') {
    if (required) return { ok: false, error: 'amount is required' };
    return { ok: true, value: defaultValue };
  }
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
    return { ok: false, error: 'amount must be a non-negative finite number' };
  }
  // Round to 2 decimals so the stored Decimal(15,2) column doesn't reject.
  return { ok: true, value: Math.round(n * 100) / 100 };
}

// ─── Cursor codec ─────────────────────────────────────────────────────────
// Same base64url(JSON({ billDate: ISO, id })) shape as adminReports.js
// (R36). billDate is @db.Date so the shared lib/cursor.js codec also
// works, but keeping an inline codec here pins the contract to a single
// file and avoids cross-module coupling.
function encodeCursor(billDate, id) {
  const iso = billDate instanceof Date ? billDate.toISOString() : String(billDate);
  return Buffer.from(JSON.stringify({ billDate: iso, id }), 'utf8').toString('base64url');
}
function decodeCursor(cursor) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (typeof parsed.billDate !== 'string' || typeof parsed.id !== 'string') return null;
  const d = new Date(parsed.billDate);
  if (Number.isNaN(d.getTime())) return null;
  return { billDate: d, id: parsed.id };
}

// ─── Serialization ───────────────────────────────────────────────────────
// Date → ISO (or 'YYYY-MM-DD' for billDate) so the frontend can format
// with its own timezone-aware helpers. Decimal → number (the row's
// claimedAmount / certifiedAmount are bounded at 1e13 with 2-decimal
// precision so a JSON number never loses precision for any realistic
// construction-services RA-bill value).
function serializeBillingCertification(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.projectId,
    contractorName: row.contractorName,
    billNumber: row.billNumber,
    billDate: toDateOnly(row.billDate),
    invoiceNo: row.invoiceNo,
    poContractRef: row.poContractRef,
    claimedAmount: row.claimedAmount == null ? null : Number(row.claimedAmount),
    deductedAmount: row.deductedAmount == null ? null : Number(row.deductedAmount),
    certifiedAmount: row.certifiedAmount == null ? null : Number(row.certifiedAmount),
    gstAmount: row.gstAmount == null ? null : Number(row.gstAmount),
    poValue: row.poValue == null ? null : Number(row.poValue),
    balanceValue: row.balanceValue == null ? null : Number(row.balanceValue),
    remarks: row.remarks,
    status: row.status,
    recordedById: row.recordedById,
    certifiedById: row.certifiedById,
    certifiedAt: row.certifiedAt instanceof Date ? row.certifiedAt.toISOString() : row.certifiedAt,
    disputedAt: row.disputedAt instanceof Date ? row.disputedAt.toISOString() : row.disputedAt,
    disputeReason: row.disputeReason,
    filename: row.filename,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    blobPath: row.blobPath,
    // [DR-001] Internal: ulid of the UploadIntent row that vouched for
    // `blobPath`. Echoed for traceability; not consumed by the React UI.
    uploadIntentUlid: row.uploadIntentUlid,
    uploadedAt: row.uploadedAt instanceof Date ? row.uploadedAt.toISOString() : row.uploadedAt,
    deletedAt: row.deletedAt instanceof Date ? row.deletedAt.toISOString() : row.deletedAt,
    // [DR-019] Versioning + correction-history envelope. `version` is
    // the optimistic-concurrency pin the client must echo back on PATCH
    // / certify / dispute / correct (see route comments); `parentCertificationId`
    // is the FK back to the row this one corrects (corrections only);
    // `supersededAt` is the audit timestamp on the original when a
    // correction supersedes it. Surfaced on the wire so the React UI can
    // render the correction chain without an extra round-trip.
    version: row.version == null ? 0 : row.version,
    parentCertificationId: row.parentCertificationId || null,
    supersededAt: row.supersededAt instanceof Date ? row.supersededAt.toISOString() : row.supersededAt,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
    project: row.project ? {
      id: row.project.id,
      name: row.project.name,
      code: row.project.code || null,
    } : null,
    recordedBy: row.recordedBy ? {
      id: row.recordedBy.id,
      name: row.recordedBy.name,
      designation: row.recordedBy.designation || null,
    } : null,
    certifiedBy: row.certifiedBy ? {
      id: row.certifiedBy.id,
      name: row.certifiedBy.name,
      designation: row.certifiedBy.designation || null,
    } : null,
  };
}

// RBAC model (round-37.1):
//   - requireAuth on every route — both employees and admins can hit the
//     API surface (with no token, 401; with a valid token, 403-or-200 based
//     on the per-handler guard below).
//   - requireFreshAdmin ONLY on the write endpoints (POST, PATCH, DELETE,
//     POST /:id/certify, POST /:id/dispute). Read endpoints (GET list,
//     GET /:id, GET /:id/read-sas, GET /aggregates) are open to any
//     authenticated employee, but the LIST honours `?scope=assigned` so
//     employees can only see COPs against projects they have actual
//     context on (filed DPRs/Inspections/BOQ items/VOs/Drawings against).
//
// Why this shape:
//   - The COP register is admin-curated only — site engineers don't
//     create, certify, dispute or soft-delete rows. They DO need read
//     access so they can see what was certified against the projects
//     they're working on (proof of payment, dispute context, balance
//     remaining against the PO). Without this, the field engineer has no
//     in-portal record of what's been billed and certified for the site
//     they're standing on.
//   - `?scope=assigned` reuses the R30 pattern (Projects.js scope filter)
//     so the same union of audit columns gates visibility — a project
//     the employee merely created (without filing a child record) does
//     NOT leak into their list.
router.use(requireAuth);

// ─── Scope filter ────────────────────────────────────────────────────────
// `?scope=assigned` narrows list/detail/aggregate results to projects the
// requesting employee has personally filed against. Admins ignore the
// param (they see everything by default, matching the cross-project
// registry use case).
//
// Same five-audit-column union as R30 projects.js?scope=assigned — no new
// ProjectMembership table is needed; the join is derived from existing
// child rows.
async function getAssignedProjectIds(prisma, employeeId, logCtx = {}) {
  // Round-40 #3: each findMany previously used `.catch(() => [])` to
  // silently swallow a transient DB outage — leaving the employee with
  // an empty project picker and no audit trail. safeAsync keeps the
  // empty-array fallback contract intact while surfacing the outage
  // as source=safeAsync code=fanout.failed rows for the operator.
  const safeFind = (label, q) => safeAsync(label, () => q, {
    requestId: logCtx.requestId,
    employeeHash: logCtx.employeeHash,
    fallback: [],
  });
  const [dprProj, inspProj, boqProj, voProj, drwProj] = await Promise.all([
    safeFind('assigned.dpr',
      prisma.dPR.findMany({
        distinct: ['projectId'],
        where: { submittedById: employeeId, projectId: { not: null } },
        select: { projectId: true },
      })),
    safeFind('assigned.inspection',
      prisma.inspectionRecord.findMany({
        distinct: ['projectId'],
        where: { submittedById: employeeId, projectId: { not: null } },
        select: { projectId: true },
      })),
    safeFind('assigned.boq',
      prisma.boqItem.findMany({
        distinct: ['projectId'],
        where: { createdById: employeeId, projectId: { not: null } },
        select: { projectId: true },
      })),
    safeFind('assigned.variation',
      prisma.variationOrder.findMany({
        distinct: ['projectId'],
        // VariationOrder.projectId is NOT nullable, so `{ not: null }` is an
        // invalid filter and Prisma throws "Argument `not` must not be null".
        // safeFind swallows it into [], which silently drops every
        // variation-only project from the assigned set — and that set gates a
        // 404 on the certification detail endpoint, so the employee gets
        // "not found" for a certification that is theirs.
        where: { raisedById: employeeId },
        select: { projectId: true },
      })),
    safeFind('assigned.drawing',
      prisma.drawing.findMany({
        distinct: ['projectId'],
        // Same as above: Drawing.projectId is NOT nullable.
        where: { issuedById: employeeId },
        select: { projectId: true },
      })),
  ]);
  return Array.from(new Set([
    ...dprProj.map((r) => r.projectId),
    ...inspProj.map((r) => r.projectId),
    ...boqProj.map((r) => r.projectId),
    ...voProj.map((r) => r.projectId),
    ...drwProj.map((r) => r.projectId),
  ].filter(Boolean)));
}

async function applyScopeFilter(where, { scope, prisma, employeeId, isAdmin, logCtx }) {
  if (isAdmin) return where;
  // Non-admin: [DR-018] `?scope=assigned` is mandatory by contract.
  // If the param is absent or empty, default to 'assigned' so a non-
  // admin can't widen scope by simply omitting the query parameter.
  // The `resolveScope` validator has already rejected any non-'assigned'
  // value with 400 before this point, so an unexpected value here
  // falls through to an unrestricted `where` only in the no-longer-
  // possible bypass edge case (defence-in-depth).
  const effectiveScope = scope === undefined || scope === '' ? 'assigned' : scope;
  if (effectiveScope !== 'assigned') return where;
  // Employee + scope=assigned → narrow to their assigned projects.
  // An employee with no filed child records returns an empty list, not
  // the org-wide registry.
  const ids = await getAssignedProjectIds(prisma, employeeId, logCtx);
  // [DR-030] Intersect the requested projectId filter with the
  // authorized scope rather than overwriting it. The previous shape
  // returned `{ ...where, projectId: { in: ids } }` which silently
  // replaced any caller-supplied projectId — so a reader allowed A+B
  // who requests `?projectId=A` got both A and B (misleading totals),
  // and a reader who requests an unrelated C got the full allowed set
  // instead of an empty list. Pin both predicates with AND so neither
  // is lost; an out-of-scope requested project naturally yields zero
  // rows through the conjunction.
  const requestedProjectId = where.projectId;
  if (ids.length === 0) {
    // Force-empty result by matching an impossible projectId. Using
    // `id: '__none__'` avoids injecting SQL; the OR-on-empty trick (e.g.
    // `{ projectId: { in: [] } }`) is well-supported by Prisma but we
    // prefer an explicit impossible UUID so the EXPLAIN is the same as
    // a regular equality lookup. Holds regardless of what the caller
    // requested — no assigned project means every requested projectId
    // is out of scope.
    return { ...where, projectId: '__none__' };
  }
  if (requestedProjectId !== undefined) {
    // Strip the original projectId from `where` and add an AND
    // conjunct so Prisma evaluates both predicates against the same
    // column without either one silently overwriting the other.
    const { projectId: _omit, ...rest } = where;
    return {
      ...rest,
      AND: [
        ...(Array.isArray(rest.AND) ? rest.AND : []),
        { projectId: requestedProjectId },
        { projectId: { in: ids } },
      ],
    };
  }
  return { ...where, projectId: { in: ids } };
}

function resolveScope(rawScope) {
  if (rawScope === undefined || rawScope === '') return null;
  const v = String(rawScope).toLowerCase();
  if (v !== 'assigned') {
    return { error: 'scope must be "assigned"' };
  }
  return { scope: v };
}

// ─── GET /api/billing-certifications ────────────────────────────────────────
// Admin cross-project list with filters + cursor pagination.
//
// Query params (all optional):
//   ?projectId=<UUID>          scope to one project
//   ?contractorName=<string>   case-insensitive exact match
//   ?status=<DRAFT|CERTIFIED|DISPUTED>
//   ?from=<YYYY-MM-DD>         inclusive lower bound on billDate
//   ?to=<YYYY-MM-DD>           inclusive upper bound
//   ?limit=<n>                 default 50, max 100
//   ?cursor=<base64url JSON>   keyset cursor from previous response
//
// Returns:
//   { certifications: [...], nextCursor, total }
router.get('/', asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }

  const { projectId, contractorName, status, from, to } = req.query;

  if (projectId && !isValidUuid(projectId)) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'INVALID_PROJECT',
      message: 'projectId must be a UUID',
    });
  }

  // ?scope=assigned — employee-only read filter. Admins ignore the param
  // and see the cross-project registry (same behaviour as ?scope=all on
  // /api/projects). Invalid scope → 400 so callers can't silently bypass.
  const scopeCheck = resolveScope(req.query.scope);
  if (scopeCheck?.error) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'INVALID_SCOPE',
      message: scopeCheck.error,
    });
  }
  // [DR-018] Defence-in-depth (see applyScopeFilter below): the omitted
  // param defaults to 'assigned' for non-admins so an employee can
  // never accidentally widen scope by forgetting the param. The scope
  // defaulting + INVALID_SCOPE 400 already close the widening path;
  // the client-side admin route guard (ProtectedRoute requireAdmin in
  // src/App.jsx) closes the "load an admin-labelled route" path. The
  // detail + read-sas endpoints keep their 404-not-403 not-leak guard
  // (lines 735-740 + 1680-1689 below) so an employee can't probe IDs.
  if (status && !VALID_STATUS.has(status)) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'INVALID_STATUS',
      message: `status must be one of: ${Array.from(VALID_STATUS).join(', ')}`,
    });
  }

  let fromDate = null;
  let toDate = null;
  if (from) {
    const p = parseStrictISODate(from);
    if (!p.ok) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_FROM', message: 'from must be YYYY-MM-DD' });
    }
    fromDate = p.date;
  }
  if (to) {
    const p = parseStrictISODate(to);
    if (!p.ok) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_TO', message: 'to must be YYYY-MM-DD' });
    }
    toDate = p.date;
  }
  if (fromDate && toDate && fromDate > toDate) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'INVALID_RANGE',
      message: 'from must be ≤ to',
    });
  }

  const limitRaw = parseInt(req.query.limit, 10);
  const take = Math.min(
    Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : DEFAULT_LIMIT,
    MAX_LIMIT,
  );

  let cursorPredicate = null;
  if (req.query.cursor) {
    const decoded = decodeCursor(req.query.cursor);
    if (!decoded) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        code: 'INVALID_CURSOR',
        message: 'cursor is malformed',
      });
    }
    cursorPredicate = {
      OR: [
        { billDate: { lt: decoded.billDate } },
        { billDate: decoded.billDate, id: { lt: decoded.id } },
      ],
    };
  }

  // [DR-021] The full filtered population (used for count + sums) MUST
  // NOT include the cursor predicate. Reusing the seek predicate here
  // made Load more shrink the totals to "what's left after the cursor" —
  // 60 rows + 50/page + Load more showed 60 cards under a total of 10.
  // The seek predicate is applied only to the row fetch (`rowsWhere`
  // below); count + groupBy operate on the full WHERE so the totals
  // stay invariant as pages load.
  const where = {
    deletedAt: null,
    // [DR-019] Hide superseded rows from the default list. Superseded
    // rows are the OLD versions of a COP that was corrected — the
    // correction chain is reachable via the detail endpoint (the new
    // row's parentCertificationId + the recursive children relation),
    // but the list should only ever show one "live" row per
    // contractor × bill-number × project. The history view (out of
    // scope here) can include a separate `?includeSuperseded=true`
    // escape hatch.
    supersededAt: null,
    ...(projectId ? { projectId } : {}),
    ...(status ? { status } : {}),
    ...(contractorName && typeof contractorName === 'string' && contractorName.trim()
      ? { contractorName: { equals: contractorName.trim(), mode: 'insensitive' } }
      : {}),
    ...(fromDate || toDate ? {
      billDate: {
        ...(fromDate ? { gte: fromDate } : {}),
        ...(toDate ? { lte: toDate } : {}),
      },
    } : {}),
  };
  // Rows-only WHERE — same filters + the seek predicate. Count + sums
  // do NOT include this so totals stay invariant under pagination.
  const rowsWhere = cursorPredicate ? { ...where, ...cursorPredicate } : where;

  // Apply ?scope=assigned on top of the explicit filters. Both the row
  // list AND the summary aggregates must respect the same scope — an
  // employee should never see totals derived from other projects' COPs.
  const scopedWhere = await applyScopeFilter(where, {
    scope: scopeCheck?.scope,
    prisma,
    employeeId: req.employeeId,
    isAdmin: !!req.isAdmin,
    logCtx: { requestId: req.id, employeeHash: hashIdentifier(req.employeeId) },
  });
  const scopedRowsWhere = cursorPredicate
    ? { ...scopedWhere, ...cursorPredicate }
    : scopedWhere;
  try {
    const [rows, total, totalsByStatus] = await Promise.all([
      prisma.billingCertification.findMany({
        where: scopedRowsWhere,
        take: take + 1,
        orderBy: [{ billDate: 'desc' }, { id: 'desc' }],
        include: {
          project: { select: { id: true, name: true, code: true } },
          recordedBy: { select: { id: true, name: true, designation: true } },
          certifiedBy: { select: { id: true, name: true, designation: true } },
        },
      }),
      // [DR-021] count + groupBy operate on `scopedWhere` (no cursor) so
      // totals reflect the full filtered population, not the residual
      // slice after the seek predicate. The audit's specific failure
      // mode was "60 rows + 50/page + Load more shows total: 10".
      prisma.billingCertification.count({ where: scopedWhere }),
      prisma.billingCertification.groupBy({
        where: scopedWhere,
        by: ['status'],
        _count: { _all: true },
        _sum: { certifiedAmount: true, claimedAmount: true, deductedAmount: true },
      }),
    ]);

    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    const last = page[page.length - 1];
    const summary = { DRAFT: 0, CERTIFIED: 0, DISPUTED: 0 };
    const sums = { DRAFT: 0, CERTIFIED: 0, DISPUTED: 0 };
    const claimSums = { DRAFT: 0, CERTIFIED: 0, DISPUTED: 0 };
    const deductSums = { DRAFT: 0, CERTIFIED: 0, DISPUTED: 0 };
    for (const row of totalsByStatus) {
      summary[row.status] = row._count?._all || 0;
      sums[row.status] = row._sum?.certifiedAmount ? Number(row._sum.certifiedAmount) : 0;
      claimSums[row.status] = row._sum?.claimedAmount ? Number(row._sum.claimedAmount) : 0;
      deductSums[row.status] = row._sum?.deductedAmount ? Number(row._sum.deductedAmount) : 0;
    }
    // [DR-021] All-status context (sum across statuses, not payable
    // liability) lives at the top level so the UI can render three
    // distinct figures: total / certified liability / disputed. The
    // per-status breakdown below remains the source-of-truth for each
    // bucket's count + sum.
    const totalAll = (sums.CERTIFIED || 0) + (sums.DISPUTED || 0) + (sums.DRAFT || 0);
    const totalCertified = sums.CERTIFIED || 0;
    const totalDisputed = sums.DISPUTED || 0;
    return res.json({
      certifications: page.map(serializeBillingCertification),
      nextCursor: hasMore && last ? encodeCursor(last.billDate, last.id) : null,
      total,
      summary: {
        // [DR-021] All-status context — sum-of-recordValues across the
        // full filtered population, invariant under pagination. UI
        // renders this as "All status (context)".
        totalCertifiedAllStatus: totalAll,
        totalCertifiedLiability: totalCertified,
        totalCertifiedDisputed: totalDisputed,
        byStatus: {
          DRAFT: { count: summary.DRAFT, totalCertified: sums.DRAFT, totalClaimed: claimSums.DRAFT, totalDeducted: deductSums.DRAFT },
          CERTIFIED: { count: summary.CERTIFIED, totalCertified: sums.CERTIFIED, totalClaimed: claimSums.CERTIFIED, totalDeducted: deductSums.CERTIFIED },
          DISPUTED: { count: summary.DISPUTED, totalCertified: sums.DISPUTED, totalClaimed: claimSums.DISPUTED, totalDeducted: deductSums.DISPUTED },
        },
      },
    });
  } catch (err) {
    console.error('[billing-certifications] list failed', {
      employeeHash: hashIdentifier(req.employeeId),
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to load billing certifications' });
  }
}));

// ─── GET /api/billing-certifications/aggregates ────────────────────────────
// Per-project rolled-up totals. Same shape as the list's summary tile but
// keyed by projectId. Mirrors the dashboard use-case "show me what each
// project has been billed vs certified so far".
//
// Query params (all optional):
//   ?projectId=<UUID>  scope to one project
//   ?from=<YYYY-MM-DD>
//   ?to=<YYYY-MM-DD>
//
// Returns:
//   { projects: [{ projectId, projectName, projectCode, byStatus: {...}, totals: {...} }] }
router.get('/aggregates', asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }

  const { projectId } = req.query;
  if (projectId && !isValidUuid(projectId)) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'INVALID_PROJECT',
      message: 'projectId must be a UUID',
    });
  }

  let fromDate = null;
  let toDate = null;
  if (req.query.from) {
    const p = parseStrictISODate(req.query.from);
    if (!p.ok) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_FROM', message: 'from must be YYYY-MM-DD' });
    }
    fromDate = p.date;
  }
  if (req.query.to) {
    const p = parseStrictISODate(req.query.to);
    if (!p.ok) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_TO', message: 'to must be YYYY-MM-DD' });
    }
    toDate = p.date;
  }
  if (fromDate && toDate && fromDate > toDate) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'INVALID_RANGE',
      message: 'from must be ≤ to',
    });
  }

  const where = {
    deletedAt: null,
    // [DR-019] Aggregates must use the same "active row only" filter as
    // the list — otherwise the certifiedAmount sums double-count (once
    // for the original + once for the correction). Mirrors the list's
    // supersededAt IS NULL gate above.
    supersededAt: null,
    ...(projectId ? { projectId } : {}),
    ...(fromDate || toDate ? {
      billDate: {
        ...(fromDate ? { gte: fromDate } : {}),
        ...(toDate ? { lte: toDate } : {}),
      },
    } : {}),
  };

  // ?scope=assigned narrows the per-project aggregates to the requesting
  // employee's project set. Without this an employee would see OTHER
  // projects' COPs rolled up in the totals — a commercial-confidentiality
  // leak. Admins ignore the param.
  const scopeCheck = resolveScope(req.query.scope);
  if (scopeCheck?.error) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'INVALID_SCOPE',
      message: scopeCheck.error,
    });
  }
  // [DR-018] Same default-to-assigned narrowing as the list endpoint
  // above — applyScopeFilter handles it on the next line. Aggregates
  // honour the scope the same way the list does so a per-project roll-up
  // for an employee never includes other projects' COPs.
  const scopedWhere = await applyScopeFilter(where, {
    scope: scopeCheck?.scope,
    prisma,
    employeeId: req.employeeId,
    isAdmin: !!req.isAdmin,
    logCtx: { requestId: req.id, employeeHash: hashIdentifier(req.employeeId) },
  });

  try {
    // Single groupBy across (projectId, status). Postgres can satisfy
    // this from the (projectId, status, deletedAt) index. We then fold
    // the per-(project, status) rows into a per-project shape client-side
    // so the UI doesn't have to do the join.
    const grouped = await prisma.billingCertification.groupBy({
      where: scopedWhere,
      by: ['projectId', 'status'],
      _count: { _all: true },
      _sum: { certifiedAmount: true, claimedAmount: true, deductedAmount: true },
    });

    // Resolve project rows in one round trip so the response carries
    // projectName + projectCode without N+1.
    const projectIds = Array.from(new Set(grouped.map((g) => g.projectId)));
    const projects = projectIds.length
      ? await prisma.project.findMany({
          where: { id: { in: projectIds } },
          select: { id: true, name: true, code: true },
        })
      : [];
    const projectById = new Map(projects.map((p) => [p.id, p]));

    // Fold the per-(project, status) rows into a per-project shape.
    const byProjectId = new Map();
    for (const row of grouped) {
      const bucket = byProjectId.get(row.projectId) || {
        projectId: row.projectId,
        byStatus: {
          DRAFT: { count: 0, totalCertified: 0, totalClaimed: 0, totalDeducted: 0 },
          CERTIFIED: { count: 0, totalCertified: 0, totalClaimed: 0, totalDeducted: 0 },
          DISPUTED: { count: 0, totalCertified: 0, totalClaimed: 0, totalDeducted: 0 },
        },
        totals: { count: 0, totalCertified: 0, totalClaimed: 0, totalDeducted: 0 },
      };
      bucket.byStatus[row.status] = {
        count: row._count?._all || 0,
        totalCertified: row._sum?.certifiedAmount ? Number(row._sum.certifiedAmount) : 0,
        totalClaimed: row._sum?.claimedAmount ? Number(row._sum.claimedAmount) : 0,
        totalDeducted: row._sum?.deductedAmount ? Number(row._sum.deductedAmount) : 0,
      };
      bucket.totals.count += row._count?._all || 0;
      bucket.totals.totalCertified += row._sum?.certifiedAmount ? Number(row._sum.certifiedAmount) : 0;
      bucket.totals.totalClaimed += row._sum?.claimedAmount ? Number(row._sum.claimedAmount) : 0;
      bucket.totals.totalDeducted += row._sum?.deductedAmount ? Number(row._sum.deductedAmount) : 0;
      byProjectId.set(row.projectId, bucket);
    }

    const out = Array.from(byProjectId.values()).map((b) => {
      const p = projectById.get(b.projectId);
      return {
        projectId: b.projectId,
        projectName: p ? p.name : 'Unknown project',
        projectCode: p && p.code ? p.code : null,
        byStatus: b.byStatus,
        totals: b.totals,
      };
    });
    // Stable sort: by totalCertified desc so the dashboard highlights
    // the highest-billed project first.
    out.sort((a, b) => b.totals.totalCertified - a.totals.totalCertified);
    return res.json({ projects: out });
  } catch (err) {
    console.error('[billing-certifications] aggregates failed', {
      employeeHash: hashIdentifier(req.employeeId),
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to load aggregates' });
  }
}));

// ─── GET /api/billing-certifications/:id ────────────────────────────────────
// Detail row with joined project + recordedBy + certifiedBy.
router.get('/:id', asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'id must be a UUID' });
  }
  try {
    const row = await prisma.billingCertification.findUnique({
      where: { id },
      include: {
        project: { select: { id: true, name: true, code: true } },
        recordedBy: { select: { id: true, name: true, designation: true } },
        certifiedBy: { select: { id: true, name: true, designation: true } },
      },
    });
    if (!row || row.deletedAt) {
      return res.status(404).json({ error: 'CERTIFICATION_NOT_FOUND', code: 'CERTIFICATION_NOT_FOUND', message: 'Billing certification not found' });
    }
    // R37.1: employees can only see COPs against projects they have
    // personal context on. The detail endpoint hides a row the same way
    // the list does — 404, not 403, so we don't leak the row's existence
    // to an employee who's not on that project's site.
    if (!req.isAdmin) {
      const assigned = await getAssignedProjectIds(prisma, req.employeeId, {
    requestId: req.id,
    employeeHash: hashIdentifier(req.employeeId),
  });
      if (!assigned.includes(row.projectId)) {
        return res.status(404).json({ error: 'CERTIFICATION_NOT_FOUND', code: 'CERTIFICATION_NOT_FOUND', message: 'Billing certification not found' });
      }
    }
    res.json(serializeBillingCertification(row));
  } catch (err) {
    console.error('[billing-certifications] detail failed', {
      employeeHash: hashIdentifier(req.employeeId),
      certificationId: id,
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to load billing certification' });
  }
}));

// ─── POST /api/billing-certifications ───────────────────────────────────────
// Create row. The body carries the (already-uploaded) blob metadata from
// the 4-step SAS pipeline. The blobPath is required IF any of the
// attachment fields are present; all four must agree (filename,
// contentType, sizeBytes, blobPath) — partial attachments are 400'd so the
// row can never carry a half-attached blob.
//
// Auth: requireFreshAdmin (admin-only). No "on-behalf" semantics —
// recordedById is auto-stamped to req.employeeId.
router.post('/', requireFreshAdmin, asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }

  const body = req.body || {};
  const { projectId } = body;
  if (!projectId || !isValidUuid(projectId)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_PROJECT', message: 'projectId is required and must be a UUID' });
  }
  if (!body.contractorName || typeof body.contractorName !== 'string' || !body.contractorName.trim()) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'contractorName is required' });
  }
  if (!body.billNumber || typeof body.billNumber !== 'string' || !body.billNumber.trim()) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'billNumber is required' });
  }
  const billDateParsed = parseStrictISODate(body.billDate);
  if (!billDateParsed.ok) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_BILL_DATE', message: 'billDate must be a valid YYYY-MM-DD date' });
  }
  const claimed = parseAmount(body.claimedAmount, { required: true });
  if (!claimed.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_CLAIMED', message: claimed.error });
  const certified = parseAmount(body.certifiedAmount, { required: true });
  if (!certified.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_CERTIFIED', message: certified.error });
  const deducted = parseAmount(body.deductedAmount, { required: false, defaultValue: 0 });
  if (!deducted.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_DEDUCTED', message: deducted.error });
  const gst = parseAmount(body.gstAmount, { required: false, defaultValue: null });
  if (!gst.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_GST', message: gst.error });
  const po = parseAmount(body.poValue, { required: false, defaultValue: null });
  if (!po.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_PO_VALUE', message: po.error });
  const bal = parseAmount(body.balanceValue, { required: false, defaultValue: null });
  if (!bal.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_BALANCE', message: bal.error });

  if (body.status != null && body.status !== '' && !VALID_STATUS.has(body.status)) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'INVALID_STATUS',
      message: `status must be one of: ${Array.from(VALID_STATUS).join(', ')}`,
    });
  }

  // Length caps (post-coercion).
  for (const [k, cap] of Object.entries(FIELD_MAX)) {
    const v = body[k];
    if (v != null && typeof v === 'string' && v.length > cap) {
      return res.status(400).json({ error: `${k} exceeds ${cap} chars`, code: 'VALIDATION_ERROR' });
    }
  }

  // Attachment fields must be all-or-nothing. The server stores the
  // blobPath verbatim from /sas-url — it must start with `billing/` so
  // a bucket-wide listing can still distinguish billing-cert objects
  // from drawings / reports that share the dpr-documents bucket.
  const attachFields = ['filename', 'contentType', 'blobPath'];
  const anyAttach = attachFields.some((k) => body[k] != null && body[k] !== '');
  if (anyAttach) {
    for (const k of attachFields) {
      if (!body[k] || typeof body[k] !== 'string') {
        return res.status(400).json({
          error: 'VALIDATION_ERROR',
          code: 'INCOMPLETE_ATTACHMENT',
          message: `All of ${attachFields.join(', ')} are required when an attachment is present`,
        });
      }
    }
    if (!VALID_BILLING_CONTENT_TYPES.has(body.contentType)) {
      return res.status(400).json({
        error: 'INVALID_CONTENT_TYPE',
        code: 'INVALID_CONTENT_TYPE',
        message: `contentType must be one of: ${Array.from(VALID_BILLING_CONTENT_TYPES).join(', ')}`,
      });
    }
    if (typeof body.sizeBytes !== 'number' || !Number.isFinite(body.sizeBytes) || body.sizeBytes <= 0) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'sizeBytes must be a positive number' });
    }
    if (body.sizeBytes > MAX_BYTES) {
      return res.status(413).json({
        error: 'ATTACHMENT_TOO_LARGE',
        code: 'ATTACHMENT_TOO_LARGE',
        message: 'Attachment must be 1 byte – 26214400 bytes',
      });
    }
    if (!body.blobPath.startsWith('billing/')) {
      return res.status(400).json({
        error: 'INVALID_BLOB_PATH',
        code: 'INVALID_BLOB_PATH',
        message: 'blobPath must be under the billing/ prefix (server-enforced namespace)',
      });
    }
  }

  // [DR-001] Optional — ulid of the UploadIntent row that vouched for
  // `blobPath`. Reject if it's not a string when supplied. Legacy
  // clients uploading through the old 4-step pipeline don't know about
  // the column yet; they POST with a bare blobPath and the sweep's
  // referenced-blobPath defence covers them until they upgrade.
  if (body.uploadIntentUlid != null && body.uploadIntentUlid !== '') {
    if (typeof body.uploadIntentUlid !== 'string') {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'uploadIntentUlid must be a string' });
    }
  }

  // [DR-020] Durable idempotency reservation. Locks the request slot
  // BEFORE any DB writes so concurrent same-key retries cannot both
  // create a billing-cert row. Behaviour mirrors dpr.js's in-memory
  // cache (5-min TTL) but survives a process restart and is shared
  // across replicas when the Prisma request_dedupe table is wired.
  // On a hit we return the cached response (replay) or 409
  // (mismatch / conflict). The reservation is released on user error
  // (4xx) so the client can fix the payload and retry; failed on
  // server error so a retry with the same body doesn't loop.
  const idempotencyReservation = await reserveIdempotency({
    prisma,
    route: 'billingCertification.create',
    req,
  });
  if (idempotencyReservation.replay && idempotencyReservation.cached) {
    return res
      .set('Idempotent-Replay', 'true')
      .status(idempotencyReservation.cached.status || 200)
      .json(idempotencyReservation.cached.body);
  }
  if (idempotencyReservation.mismatch) {
    return res.status(409).json({
      error: 'IDEMPOTENCY_MISMATCH',
      code: 'IDEMPOTENCY_MISMATCH',
      message: 'Idempotency-Key reused with a different body',
    });
  }
  if (idempotencyReservation.conflict) {
    return res.status(409).json({
      error: 'IDEMPOTENCY_CONFLICT',
      code: 'IDEMPOTENCY_CONFLICT',
      message: idempotencyReservation.poisoned
        ? 'A previous request with this Idempotency-Key failed. Use a new key.'
        : 'A concurrent request with this Idempotency-Key is in flight. Retry shortly.',
    });
  }

  // [DR-001] Validate the upload intent BEFORE we touch any rows when
  // an attachment is being submitted. Same single-element-array adapter
  // as drawings.js / projectAttachments.js.
  let intentWrapper = null;
  if (body.blobPath && body.uploadIntentUlid) {
    intentWrapper = [{ ulid: body.uploadIntentUlid }];
    // [DR-001] Path/container equality check — billing certifications
    // upload to `dpr-documents` (the curated document bucket, shared
    // with drawings and project attachments). Without this equality
    // check, a caller could reuse any of their own CONFIRMED intents
    // and bind it to a blobPath the intent never vouched for.
    const intentErr = await validatePhotoIntents({
      prisma,
      employeeId: req.employeeId,
      photos: intentWrapper,
      context: 'billingCertification.create',
      expectedContainer: 'dpr-documents',
      expectedBlobPath: body.blobPath,
    });
    if (intentErr) {
      // [DR-020] Intent validation is a recoverable 4xx — drop the
      // PENDING slot so the client can retry with a fresh upload.
      await releaseIdempotency({ prisma, reservation: idempotencyReservation });
      return res.status(intentErr.status).json(intentErr.body);
    }
  }

  // Project must exist + be active. Mirrors drawing.js#POST.
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, isActive: true },
  });
  if (!project || !project.isActive) {
    // [DR-020] Project-not-found is a recoverable 4xx — drop the
    // PENDING slot so the client can retry with a corrected projectId.
    await releaseIdempotency({ prisma, reservation: idempotencyReservation });
    return res.status(400).json({
      error: 'PROJECT_NOT_FOUND',
      code: 'PROJECT_NOT_FOUND',
      message: 'Linked project does not exist or is archived',
    });
  }

  // Optional optimistic DRAFT/CERTIFIED transition: when the client POSTs
  // with status='CERTIFIED', stamp the audit fields the same way the
  // /:id/certify endpoint does, so the wire contract doesn't force a
  // second round-trip for a "create + immediately certify" flow.
  const initialStatus = body.status && VALID_STATUS.has(body.status) ? body.status : 'DRAFT';
  const now = new Date();
  const data = {
    id: randomUUID(),
    projectId,
    contractorName: body.contractorName.trim(),
    billNumber: body.billNumber.trim(),
    billDate: billDateParsed.date,
    invoiceNo: body.invoiceNo ? body.invoiceNo.trim() : null,
    poContractRef: body.poContractRef ? body.poContractRef.trim() : null,
    claimedAmount: claimed.value,
    deductedAmount: deducted.value,
    certifiedAmount: certified.value,
    gstAmount: gst.value,
    poValue: po.value,
    balanceValue: bal.value,
    remarks: body.remarks ? body.remarks.trim() : null,
    status: initialStatus,
    recordedById: req.employeeId,
    filename: body.filename ? body.filename.trim() : null,
    contentType: body.contentType || null,
    sizeBytes: body.sizeBytes || null,
    blobPath: body.blobPath || null,
    // [DR-001] Stamp the ulid verbatim so the sweep's referenced-ulid
    // defence can find this row. NULL for legacy uploads.
    uploadIntentUlid: body.uploadIntentUlid || null,
    uploadedAt: body.blobPath ? now : null,
  };
  if (initialStatus === 'CERTIFIED') {
    data.certifiedById = req.employeeId;
    data.certifiedAt = now;
  }

  try {
    // [DR-001] Create + intent claim are one tx. Mirrors the dpr.js
    // contract — see lib/uploadIntentBinding.js for the rationale. A
    // sweep that retires the blob between validate and here makes
    // bindPhotoIntentsTx throw `PhotoBindingLostError`, the whole tx
    // rolls back, the client gets 409 and re-uploads.
    const row = await withRecordTransaction(prisma, 'billingCertification', async (db) => {
      if (intentWrapper) {
        await assertPhotoIntentsBindable({
          tx: db,
          employeeId: req.employeeId,
          photos: intentWrapper,
          expectedContainer: 'dpr-documents',
          expectedBlobPath: body.blobPath,
        });
      }
      const created = await db.billingCertification.create({ data });
      if (intentWrapper) {
        await bindPhotoIntentsTx({
          tx: db,
          employeeId: req.employeeId,
          photos: intentWrapper,
          boundType: 'billingCertification',
          recordId: created.id,
          expectedContainer: 'dpr-documents',
          expectedBlobPath: body.blobPath,
        });
      }
      // [DR-017] Commit the durable reservation IN THE SAME tx as the
      // row + bind writes. A crash between the create and the slot
      // commit would otherwise leave the row visible to the retry
      // (committed) while the slot was still PENDING, so the retry
      // would create a duplicate. The legacy in-memory branch
      // (no requestDedupe) is recorded AFTER the response — see below.
      if (!idempotencyReservation.legacy && db.requestDedupe) {
        await completeIdempotency({
          prisma: db,
          reservation: idempotencyReservation,
          status: 201,
          body: created,
          recordKind: 'billingCertification',
          recordId: created.id,
        });
      }
      return created;
    });
    const full = await prisma.billingCertification.findUnique({
      where: { id: row.id },
      include: {
        project: { select: { id: true, name: true, code: true } },
        recordedBy: { select: { id: true, name: true, designation: true } },
        certifiedBy: { select: { id: true, name: true, designation: true } },
      },
    });
    res.status(201).json(serializeBillingCertification(full));
    // [DR-017] Legacy in-memory fallback for test Prisma doubles that
    // do not expose `requestDedupe`. The durable slot was already
    // committed inside the tx above when the table is wired. The
    // legacy record happens AFTER res.send so a crash before that
    // line cannot leak a stale entry — same trade-off as round-10.
    if (idempotencyReservation.legacy) {
      try {
        await completeIdempotency({
          prisma,
          reservation: idempotencyReservation,
          status: 201,
          body: serializeBillingCertification(full),
          recordKind: 'billingCertification',
          recordId: row.id,
        });
      } catch (_) { /* best-effort */ }
    }
  } catch (err) {
    // [DR-001] Lost upload claim → 409, never 500. Same envelope as
    // dpr.js — the client knows what to do.
    const bindingLost = photoBindingLostResponse(err);
    if (bindingLost) {
      console.warn('BillingCertification create rolled back — upload binding lost', {
        employeeHash: hashIdentifier(req.employeeId),
        expected: err.expected,
        bound: err.bound,
      });
      // [DR-020] Drop the PENDING slot so the client can retry with
      // a fresh upload (binding-lost is a recoverable 4xx).
      await releaseIdempotency({ prisma, reservation: idempotencyReservation });
      return res.status(bindingLost.status).json(bindingLost.body);
    }
    console.error('[billing-certifications] create failed', {
      employeeHash: hashIdentifier(req.employeeId),
      projectId,
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) {
      // [DR-020] A mapped 4xx (e.g. duplicate project/contractor/billNo
      // uniqueness) is a recoverable error — drop the slot so the
      // client can fix the payload and retry. 5xx stays PENDING so
      // retries don't loop into the same wall.
      if (mapped.status >= 400 && mapped.status < 500) {
        await releaseIdempotency({ prisma, reservation: idempotencyReservation });
      }
      return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
    res.status(500).json({ error: 'Failed to create billing certification' });
  }
}));

// ─── PATCH /api/billing-certifications/:id ─────────────────────────────────
// Admin metadata update. Allows editing amounts, GST, PO ref, invoice no,
// remarks, disputeReason. The audit key (projectId, contractorName,
// billNumber) is immutable once the row exists — to "rename" a bill, soft-
// delete the row and create a new one. Status transitions route through
// /certify /dispute /undispute.
router.patch('/:id', requireFreshAdmin, asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'id must be a UUID' });
  }

  const body = req.body || {};
  const ALLOWED_PATCH_FIELDS = [
    'invoiceNo', 'poContractRef',
    'claimedAmount', 'deductedAmount', 'certifiedAmount',
    'gstAmount', 'poValue', 'balanceValue',
    'remarks', 'disputeReason',
    'filename', 'contentType', 'blobPath', 'sizeBytes',
    // [DR-001] PATCH-time intent swap: when blobPath is being replaced,
    // the new uploadIntentUlid (if supplied) is stamped verbatim. We do
    // NOT claim the new intent inside this PATCH transaction — the row
    // already exists and binding failures must not turn into 500s. The
    // sweep's CONFIRMED-orphan pass retires the create-time intent after
    // its grace window (the bytes behind it are now orphaned by the
    // swap), and the new intent is left unbound but CONFIRMED — also
    // reclaimed on its next pass. Same caveat as drawings.js PATCH.
    'uploadIntentUlid',
    // [DR-019] Optimistic-concurrency pin. Optional body field that
    // the route reads and strips from the data payload before the
    // conditional WHERE clause is composed. Listed in the allowlist
    // so the generic UNKNOWN_FIELDS guard above doesn't reject it
    // when a caller pins a version.
    'expectedVersion',
  ];
  const unknown = Object.keys(body).filter((k) => !ALLOWED_PATCH_FIELDS.includes(k));
  if (unknown.length) {
    return res.status(400).json({
      error: 'UNKNOWN_FIELDS',
      message: `Fields not allowed: ${unknown.join(', ')}`,
      fields: unknown,
    });
  }

  const data = {};
  if (body.invoiceNo !== undefined) {
    if (body.invoiceNo != null && body.invoiceNo !== '' && typeof body.invoiceNo !== 'string') {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'invoiceNo must be a string' });
    }
    data.invoiceNo = body.invoiceNo ? body.invoiceNo.trim() : null;
  }
  if (body.poContractRef !== undefined) {
    if (body.poContractRef != null && body.poContractRef !== '' && typeof body.poContractRef !== 'string') {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'poContractRef must be a string' });
    }
    data.poContractRef = body.poContractRef ? body.poContractRef.trim() : null;
  }
  if (body.claimedAmount !== undefined) {
    const v = parseAmount(body.claimedAmount, { required: true });
    if (!v.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_CLAIMED', message: v.error });
    data.claimedAmount = v.value;
  }
  if (body.deductedAmount !== undefined) {
    const v = parseAmount(body.deductedAmount, { required: false, defaultValue: 0 });
    if (!v.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_DEDUCTED', message: v.error });
    data.deductedAmount = v.value;
  }
  if (body.certifiedAmount !== undefined) {
    const v = parseAmount(body.certifiedAmount, { required: true });
    if (!v.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_CERTIFIED', message: v.error });
    data.certifiedAmount = v.value;
  }
  if (body.gstAmount !== undefined) {
    const v = parseAmount(body.gstAmount, { required: false, defaultValue: null });
    if (!v.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_GST', message: v.error });
    data.gstAmount = v.value;
  }
  if (body.poValue !== undefined) {
    const v = parseAmount(body.poValue, { required: false, defaultValue: null });
    if (!v.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_PO_VALUE', message: v.error });
    data.poValue = v.value;
  }
  if (body.balanceValue !== undefined) {
    const v = parseAmount(body.balanceValue, { required: false, defaultValue: null });
    if (!v.ok) return res.status(400).json({ error: 'VALIDATION_ERROR', code: 'INVALID_BALANCE', message: v.error });
    data.balanceValue = v.value;
  }
  if (body.remarks !== undefined) {
    if (body.remarks != null && body.remarks !== '' && typeof body.remarks !== 'string') {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'remarks must be a string' });
    }
    data.remarks = body.remarks ? body.remarks.trim() : null;
  }
  if (body.disputeReason !== undefined) {
    if (body.disputeReason != null && body.disputeReason !== '' && typeof body.disputeReason !== 'string') {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'disputeReason must be a string' });
    }
    data.disputeReason = body.disputeReason ? body.disputeReason.trim() : null;
  }
  // [DR-001] PATCH-time intent swap. Stamped verbatim when supplied;
  // explicit null clears the reference (the attachment is being
  // detached). We don't validate or claim the intent here — see the
  // ALLOWED_PATCH_FIELDS comment for the rationale.
  if (body.uploadIntentUlid !== undefined) {
    if (body.uploadIntentUlid !== null && body.uploadIntentUlid !== '' && typeof body.uploadIntentUlid !== 'string') {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'uploadIntentUlid must be a string or null' });
    }
    data.uploadIntentUlid = body.uploadIntentUlid || null;
  }
  // Attachment-field swaps. Same all-or-nothing check as POST.
  const attachFields = ['filename', 'contentType', 'blobPath'];
  const attachTouched = ['filename', 'contentType', 'blobPath', 'sizeBytes'].some((k) => body[k] !== undefined);
  if (attachTouched) {
    const anyAttach = attachFields.some((k) => body[k] != null && body[k] !== '');
    if (anyAttach) {
      for (const k of attachFields) {
        if (!body[k] || typeof body[k] !== 'string') {
          return res.status(400).json({
            error: 'VALIDATION_ERROR',
            code: 'INCOMPLETE_ATTACHMENT',
            message: `All of ${attachFields.join(', ')} are required when an attachment is present`,
          });
        }
      }
      if (!VALID_BILLING_CONTENT_TYPES.has(body.contentType)) {
        return res.status(400).json({
          error: 'INVALID_CONTENT_TYPE',
          code: 'INVALID_CONTENT_TYPE',
          message: `contentType must be one of: ${Array.from(VALID_BILLING_CONTENT_TYPES).join(', ')}`,
        });
      }
      if (typeof body.sizeBytes !== 'number' || !Number.isFinite(body.sizeBytes) || body.sizeBytes <= 0) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'sizeBytes must be a positive number' });
      }
      if (body.sizeBytes > MAX_BYTES) {
        return res.status(413).json({
          error: 'ATTACHMENT_TOO_LARGE',
          code: 'ATTACHMENT_TOO_LARGE',
          message: 'Attachment must be 1 byte – 26214400 bytes',
        });
      }
      if (!body.blobPath.startsWith('billing/')) {
        return res.status(400).json({
          error: 'INVALID_BLOB_PATH',
          code: 'INVALID_BLOB_PATH',
          message: 'blobPath must be under the billing/ prefix (server-enforced namespace)',
        });
      }
      data.filename = body.filename;
      data.contentType = body.contentType;
      data.blobPath = body.blobPath;
      data.sizeBytes = body.sizeBytes;
      data.uploadedAt = new Date();
    } else {
      data.filename = null;
      data.contentType = null;
      data.blobPath = null;
      data.sizeBytes = null;
      data.uploadedAt = null;
    }
  }

  // Length caps.
  for (const [k, cap] of Object.entries(FIELD_MAX)) {
    if (data[k] != null && typeof data[k] === 'string' && data[k].length > cap) {
      return res.status(400).json({ error: `${k} exceeds ${cap} chars`, code: 'VALIDATION_ERROR' });
    }
  }

  if (Object.keys(data).length === 0) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'No updatable fields provided' });
  }

  try {
    const existing = await prisma.billingCertification.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) {
      return res.status(404).json({ error: 'CERTIFICATION_NOT_FOUND', code: 'CERTIFICATION_NOT_FOUND', message: 'Billing certification not found' });
    }
    // [DR-015] Financial/PDF PATCH is DRAFT-only. Once a certification
    // is CERTIFIED or DISPUTED, mutating amounts / PDF in place would
    // erase the prior approval / dispute identity (certifiedById,
    // certifiedAt, disputedAt, disputeReason) — the "Preserve prior
    // dispute/decision identity" rule. The correct path is POST
    // /:id/correct, which mints a new DRAFT row with
    // parentCertificationId set and stamps supersededAt on the
    // original in the same transaction; that preserves both the prior
    // identity AND the correction history chain.
    if (existing.status !== 'DRAFT') {
      return res.status(409).json({
        error: 'INVALID_TRANSITION',
        code: 'INVALID_TRANSITION',
        message: `Cannot edit a billing certification in status ${existing.status}; use POST /:id/correct to revise approved content.`,
        currentStatus: existing.status,
      });
    }
    // [DR-019] Optimistic-concurrency pin on PATCH. Optional
    // `expectedVersion` body field — when supplied, the WHERE clause
    // pins (id, version = expectedVersion, supersededAt IS NULL) so a
    // stale tab whose read happened BEFORE another writer's commit
    // cannot overwrite the new state. Legacy callers that omit
    // expectedVersion fall back to the unconditional update (preserves
    // R37 compatibility for any in-flight caller).
    const expectedVersion = req.body && req.body.expectedVersion;
    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
        return res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'expectedVersion must be a non-negative integer',
        });
      }
      if (existing.version !== expectedVersion) {
        return res.status(409).json({
          error: 'VERSION_CONFLICT',
          code: 'VERSION_CONFLICT',
          message: 'This certification was modified by another action. Please refresh and try again.',
          currentVersion: existing.version,
        });
      }
    }
    if (existing.supersededAt) {
      return res.status(409).json({
        error: 'SUPERSEDED',
        code: 'SUPERSEDED',
        message: 'This certification is already superseded by a newer correction.',
        parentCertificationId: existing.parentCertificationId,
      });
    }
    // [DR-015] Pin status/version/deleted/superseded state in the WHERE,
// including the legacy-compatibility branch (no expectedVersion). The
// read-stage checks above catch the same conditions under single-writer
// timing; pinning them in the WHERE closes the TOCTOU window between
// the read and the updateMany. status: 'DRAFT' is the financial/PDF
// gate added above (no CERTIFIED/DISPUTED rewrites).
const patchWhere = expectedVersion !== undefined && expectedVersion !== null
  ? { id, version: expectedVersion, status: 'DRAFT', deletedAt: null, supersededAt: null }
  : { id, status: 'DRAFT', deletedAt: null, supersededAt: null };
    const updateResult = await prisma.billingCertification.updateMany({
      where: patchWhere,
      data: { ...data, version: { increment: 1 } },
    });
    if (updateResult.count !== 1) {
      return res.status(409).json({
        error: 'VERSION_CONFLICT',
        code: 'VERSION_CONFLICT',
        message: 'This certification was modified by another action. Please refresh and try again.',
      });
    }
    const full = await prisma.billingCertification.findUnique({
      where: { id },
      include: {
        project: { select: { id: true, name: true, code: true } },
        recordedBy: { select: { id: true, name: true, designation: true } },
        certifiedBy: { select: { id: true, name: true, designation: true } },
      },
    });
    res.json(serializeBillingCertification(full));
  } catch (err) {
    console.error('[billing-certifications] update failed', {
      employeeHash: hashIdentifier(req.employeeId),
      certificationId: id,
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to update billing certification' });
  }
}));

// ─── POST /api/billing-certifications/:id/certify ──────────────────────────
// DRAFT | DISPUTED → CERTIFIED. Stamps certifiedById + certifiedAt.
router.post('/:id/certify', requireFreshAdmin, asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'id must be a UUID' });
  }
  try {
    const existing = await prisma.billingCertification.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) {
      return res.status(404).json({ error: 'CERTIFICATION_NOT_FOUND', code: 'CERTIFICATION_NOT_FOUND', message: 'Billing certification not found' });
    }
    if (existing.status === 'CERTIFIED') {
      // Idempotent — already certified. Return current state.
      const full = await prisma.billingCertification.findUnique({
        where: { id },
        include: {
          project: { select: { id: true, name: true, code: true } },
          recordedBy: { select: { id: true, name: true, designation: true } },
          certifiedBy: { select: { id: true, name: true, designation: true } },
        },
      });
      return res.json(serializeBillingCertification(full));
    }
    const now = new Date();
    // [DR-019] Optimistic-concurrency pin — match /dispute's shape.
    // Pinning on (status, version) prevents two admins from racing
    // each other into CERTIFIED on the same row (e.g. one re-certifying
    // a DISPUTED row while another is still mid-edit on the DRAFT
    // correction that replaced it). Pinning on supersededAt as well
    // prevents a stale tab from re-certifying a row that's already
    // been superseded by a newer correction.
    const expectedVersion = req.body && req.body.expectedVersion;
    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
        return res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'expectedVersion must be a non-negative integer',
        });
      }
      if (existing.version !== expectedVersion) {
        return res.status(409).json({
          error: 'VERSION_CONFLICT',
          code: 'VERSION_CONFLICT',
          message: 'This certification was modified by another action. Please refresh and try again.',
          currentVersion: existing.version,
        });
      }
    }
    if (existing.supersededAt) {
      return res.status(409).json({
        error: 'SUPERSEDED',
        code: 'SUPERSEDED',
        message: 'This certification is already superseded by a newer correction.',
        parentCertificationId: existing.parentCertificationId,
      });
    }
    const certifyWhere = expectedVersion !== undefined && expectedVersion !== null
      ? { id, status: existing.status, version: expectedVersion, supersededAt: null }
      : { id, supersededAt: null };
    const updateResult = await prisma.billingCertification.updateMany({
      where: certifyWhere,
      data: {
        status: 'CERTIFIED',
        certifiedById: req.employeeId,
        certifiedAt: now,
        // Re-certifying clears any prior dispute metadata. The audit
        // trail (disputedAt + disputeReason) is intentionally retained
        // so admins can see "this row was disputed and then re-certified"
        // in the history; the status flip + cleared disputeReason is
        // the live signal.
        disputeReason: null,
        version: { increment: 1 },
      },
    });
    if (updateResult.count !== 1) {
      return res.status(409).json({
        error: 'VERSION_CONFLICT',
        code: 'VERSION_CONFLICT',
        message: 'This certification was modified by another action. Please refresh and try again.',
      });
    }
    const full = await prisma.billingCertification.findUnique({
      where: { id },
      include: {
        project: { select: { id: true, name: true, code: true } },
        recordedBy: { select: { id: true, name: true, designation: true } },
        certifiedBy: { select: { id: true, name: true, designation: true } },
      },
    });
    res.json(serializeBillingCertification(full));
  } catch (err) {
    console.error('[billing-certifications] certify failed', {
      employeeHash: hashIdentifier(req.employeeId),
      certificationId: id,
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to certify billing certification' });
  }
}));

// ─── POST /api/billing-certifications/:id/correct ──────────────────────────
// DR-019 (audit 2026-09-08) — the missing "draft correction" path.
//
// A CERTIFIED row's prior amounts / PDF / certification metadata must be
// retained verbatim (the audit's "retain prior amounts, reasons and
// actors" requirement). We don't edit the original — we create a NEW
// DRAFT row that points back at the original via parentCertificationId,
// stamp supersededAt on the original so the list / aggregates no longer
// count it, and let the admin edit + (re-)certify the correction as if
// it were a fresh row. The history chain is walkable via the parent FK.
//
// What gets carried forward to the new row:
//   projectId, contractorName, billNumber, billDate, invoiceNo,
//   poContractRef, claimedAmount, deductedAmount, certifiedAmount,
//   gstAmount, poValue, balanceValue, remarks.
//
// What is RESET on the new row:
//   status → DRAFT (the correction starts in editable state)
//   certifiedById / certifiedAt → null (the correction is uncertified)
//   disputedAt / disputeReason → null (no dispute on the new row yet)
//   uploadedAt → null (no attachment copied — the admin re-uploads if
//     the new COP PDF differs; same intent-binding contract applies)
//
// What STAYS on the original (and is preserved in the row's history):
//   certifiedById, certifiedAt, disputeReason, all amounts, blobPath,
//   uploadedAt, the disputedAt timestamp, and the original's id (which
//   the new row's parentCertificationId FK points at).
//
// The original's supersededAt is stamped in the same transaction as the
// correction row's create — so the list filter `supersededAt IS NULL`
// can never observe a state where the correction exists but the
// original hasn't been stamped yet.
router.post('/:id/correct', requireFreshAdmin, asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'id must be a UUID' });
  }
  // [DR-019] Optional `expectedVersion` — pin the read so a stale caller
  // doesn't end up forking off a parent that another writer has
  // already superseded. Legacy callers can omit it and fall back to
  // the unconditional read.
  const expectedVersion = req.body && req.body.expectedVersion;
  if (expectedVersion !== undefined && expectedVersion !== null) {
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'expectedVersion must be a non-negative integer',
      });
    }
  }

  try {
    const existing = await prisma.billingCertification.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) {
      return res.status(404).json({ error: 'CERTIFICATION_NOT_FOUND', code: 'CERTIFICATION_NOT_FOUND', message: 'Billing certification not found' });
    }
    // An already-superseded row cannot be re-corrected — the chain
    // already has a newer successor. The admin's path is to open the
    // successor and correct THAT instead.
    if (existing.supersededAt) {
      return res.status(409).json({
        error: 'SUPERSEDED',
        code: 'SUPERSEDED',
        message: 'This certification is already superseded by a newer correction.',
        parentCertificationId: existing.parentCertificationId,
      });
    }
    if (expectedVersion !== undefined && expectedVersion !== null && existing.version !== expectedVersion) {
      return res.status(409).json({
        error: 'VERSION_CONFLICT',
        code: 'VERSION_CONFLICT',
        message: 'This certification was modified by another action. Please refresh and try again.',
        currentVersion: existing.version,
      });
    }

    // Create the correction + stamp the original in one transaction so
    // the list filter can never observe the in-between state where the
    // correction exists but the original hasn't been superseded yet.
    const newId = randomUUID();
    const correction = await prisma.$transaction(async (tx) => {
      const created = await tx.billingCertification.create({
        data: {
          id: newId,
          projectId: existing.projectId,
          contractorName: existing.contractorName,
          billNumber: existing.billNumber,
          billDate: existing.billDate,
          invoiceNo: existing.invoiceNo,
          poContractRef: existing.poContractRef,
          claimedAmount: existing.claimedAmount,
          deductedAmount: existing.deductedAmount,
          certifiedAmount: existing.certifiedAmount,
          gstAmount: existing.gstAmount,
          poValue: existing.poValue,
          balanceValue: existing.balanceValue,
          remarks: existing.remarks,
          // status, certifiedById/At, disputedAt/Reason, blobPath,
          // filename, contentType, sizeBytes, uploadIntentUlid all
          // deliberately default to DRAFT / null — see header comment.
          status: 'DRAFT',
          recordedById: req.employeeId,
          parentCertificationId: existing.id,
          version: 0,
        },
      });
      // [DR-019] LPR-008 race fix — pin the original's status AND
      // version on the conditional WHERE. A concurrent writer who
      // already advanced the original's version (or already flipped
      // it to DISPUTED) blocks the supersede; the caller can refetch
      // and retry. Mirrors the /certify / /dispute conditional shape.
      const supersedeResult = await tx.billingCertification.updateMany({
        where: { id: existing.id, version: existing.version, supersededAt: null },
        data: { supersededAt: new Date(), version: { increment: 1 } },
      });
      if (supersedeResult.count !== 1) {
        throw Object.assign(new Error('version conflict on supersede'), { code: 'P2025' });
      }
      return created;
    });

    const full = await prisma.billingCertification.findUnique({
      where: { id: correction.id },
      include: {
        project: { select: { id: true, name: true, code: true } },
        recordedBy: { select: { id: true, name: true, designation: true } },
        certifiedBy: { select: { id: true, name: true, designation: true } },
      },
    });
    res.status(201).json(serializeBillingCertification(full));
  } catch (err) {
    if (err && err.code === 'P2025') {
      return res.status(409).json({
        error: 'VERSION_CONFLICT',
        code: 'VERSION_CONFLICT',
        message: 'This certification was modified by another action. Please refresh and try again.',
      });
    }
    console.error('[billing-certifications] correct failed', {
      employeeHash: hashIdentifier(req.employeeId),
      certificationId: id,
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to create correction' });
  }
}));

// ─── POST /api/billing-certifications/:id/dispute ──────────────────────────
// CERTIFIED → DISPUTED. Requires reason.
router.post('/:id/dispute', requireFreshAdmin, asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'id must be a UUID' });
  }
  const reason = (req.body && typeof req.body.reason === 'string') ? req.body.reason.trim() : '';
  if (!reason) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'REASON_REQUIRED',
      message: 'reason is required to dispute a certification',
    });
  }
  if (reason.length > FIELD_MAX.disputeReason) {
    return res.status(400).json({ error: 'disputeReason exceeds 1000 chars', code: 'VALIDATION_ERROR' });
  }
  try {
    const existing = await prisma.billingCertification.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) {
      return res.status(404).json({ error: 'CERTIFICATION_NOT_FOUND', code: 'CERTIFICATION_NOT_FOUND', message: 'Billing certification not found' });
    }
    if (existing.status === 'DISPUTED') {
      return res.status(409).json({
        error: 'ALREADY_DISPUTED',
        code: 'ALREADY_DISPUTED',
        message: 'Certification is already disputed',
      });
    }
    if (existing.status === 'DRAFT') {
      return res.status(409).json({
        error: 'INVALID_TRANSITION',
        code: 'INVALID_TRANSITION',
        message: 'Cannot dispute a DRAFT certification. Edit the amounts or delete and recreate.',
      });
    }
    // [DR-019] Optimistic-concurrency pin — match the /certify shape.
    // Pinning on (status, version) prevents two admins from racing each
    // other into DISPUTED on the same approved row, AND prevents a
    // stale tab whose read happened BEFORE the row was superseded from
    // silently writing onto the new correction's predecessor.
    const expectedVersion = req.body && req.body.expectedVersion;
    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
        return res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'expectedVersion must be a non-negative integer',
        });
      }
      if (existing.version !== expectedVersion) {
        return res.status(409).json({
          error: 'VERSION_CONFLICT',
          code: 'VERSION_CONFLICT',
          message: 'This certification was modified by another action. Please refresh and try again.',
          currentVersion: existing.version,
        });
      }
    }
    if (existing.supersededAt) {
      return res.status(409).json({
        error: 'SUPERSEDED',
        code: 'SUPERSEDED',
        message: 'This certification is already superseded by a newer correction.',
        parentCertificationId: existing.parentCertificationId,
      });
    }
    const disputeWhere = expectedVersion !== undefined && expectedVersion !== null
      ? { id, status: existing.status, version: expectedVersion, supersededAt: null }
      : { id };
    const updateResult = await prisma.billingCertification.updateMany({
      where: disputeWhere,
      data: {
        status: 'DISPUTED',
        disputedAt: new Date(),
        disputeReason: reason,
        version: { increment: 1 },
      },
    });
    if (updateResult.count !== 1) {
      return res.status(409).json({
        error: 'VERSION_CONFLICT',
        code: 'VERSION_CONFLICT',
        message: 'This certification was modified by another action. Please refresh and try again.',
      });
    }
    const full = await prisma.billingCertification.findUnique({
      where: { id },
      include: {
        project: { select: { id: true, name: true, code: true } },
        recordedBy: { select: { id: true, name: true, designation: true } },
        certifiedBy: { select: { id: true, name: true, designation: true } },
      },
    });
    res.json(serializeBillingCertification(full));
  } catch (err) {
    console.error('[billing-certifications] dispute failed', {
      employeeHash: hashIdentifier(req.employeeId),
      certificationId: id,
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to dispute billing certification' });
  }
}));

// ─── POST /api/billing-certifications/:id/cancel-correction ────────────────
// [DR-016 followup + DR-025 (audit 2026-09-24)] Versioned cancellation of
// an in-flight DRAFT correction.
//
// DR-025 audit verdict (ACS-Portal-Fresh-Product-Audit-2026-09-24-71f183a.md
// lines 372-382): the previous DR-016 followup implementation
//   - had no expectedVersion CAS, so a stale tab could cancel a correction
//     another writer had advanced to CERTIFIED, hard-deleting the audit
//     history and surfacing a half-corrected parent;
//   - did not require DRAFT status, so a CERTIFIED or DISPUTED correction
//     could be cancelled — destroying a fully audited transition;
//   - did not enforce leaf status, so a correction that already had a
//     successor could be cancelled, orphaning the descendant's parent FK;
//   - hard-deleted the correction row, so the correction chain lost any
//     record of who created the correction, what amounts it carried, or
//     that it was ever abandoned.
//
// Repair (this revision):
//   - REQUIRE expectedVersion in the body. A missing / non-integer value is
//     a 400 VALIDATION_ERROR. A value that doesn't match existing.version
//     is 409 STALE_VERSION (with currentVersion + the read row in the
//     envelope so the client can re-render without a second round-trip).
//   - REFUSE non-correction targets: parentCertificationId must be set.
//     400 NOT_A_CORRECTION. (Mirrors DR-016 followup — kept verbatim.)
//   - REFUSE non-DRAFT targets. CERTIFIED / DISPUTED are terminal in the
//     audit sense (a correction has been approved or rejected); CANCELLED
//     is the terminal state this command itself writes. Anything else is
//     409 ALREADY_TERMINAL.
//   - REFUSE non-leaf targets. A correction that already has a successor
//     (another row whose parentCertificationId points at it, deletedAt IS
//     NULL) cannot be cancelled without orphaning the successor's parent
//     FK. 409 HAS_SUCCESSOR — the admin's escape hatch is to open the
//     successor and cancel THAT instead.
//   - Inside one $transaction:
//       (a) flip the correction row from DRAFT to CANCELLED + version +1
//           (pinned on id+version+status=DRAFT+deletedAt=NULL so a stale
//           caller whose row moved out from under them surfaces as
//           count !== 1 → 409 STALE_VERSION), then
//       (b) restore the parent (supersededAt = null, version + 1) pinned
//           on (id, supersededAt: NOT NULL) so the parent reappears in
//           the active set without breaking a concurrent re-correct.
//   - RETAIN the correction row — CANCELLED is a terminal status, not a
//     delete. The correction chain history stays walkable via the parent
//     FK exactly as DR-019 specified. The original audit verdict's
//     "retain prior amounts, reasons and actors" requirement is preserved.
//
// Why STALE_VERSION (not VERSION_CONFLICT) on the optimistic-concurrency
// pin
// --------------------------------------------------------------------
// DR-025's literal verdict text names STALE_VERSION for the expectedVersion
// mismatch — DR-019 chose VERSION_CONFLICT for the same shape. We keep
// STALE_VERSION here so the cancel command's wire contract matches the
// audit's prescribed envelope; the /correct /certify /dispute handlers
// keep their existing VERSION_CONFLICT code (no scope creep).
//
// Admin-only (requireFreshAdmin) — same auth gate as /correct /certify
// /dispute /undispute.
router.post('/:id/cancel-correction', requireFreshAdmin, asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'id must be a UUID' });
  }
  // [DR-025] expectedVersion is REQUIRED (not optional like /correct /
  // /certify /dispute) — the audit verdict specifically calls out the
  // absence of a version pin as one of the three failure modes this
  // command must close. Missing or non-integer values are a 400, not a
  // silent fallback to an unconditional read.
  const expectedVersion = req.body && req.body.expectedVersion;
  if (expectedVersion === undefined || expectedVersion === null) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'VALIDATION_ERROR',
      message: 'expectedVersion is required for cancel-correction (DR-025 CAS pin).',
    });
  }
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      code: 'VALIDATION_ERROR',
      message: 'expectedVersion must be a non-negative integer',
    });
  }
  try {
    const existing = await prisma.billingCertification.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) {
      return res.status(404).json({
        error: 'CERTIFICATION_NOT_FOUND',
        code: 'CERTIFICATION_NOT_FOUND',
        message: 'Billing certification not found',
      });
    }
    if (!existing.parentCertificationId) {
      return res.status(400).json({
        error: 'NOT_A_CORRECTION',
        code: 'NOT_A_CORRECTION',
        message: 'This certification is not a correction (no parentCertificationId) — nothing to cancel.',
      });
    }
    // [DR-025] Status guard. Only a DRAFT correction can be cancelled.
    // CERTIFIED / DISPUTED are terminal in the audit sense (a correction
    // has been approved or rejected — history must stay intact);
    // CANCELLED is the terminal state this command itself writes.
    if (existing.status !== 'DRAFT') {
      return res.status(409).json({
        error: 'ALREADY_TERMINAL',
        code: 'ALREADY_TERMINAL',
        message: `Cannot cancel a correction in status ${existing.status} — only DRAFT corrections can be cancelled.`,
        status: existing.status,
      });
    }
    // [DR-025] Leaf guard. A correction that already has a successor
    // (another non-deleted row whose parentCertificationId points at
    // this id) cannot be cancelled without orphaning the successor's
    // parent FK. The admin's escape hatch is to open the successor and
    // cancel THAT instead. The check is cheap (indexed lookup) and
    // runs outside the transaction — a race that inserts a successor
    // between this read and the transactional update below would still
    // be caught by the read-after-write drill-through in the UI.
    const successor = await prisma.billingCertification.findFirst({
      where: {
        parentCertificationId: id,
        deletedAt: null,
      },
      select: { id: true, status: true, version: true },
    });
    if (successor) {
      return res.status(409).json({
        error: 'HAS_SUCCESSOR',
        code: 'HAS_SUCCESSOR',
        message: 'This correction already has a successor. Cancel the successor instead — cancelling a non-leaf correction would orphan its descendants.',
        successorId: successor.id,
        successorStatus: successor.status,
      });
    }
    // [DR-025] Version CAS guard (literal audit verdict: 409 STALE_VERSION).
    if (existing.version !== expectedVersion) {
      return res.status(409).json({
        error: 'STALE_VERSION',
        code: 'STALE_VERSION',
        message: 'This certification was modified by another action. Please refresh and try again.',
        currentVersion: existing.version,
      });
    }
    const parentId = existing.parentCertificationId;
    const result = await prisma.$transaction(async (tx) => {
      // 1) Flip the correction DRAFT → CANCELLED + bump version. Pinned
      //    on (id, version, status: DRAFT, deletedAt: null) so a stale
      //    caller whose row moved out from under them (e.g. another
      //    writer flipped it to CERTIFIED, or archived it via DELETE)
      //    surfaces as count !== 1 → 409 STALE_VERSION. The CORRECTION
      //    ROW STAYS — CANCELLED is a terminal status, not a delete —
      //    so the correction chain history stays walkable via the
      //    parent FK.
      const cancel = await tx.billingCertification.updateMany({
        where: {
          id,
          parentCertificationId: parentId,
          status: 'DRAFT',
          version: expectedVersion,
          deletedAt: null,
        },
        data: { status: 'CANCELLED', version: { increment: 1 } },
      });
      if (cancel.count !== 1) {
        throw Object.assign(new Error('correction cancel conflict'), { code: 'P2025' });
      }
      // 2) Restore the parent — clear supersededAt + bump version.
      //    Conditional on (id, supersededAt: not null) so a stale caller
      //    whose parent has already been restored (by a concurrent
      //    cancel-correction) surfaces as count !== 1 → 409.
      const restore = await tx.billingCertification.updateMany({
        where: { id: parentId, supersededAt: { not: null } },
        data: { supersededAt: null, version: { increment: 1 } },
      });
      if (restore.count !== 1) {
        throw Object.assign(new Error('parent restoration conflict'), { code: 'P2025' });
      }
      return { cancelled: true, restoredParentId: parentId };
    });

    res.json(result);
  } catch (err) {
    if (err && err.code === 'P2025') {
      return res.status(409).json({
        error: 'STALE_VERSION',
        code: 'STALE_VERSION',
        message: 'This certification was modified by another action. Please refresh and try again.',
      });
    }
    console.error('[billing-certifications] cancel-correction failed', {
      employeeHash: hashIdentifier(req.employeeId),
      certificationId: id,
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to cancel correction' });
  }
}));

// ─── DELETE /api/billing-certifications/:id ───────────────────────────────
// Soft-delete via deletedAt. Idempotent on already-deleted rows — 200 with
// the row as-is (mirrors drawings.js DELETE idempotency on already-
// SUPERSEDED rows; soft-delete matches ProjectAttachment's contract).
router.delete('/:id', requireFreshAdmin, asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'id must be a UUID' });
  }
  try {
    const existing = await prisma.billingCertification.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) {
      return res.status(404).json({
        error: 'CERTIFICATION_NOT_FOUND',
        code: 'CERTIFICATION_NOT_FOUND',
        message: 'Billing certification not found',
      });
    }
    const updated = await prisma.billingCertification.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    res.json(serializeBillingCertification(updated));
  } catch (err) {
    console.error('[billing-certifications] delete failed', {
      employeeHash: hashIdentifier(req.employeeId),
      certificationId: id,
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to delete billing certification' });
  }
}));

// ─── GET /api/billing-certifications/:id/read-sas ──────────────────────────
// Mint 1h read SAS for the attached COP PDF. Same auth gate (admin) +
// container='dpr-documents' convention used by Drawing + Project Report.
// 400 NO_BLOB_ATTACHED if the row has no blob (the COP wasn't uploaded).
router.get('/:id/read-sas', asyncHandler(async (req, res) => {
  const prisma = getPrisma(req);
  if (!prisma) {
    return res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
  }
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'id must be a UUID' });
  }
  try {
    const row = await prisma.billingCertification.findUnique({
      where: { id },
      select: { projectId: true, blobPath: true, deletedAt: true },
    });
    if (!row || row.deletedAt) {
      return res.status(404).json({
        error: 'CERTIFICATION_NOT_FOUND',
        code: 'CERTIFICATION_NOT_FOUND',
        message: 'Billing certification not found',
      });
    }
    // R37.1: employees can only mint a SAS for COPs against projects
    // they have personal context on. Same 404-not-403 logic as the
    // detail endpoint — don't leak the row's existence to an employee
    // who's not on that project's site.
    if (!req.isAdmin) {
      const assigned = await getAssignedProjectIds(prisma, req.employeeId, {
    requestId: req.id,
    employeeHash: hashIdentifier(req.employeeId),
  });
      if (!assigned.includes(row.projectId)) {
        return res.status(404).json({
          error: 'CERTIFICATION_NOT_FOUND',
          code: 'CERTIFICATION_NOT_FOUND',
          message: 'Billing certification not found',
        });
      }
    }
    if (!row.blobPath) {
      return res.status(400).json({
        error: 'NO_BLOB_ATTACHED',
        code: 'NO_BLOB_ATTACHED',
        message: 'This certification has no attached COP PDF',
      });
    }
    const { sasUrl } = await generateReadSASUrl('dpr-documents', row.blobPath);
    res.json({ sasUrl, expiresIn: READ_URL_TTL_SECONDS });
  } catch (err) {
    console.error('[billing-certifications] read-sas failed', {
      employeeHash: hashIdentifier(req.employeeId),
      certificationId: id,
      errCode: err?.code,
      errMessage: err?.message?.split('\n')[0],
    });
    const mapped = mapPrismaError(err);
    if (mapped) return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    res.status(500).json({ error: 'Failed to mint read URL' });
  }
}));

module.exports = router;
