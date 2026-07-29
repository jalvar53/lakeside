import { createHmac } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

/**
 * Generates the screenshots the brief asks for: session board and note view, at
 * desktop and mobile widths. Run with `npm run screenshots`.
 *
 * Kept as a test rather than a bespoke script so the captures cannot drift away
 * from a working application — if the flow breaks, this fails.
 */

const SHOTS = 'screenshots';

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByRole('textbox', { name: 'Email' }).fill(email);
  await page.getByRole('textbox', { name: 'Password' }).fill('lakeside2026');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/sessions/);
}

/**
 * Next's dev-tools button floats over the bottom-left of every page and lands
 * squarely on the mobile action bar. Hidden by selector rather than by config
 * so this survives Next changing the flag's name.
 */
async function prepare(page: Page) {
  await page.addStyleTag({
    content: 'nextjs-portal,[data-nextjs-dev-tools-button],#__next-build-watcher{display:none!important}',
  });
  // Capture from the top: a click or focus earlier in the test may have
  // scrolled the header out of frame.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(400); // let skeletons settle
}

test('capture session board and note view', async ({ page }, testInfo) => {
  const width = testInfo.project.name; // 'mobile' | 'desktop'

  await signIn(page, 'r.okafor@lakesidebh.example');
  await page.getByRole('tab', { name: 'All' }).click();
  await expect(page.getByRole('heading', { name: 'My sessions' })).toBeVisible();
  await prepare(page);
  await page.screenshot({ path: `${SHOTS}/session-board-${width}.png`, fullPage: false });

  await page.getByRole('link').filter({ hasText: 'M.K.' }).first().click();
  await expect(page.getByRole('heading', { name: 'M.K.' })).toBeVisible();
  await page.getByRole('button', { name: 'History' }).click();
  await prepare(page);
  await page.screenshot({ path: `${SHOTS}/note-view-${width}.png`, fullPage: false });
});

test('capture admin appointment inbox', async ({ page, request }, testInfo) => {
  // Deliver a cancellation against a session whose note is finalized, so the
  // screenshot shows the guard that matters — not just the seeded orphans.
  const body = JSON.stringify({
    eventId: `evt_shot_${Date.now()}`,
    eventType: 'appointment.cancelled',
    occurredAt: new Date().toISOString(),
    version: '1',
    data: {
      externalApptId: 'appt_10007',
      status: 'cancelled',
      startsAt: '2026-07-13T13:00:00.000Z',
      durationMinutes: 50,
      clinicianEmail: 'r.okafor@lakesidebh.example',
      patientInitials: 'J.D.',
      serviceType: 'individual_therapy',
      locationType: 'telehealth',
    },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const secret = process.env.WEBHOOK_SIGNING_SECRET ?? 'dev-only-webhook-secret-do-not-use-in-production';
  await request.post('/api/webhooks/scheduling', {
    headers: {
      'content-type': 'application/json',
      'x-lakeside-timestamp': String(timestamp),
      'x-lakeside-signature': `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`,
    },
    data: body,
  });

  await signIn(page, 'g.amadi@lakesidebh.example');
  await page.goto('/admin/appointments');
  await expect(page.getByRole('heading', { name: 'Appointment inbox' })).toBeVisible();
  await prepare(page);
  await page.screenshot({
    path: `${SHOTS}/appointment-inbox-${testInfo.project.name}.png`,
    fullPage: false,
  });
});

test('capture audit log', async ({ page }, testInfo) => {
  await signIn(page, 'h.vasquez@lakesidebh.example');
  await page.goto('/audit');
  await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  await prepare(page);
  await page.screenshot({
    path: `${SHOTS}/audit-log-${testInfo.project.name}.png`,
    fullPage: false,
  });
});
