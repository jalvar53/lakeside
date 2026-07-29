import { databaseFile, loadEnv } from '../src/db/client';
import { seed } from '../src/db/seed';

/**
 * Reseed before every E2E run.
 *
 * The webServer command also seeds, but only when Playwright actually starts
 * the server — with `reuseExistingServer` it attaches to one already running
 * and that seed never happens. These tests mutate note status, so a second run
 * against a dirty database fails on state left by the first. Seeding here makes
 * the starting point unconditional.
 *
 * Safe to run against a live server: seed() rebuilds the tables through the
 * existing file rather than unlinking it.
 */
export default function globalSetup(): void {
  loadEnv();
  seed(databaseFile(), { quiet: true });
}
