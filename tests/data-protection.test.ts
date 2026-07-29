import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REDACTED, redact } from '@/server/logger';
import { auditRepo, userRepo, type UserRow } from '@/server/repos';
import { getNote, transitionNote, updateNoteContent } from '@/server/services/notes';
import { getBoard } from '@/server/services/sessions';
import { makeTestDb, NOTES, USERS, versionOf, type TestDb } from './helpers';

/**
 * "How the system handles data everywhere it flows" (the brief) — the
 * controls from ARD §10 that are cheap to break silently in a refactor.
 */
describe('data protection', () => {
  let t: TestDb;
  let okafor: UserRow;

  beforeEach(() => {
    t = makeTestDb();
    okafor = userRepo.byId(t.db, USERS.okafor.id)!;
  });
  afterEach(() => t.cleanup());

  describe('minimum necessary (§164.502(b))', () => {
    it('never ships note content in the session board payload', () => {
      const board = getBoard(t.db, okafor);
      expect(board.items.length).toBeGreaterThan(0);

      // A board needs a status chip, not the clinical narrative. Selecting
      // content "because the ORM made it easy" would leak PHI on every render.
      const serialized = JSON.stringify(board);
      expect(serialized).not.toMatch(/Patient reports/);
      expect(serialized).not.toMatch(/sleep diary/);

      for (const item of board.items) {
        expect(item).not.toHaveProperty('content');
        expect(item).not.toHaveProperty('noteContent');
      }
    });

    it('exposes note status without exposing the note', () => {
      const board = getBoard(t.db, okafor);
      const withNote = board.items.find((i) => i.noteStatus !== null);
      expect(withNote?.noteStatus).toBeTruthy();
      expect(Object.keys(withNote ?? {})).not.toContain('content');
    });
  });

  describe('audit records carry no clinical content (D6)', () => {
    it('logs a length on edit, never the text', () => {
      const secret = 'S: Patient disclosed a specific and identifying detail.';
      updateNoteContent(t.db, NOTES.okaforDraft, { content: secret, version: versionOf(t.db, NOTES.okaforDraft) }, okafor);

      const events = auditRepo.forResource(t.db, 'note', NOTES.okaforDraft);
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain('identifying detail');
      expect(serialized).not.toContain(secret);

      const updated = events.find((e) => e.action === 'note.updated');
      expect(updated?.metadata).toMatchObject({ length: secret.length });
    });

    it('records reads as well as writes', () => {
      getNote(t.db, NOTES.okaforDraft, okafor);
      const reads = auditRepo
        .forResource(t.db, 'note', NOTES.okaforDraft)
        .filter((e) => e.action === 'note.read');
      expect(reads.length).toBe(1);
      expect(reads[0]?.actorId).toBe(okafor.id);
    });

    it('records the board view with a count, not the rows', () => {
      const board = getBoard(t.db, okafor);
      const events = auditRepo.search(t.db, { action: 'board.viewed' });
      expect(events[0]?.metadata).toMatchObject({
        resultCount: board.items.length,
        scope: 'own',
      });
      expect(JSON.stringify(events)).not.toMatch(/J\.D\./);
    });

    it('captures a finalization in the permanent record', () => {
      transitionNote(t.db, NOTES.okaforDraft, { to: 'ready' }, okafor);
      transitionNote(t.db, NOTES.okaforDraft, { to: 'finalized' }, okafor);

      const finalize = auditRepo
        .forResource(t.db, 'note', NOTES.okaforDraft)
        .find((e) => e.action === 'note.finalize');

      expect(finalize).toBeTruthy();
      expect(finalize?.actorId).toBe(okafor.id);
      expect(finalize?.metadata).toMatchObject({ from: 'ready', to: 'finalized' });
    });
  });

  describe('log redaction (ARD §10 build item 3)', () => {
    it('drops clinical content and credentials outright', () => {
      const out = redact({
        content: 'S: Patient reports panic episodes.',
        patientInitials: 'J.D.',
        password: 'lakeside2026',
        token: 'abc123',
        tokenHash: 'deadbeef',
        authorization: 'Bearer xyz',
      }) as Record<string, unknown>;

      for (const key of Object.keys(out)) {
        expect(out[key]).toBe(REDACTED);
      }
    });

    it('masks emails rather than dropping them — they are needed for triage', () => {
      const out = redact({ email: 'r.okafor@lakesidebh.example' }) as Record<string, string>;
      expect(out.email).toBe('r***@lakesidebh.example');
      expect(out.email).not.toContain('okafor');
    });

    it('reaches nested structures, including inside arrays', () => {
      const out = JSON.stringify(
        redact({
          batch: [{ note: { content: 'S: sensitive', patient_initials: 'A.B.' } }],
        }),
      );
      expect(out).not.toContain('sensitive');
      expect(out).not.toContain('A.B.');
    });

    it('preserves non-sensitive fields so logs stay useful', () => {
      const out = redact({
        sessionId: '22222222-0000-4000-8000-000000000001',
        status: 'draft',
        durationMinutes: 50,
        content: 'S: secret',
      }) as Record<string, unknown>;

      expect(out.sessionId).toBe('22222222-0000-4000-8000-000000000001');
      expect(out.status).toBe('draft');
      expect(out.durationMinutes).toBe(50);
      expect(out.content).toBe(REDACTED);
    });

    it('does not recurse forever on a cyclic object', () => {
      const cyclic: Record<string, unknown> = { name: 'loop' };
      cyclic.self = cyclic;
      expect(() => redact(cyclic)).not.toThrow();
    });
  });
});
