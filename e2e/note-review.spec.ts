import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'lakeside2026';

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByRole('textbox', { name: 'Email' }).fill(email);
  await page.getByRole('textbox', { name: 'Password' }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/sessions/);
}

test.describe('clinician on a phone between sessions', () => {
  test('signs in, edits a note, files it, and cannot edit it afterwards', async ({ page }, info) => {
    // Mobile only. This is the journey the brief calls out, and it is the one
    // test that mutates note status — running it in both projects would leave
    // the second to trip over the first's finalized note, since globalSetup
    // seeds once per run rather than once per project.
    test.skip(info.project.name !== 'mobile', 'mutating journey runs at phone width only');

    await signIn(page, 'r.okafor@lakesidebh.example');

    // The default view is what the clinician still owes.
    await expect(page.getByRole('tab', { name: /Needs attention/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    await page.getByRole('link', { name: /J\.D\./ }).first().click();
    await expect(page.getByRole('heading', { name: 'J.D.' })).toBeVisible();

    const editor = page.getByRole('textbox', { name: 'Progress note' });
    await editor.click();
    await editor.press('End');
    await editor.pressSequentially('\n\nA: Stable. Continue current plan.');

    // Autosave lands without pressing anything.
    await expect(page.getByRole('status').first()).toContainText(/Saved/, { timeout: 10_000 });

    // The workflow control is reachable without scrolling on a phone: it lives
    // in the fixed bottom bar.
    await page.getByRole('button', { name: 'Mark ready for review' }).first().click();
    await expect(page.getByText('Ready for review').first()).toBeVisible();

    await page.getByRole('button', { name: 'Finalize' }).first().click();
    await expect(page.getByText('Finalized').first()).toBeVisible();

    // A finalized note is no longer an editable field at all.
    await expect(page.getByRole('textbox', { name: 'Progress note' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add an addendum' })).toBeVisible();
  });

  test('records an addendum against the finalized record', async ({ page }) => {
    await signIn(page, 'r.okafor@lakesidebh.example');
    await page.getByRole('tab', { name: 'Finalized' }).click();
    await page.getByRole('link').filter({ hasText: 'J.D.' }).first().click();

    await page.getByRole('button', { name: 'Add an addendum' }).click();
    await page.getByRole('textbox').last().fill('Correction: session ran 60 minutes, not 50.');
    await page.getByRole('button', { name: 'Append to record' }).click();

    await expect(page.getByText('Correction: session ran 60 minutes')).toBeVisible({
      timeout: 10_000,
    });
  });
});

test.describe('access', () => {
  test("a clinician cannot reach another clinician's note", async ({ page }) => {
    await signIn(page, 'r.okafor@lakesidebh.example');
    // A Whitfield session — indistinguishable from a session that does not exist.
    const response = await page.goto('/sessions/22222222-0000-4000-8000-000000000019');
    expect(response?.status()).toBe(404);
  });

  test('an admin sees the practice but gets no clinical controls', async ({ page }) => {
    await signIn(page, 'g.amadi@lakesidebh.example');
    await page.getByRole('link', { name: 'Appointments' }).click();
    await expect(page.getByRole('heading', { name: 'Appointment inbox' })).toBeVisible();

    await page.goto('/sessions/22222222-0000-4000-8000-000000000017');
    await expect(page.getByRole('button', { name: 'Mark ready for review' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0);
  });

  test('a supervisor can resolve an unassigned session from the board', async ({ page }, info) => {
    // Mutates, so mobile only — see the note on the journey test above.
    test.skip(info.project.name !== 'mobile', 'mutating test runs at phone width only');

    await signIn(page, 'h.vasquez@lakesidebh.example');
    await page.getByRole('tab', { name: 'Unassigned' }).click();

    // Finding the problem is not enough: it has to be fixable where it is found.
    const select = page.locator('select[id^="assign-"]').first();
    await expect(select).toBeVisible();
    await select.selectOption('p.raman@lakesidebh.example');
    await page.getByRole('button', { name: 'Assign' }).first().click();

    // Once assigned it is no longer unassigned, so it leaves this filter.
    await expect(page.locator('select[id^="assign-"]')).toHaveCount(1, { timeout: 10_000 });
  });

  test('a clinician never sees the assign control', async ({ page }) => {
    await signIn(page, 'r.okafor@lakesidebh.example');
    await expect(page.getByRole('tab', { name: 'Unassigned' })).toHaveCount(0);
    await expect(page.locator('select[id^="assign-"]')).toHaveCount(0);
  });

  test('a clinician has no audit log link', async ({ page }) => {
    await signIn(page, 'r.okafor@lakesidebh.example');
    await expect(page.getByRole('link', { name: 'Audit log' })).toHaveCount(0);

    await signIn(page, 'h.vasquez@lakesidebh.example');
    await expect(page.getByRole('link', { name: 'Audit log' })).toBeVisible();
  });
});

/**
 * Every page, rendered, asserted to return 200 and show its heading.
 *
 * This exists because `next build` compiles a Server Component that calls a
 * client-only function perfectly happily, and it only explodes when someone
 * actually loads the page. A green build is not evidence a route works.
 */
test.describe('every route renders', () => {
  const ROUTES = [
    { path: '/sessions', heading: /sessions/i, as: 'r.okafor@lakesidebh.example' },
    { path: '/audit', heading: 'Audit log', as: 'h.vasquez@lakesidebh.example' },
    { path: '/admin/appointments', heading: 'Appointment inbox', as: 'g.amadi@lakesidebh.example' },
  ];

  for (const route of ROUTES) {
    test(`${route.path} renders for its role`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));

      await signIn(page, route.as);
      const response = await page.goto(route.path);

      expect(response?.status(), `${route.path} should return 200`).toBe(200);
      await expect(page.getByRole('heading', { name: route.heading })).toBeVisible();
      expect(errors, `${route.path} threw in the browser`).toEqual([]);
    });
  }
});
