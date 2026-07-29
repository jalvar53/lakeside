import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { openDatabase, type Db } from '@/db/client';
import { notes } from '@/db/schema';
import { seed } from '@/db/seed';

/**
 * Every suite gets its own database file. This is the concrete payoff of the
 * SQLite decision (ARD D2): isolation is a temp directory, not a transactional
 * rollback wrapper or a schema-per-worker scheme.
 */
export interface TestDb {
  db: Db;
  raw: Database.Database;
  cleanup: () => void;
}

export function makeTestDb(): TestDb {
  const dir = mkdtempSync(join(tmpdir(), 'lakeside-test-'));
  const file = join(dir, 'test.db');
  seed(file, { quiet: true });
  const { db, raw } = openDatabase(file);
  return {
    db,
    raw,
    cleanup: () => {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * The note's current version.
 *
 * Tests read this rather than assuming 1: the seed backfills edit history, so
 * notes legitimately start above version 1. Hard-coding it would make the
 * suite depend on fixture internals.
 */
export function versionOf(db: Db, noteId: string): number {
  const row = db.select().from(notes).where(eq(notes.id, noteId)).get();
  if (!row) throw new Error(`No note ${noteId}`);
  return row.version;
}

// Fixture identifiers used across suites. Keeping them named rather than inline
// makes the intent of each test readable.
export const USERS = {
  okafor: { id: '11111111-0000-4000-8000-000000000001', email: 'r.okafor@lakesidebh.example' },
  whitfield: { id: '11111111-0000-4000-8000-000000000002', email: 'd.whitfield@lakesidebh.example' },
  vasquez: { id: '11111111-0000-4000-8000-000000000006', email: 'h.vasquez@lakesidebh.example' },
  amadi: { id: '11111111-0000-4000-8000-000000000008', email: 'g.amadi@lakesidebh.example' },
} as const;

export const SESSIONS = {
  /** Okafor, finalized note. */
  okaforFinalized: '22222222-0000-4000-8000-000000000007',
  /** Okafor, draft note. */
  okaforDraft: '22222222-0000-4000-8000-000000000017',
  /** Whitfield, draft note — the cross-clinician access target. */
  whitfieldDraft: '22222222-0000-4000-8000-000000000019',
  /** Nardelli, ready note. */
  ready: '22222222-0000-4000-8000-000000000011',
  /** Unassigned (hostEmail null). */
  unassigned: '22222222-0000-4000-8000-000000000024',
  /** Okafor, upcoming, has appt_10026 — webhook reschedule target. */
  upcoming: '22222222-0000-4000-8000-000000000026',
} as const;

export const NOTES = {
  okaforFinalized: '33333333-0000-4000-8000-000000000007',
  okaforDraft: '33333333-0000-4000-8000-000000000017',
  whitfieldDraft: '33333333-0000-4000-8000-000000000019',
  ready: '33333333-0000-4000-8000-000000000011',
} as const;
