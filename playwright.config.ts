import { defineConfig, devices } from '@playwright/test';

/**
 * One end-to-end pass at phone width — the brief's "clinician on a phone
 * between sessions". Integration tests cover more failure modes per minute, so
 * this deliberately covers the one thing they cannot: that the whole stack,
 * rendered in a real browser on a small screen, actually works.
 */
export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  // These tests move notes through a workflow, so they share mutable state and
  // must not run concurrently.
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? 'line' : 'list',
  timeout: 30_000,
  use: {
    baseURL: 'http://localhost:3000',
    trace: 'retain-on-failure',
  },
  projects: [
    // Pixel 5 rather than iPhone: it is a Chromium profile, so a reviewer only
    // needs `npx playwright install chromium` instead of the full browser set.
    { name: 'mobile', use: { ...devices['Pixel 5'] } },
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } } },
  ],
  webServer: {
    // Reseed then serve, so an E2E run always starts from known state.
    command: 'npm run db:reset && npm run dev',
    url: 'http://localhost:3000/login',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
