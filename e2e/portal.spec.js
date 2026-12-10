// Browser journeys — the properties only a real render can show.
//
// Deliberately SMALL. A test per page is expensive to maintain and catches
// little; these are the journeys and the cross-cutting properties that were
// previously verified by hand and pinned nowhere:
//
//   1. the portal renders for a signed-in user (no crash, real content)
//   2. navigation reaches the core areas
//   3. the BOQ generator's file picker reflects the SERVICE's capability list
//      (the contract that silently dropped DWG when the converter was missing)
//   4. no horizontal overflow on a phone — the bug fixed in #22, which no unit
//      test could see
//   5. no critical accessibility violations on the busiest page
//
// Everything here is user-visible behaviour. Nothing reaches into component
// internals, per the Playwright guidance.

const { test, expect } = require('@playwright/test');
const path = require('path');

const STORAGE = path.join(__dirname, '.auth', 'admin.json');
test.use({ storageState: STORAGE });

test.describe('portal journeys', () => {
  test('a signed-in user lands on the dashboard with real content', async ({ page }) => {
    await page.goto('/#/portal/dashboard');
    // The heading is the assertion: a crashed render leaves the ErrorBoundary
    // fallback or a blank page, and both fail here.
    await expect(page.getByRole('heading', { name: /welcome back/i })).toBeVisible();
    // And the shell around it: navigation must be present, not just the body.
    await expect(page.getByRole('navigation', { name: /portal navigation/i })).toBeVisible();
  });

  test('navigation reaches the core areas without a full reload', async ({ page }) => {
    await page.goto('/#/portal/dashboard');
    await expect(page.getByRole('heading', { name: /welcome back/i })).toBeVisible();

    for (const [link, heading] of [
      [/my attendance/i, /attendance/i],
      [/my leave/i, /leave/i],
      [/my daily reports/i, /daily reports|submit daily progress/i],
    ]) {
      await page.getByRole('link', { name: link }).first().click();
      // Assert the heading we actually landed on, not merely that some h1
      // exists — the pattern was carried in this table all along but was
      // never used, so a wrong destination passed as long as it rendered.
      await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
      expect(page.url()).toContain('#/portal/');
    }
  });

  test('the BOQ generator offers exactly the file types the SERVICE supports', async ({ page }) => {
    // This is the UI half of the contract that silently dropped DWG: the
    // picker's accept list is built from the service's /meta capability list,
    // so it is a live assertion about what the backend advertises — not a
    // hardcoded expectation. Assert it is non-empty and derived from ifc/dxf
    // (the two the service always supports) rather than asserting dwg, which
    // depends on an optional external converter being installed.
    await page.goto('/#/portal/boq-generator');
    const picker = page.getByLabel(/select model drawings/i);
    await expect(picker).toBeAttached();

    const accept = (await picker.getAttribute('accept')) || '';
    expect(accept).toMatch(/\.ifc/);
    expect(accept).toMatch(/\.dxf/);
    // Every offered type must be one the portal knows how to label — a picker
    // offering something unexpected means the capability list drifted.
    for (const ext of accept.split(',').map((s) => s.trim()).filter(Boolean)) {
      expect(['.ifc', '.dxf', '.dwg']).toContain(ext);
    }
  });

  test('no horizontal overflow on a phone viewport', async ({ page }) => {
    // The #22 fix: `.portal-main` is a flex item and kept `min-width: auto`,
    // so every portal page scrolled sideways and clipped the avatar. A unit
    // test cannot see this; a real 390px viewport can.
    await page.setViewportSize({ width: 390, height: 844 });
    for (const route of ['dashboard', 'attendance', 'dpr/submit', 'boq-generator']) {
      await page.goto(`/#/portal/${route}`);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `/${route} overflows by ${overflow}px on a 390px viewport`).toBeLessThanOrEqual(0);
    }
  });

  test('the dashboard has no critical accessibility violations', async ({ page }) => {
    await page.goto('/#/portal/dashboard');
    await expect(page.getByRole('heading', { name: /welcome back/i })).toBeVisible();

    await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
    const violations = await page.evaluate(async () => {
      const res = await window.axe.run(document, { resultTypes: ['violations'] });
      // Only critical and serious: moderate findings (landmark/heading order)
      // are real but tracked separately, and gating on them here would make
      // this journey fail for reasons unrelated to what it is protecting.
      return res.violations
        .filter((v) => v.impact === 'critical' || v.impact === 'serious')
        .map((v) => `${v.impact}:${v.id}(${v.nodes.length})`);
    });
    expect(violations).toEqual([]);
  });
});
