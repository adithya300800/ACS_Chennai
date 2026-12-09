// Regression pin: the admin DPR review form must not carry state between records.
//
// The bug: `adminNotes` and `rejectReason` are single, shared pieces of state.
// Opening Review on a second report left the first report's text in the box, so
// a reason typed while reviewing report A was still there — and got submitted —
// when the admin opened report B. The fix routes every entry point through
// `openReview()`, which clears the notes when the record actually changes and
// keeps them when the same record is re-opened.
//
// Why source-text instead of a mount: same reasoning as DprDashboard.dr021 —
// the component pulls in AuthContext + ToastContext + api.js (with its global
// fetch wrapper) + react-router, so a mount would need all of them mocked, and
// the regression here is structural anyway (which setter the button calls).
// Pinning it as source text matches the DR-NNN convention already used for
// this class of bug in this repo.

import { readFileSync } from 'fs';
import { resolve as resolvePath } from 'path';

const source = readFileSync(
  resolvePath(__dirname, '../pages/admin/DprDashboard.jsx'),
  'utf8',
);

describe('DprDashboard — review state does not leak between records', () => {
  test('the Review button opens the panel through openReview()', () => {
    // Anchor on the button's click handler rather than the bare string, so
    // this fails if the call is removed or swapped back.
    const match = source.match(/onClick=\{\(e\)\s*=>\s*\{[^}]*openReview\(dpr\.id\)/);
    expect(match).not.toBeNull();
  });

  test('no inline setReviewing(dpr.id) remains — openReview is the only entry point', () => {
    // The original defect was exactly this call: it set the record without
    // clearing the notes. openReview is the only thing allowed to open the
    // panel now.
    expect(source).not.toMatch(/setReviewing\(dpr\.id\)/);
  });

  test('openReview clears the notes only when the record changes', () => {
    const match = source.match(/const openReview = \(dprId\) => \{([\s\S]{0,400}?)\n  \};/);
    expect(match).not.toBeNull();
    const body = match[1];
    // Guarded on a record change, so re-opening the same record keeps what
    // the admin typed.
    expect(body).toMatch(/dprId !== reviewing/);
    expect(body).toMatch(/setAdminNotes\(''\)/);
    expect(body).toMatch(/setRejectReason\(''\)/);
    expect(body).toMatch(/setReviewing\(dprId\)/);
  });
});
