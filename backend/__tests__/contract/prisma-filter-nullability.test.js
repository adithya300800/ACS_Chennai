/**
 * Prisma filter nullability — the mocked-Prisma blind spot, closed statically.
 *
 * WHY THIS EXISTS
 * Every backend unit test runs against a MOCKED Prisma. A mock accepts any
 * query, so a filter the real client rejects passes every test and fails at
 * runtime. That is not hypothetical — it is the bug that fired 406 times:
 *
 *     prisma.drawing.findMany({ where: { projectId: { not: null } } })
 *
 * `Drawing.projectId` is NOT nullable, so Prisma throws
 * "Argument `not` must not be null" on EVERY call. safeAsync swallowed it into
 * a [] fallback, so drawings were silently dropped. The same filter was live in
 * a second file, where it gated a 404 on a certification the employee owned.
 *
 * WHAT IT ASSERTS
 * For every `{ not: null }` filter in src/, the field it filters must be
 * NULLABLE on that model in prisma/schema.prisma.
 *
 * WHY STATIC RATHER THAN A REAL DATABASE
 * The schema is the source of truth for nullability, and it is available
 * without a database — so this runs in the fast unit tier on every PR, not only
 * where a Postgres is configured. A DB-backed suite would also catch it, but it
 * would be skipped on exactly the machines where a contributor is most likely
 * to introduce it.
 *
 * The lesson generalises: any filter whose validity depends on the SCHEMA
 * cannot be verified by a mock. This is the one instance that has actually
 * bitten, so it is the one pinned.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..', '..');
const SCHEMA = path.join(REPO, 'backend', 'prisma', 'schema.prisma');
const SRC = path.join(REPO, 'backend', 'src');

// ── Parse the schema: model -> { field: isNullable } ──────────────────────
function parseSchema(src) {
  const models = {};
  const modelRe = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
  for (const m of src.matchAll(modelRe)) {
    const [, name, body] = m;
    const fields = {};
    for (const line of body.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('//') || t.startsWith('@@') || t.startsWith('@')) continue;
      const parts = t.split(/\s+/);
      if (parts.length < 2) continue;
      const [field, type] = parts;
      if (!/^[A-Za-z_]\w*$/.test(field)) continue;
      // `String?` is nullable; `String` is not. `String[]` is a list.
      fields[field] = type.endsWith('?');
    }
    models[name] = fields;
  }
  return models;
}

// Comments must be removed before scanning. Without this the guard reads the
// PROSE in a comment that explains the bug — `projectId: { not: null }` appears
// verbatim in the comment above the fix in projects.js — and reports the fix as
// the defect. A static analyzer that reads comments is worse than useless.
// Only whole comment lines are dropped; a trailing `//` is left alone so a
// string containing `https://` is never truncated.
function stripCommentLines(src) {
  return src
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .join('\n');
}

// ── Walk src/ for Prisma queries ──────────────────────────────────────────
function jsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...jsFiles(p));
    } else if (entry.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// prisma.dPR -> DPR, prisma.boqItem -> BoqItem, prisma.inspectionRecord -> ...
function resolveModel(prismaProp, models) {
  const lower = prismaProp.toLowerCase();
  return Object.keys(models).find((m) => m.toLowerCase() === lower) || null;
}

describe('Prisma filters agree with the schema', () => {
  const schemaSrc = fs.readFileSync(SCHEMA, 'utf8');
  const models = parseSchema(schemaSrc);

  it('parsed the schema', () => {
    // A guard against comparing nothing: if the parser breaks, this fails
    // rather than silently reporting "no problems found".
    expect(Object.keys(models).length).toBeGreaterThan(30);
    expect(models.Drawing).toBeDefined();
    expect(models.Drawing.projectId).toBe(false); // NOT nullable — the bug
    expect(models.BoqItem.projectId).toBe(true); // nullable — correct as-is
  });

  it('every `{ not: null }` filter targets a NULLABLE field', () => {
    const violations = [];
    let checked = 0;

    for (const file of jsFiles(SRC)) {
      const src = stripCommentLines(fs.readFileSync(file, 'utf8'));
      const rel = path.relative(REPO, file);

      // Find each prisma.<model>.<op>( ... and inspect the argument window.
      const queryRe = /prisma\.(\w+)\.(findMany|findFirst|findUnique|count|updateMany|deleteMany|aggregate|groupBy)\s*\(/g;
      for (const q of src.matchAll(queryRe)) {
        const model = resolveModel(q[1], models);
        if (!model) continue;
        const window = src.slice(q.index, q.index + 600);
        for (const f of window.matchAll(/(\w+)\s*:\s*\{\s*not\s*:\s*null\s*\}/g)) {
          const field = f[1];
          checked += 1;
          if (!(field in models[model])) continue; // not a scalar column (relation filter)
          if (models[model][field] === false) {
            violations.push(
              `${rel}: prisma.${q[1]} filters ${model}.${field} with { not: null }, `
              + `but ${model}.${field} is NOT nullable — Prisma throws "Argument \`not\` must not be null" at runtime`,
            );
          }
        }
      }
    }

    // Sanity: the scan must actually be seeing filters, or it proves nothing.
    expect(checked).toBeGreaterThan(5);
    expect(violations).toEqual([]);
  });
});
