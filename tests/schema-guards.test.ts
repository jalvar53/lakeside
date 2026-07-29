import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decrypt, encrypt } from '@/lib/crypto';
import { makeTestDb, NOTES, SESSIONS, USERS, type TestDb } from './helpers';

/**
 * Database-level guarantees (ARD D5, D6, D9a).
 *
 * These assert the storage layer holds the line even if the service layer is
 * bypassed entirely — a guarantee enforced only in application code is a
 * convention, not a control.
 */
describe('schema guards', () => {
  let t: TestDb;
  beforeAll(() => {
    t = makeTestDb();
  });
  afterAll(() => t.cleanup());

  describe('encryption at rest (D9a)', () => {
    it('stores note content as an envelope, never plaintext', () => {
      const row = t.raw
        .prepare('SELECT content FROM notes WHERE id = ?')
        .get(NOTES.okaforFinalized) as { content: string };

      expect(row.content).not.toContain('sleep diary');
      expect(row.content).not.toContain('Patient');

      const envelope = JSON.parse(row.content) as Record<string, unknown>;
      expect(envelope).toHaveProperty('ct');
      expect(envelope).toHaveProperty('iv');
      expect(envelope).toHaveProperty('tag');
      expect(envelope.v).toBe(1);

      expect(decrypt(row.content)).toContain('sleep diary');
    });

    it('detects tampering with the ciphertext', () => {
      const plain = 'S: Patient reports improved sleep.';
      const envelope = JSON.parse(encrypt(plain)) as { ct: string };
      const bytes = Buffer.from(envelope.ct, 'base64');
      bytes[0] = bytes[0]! ^ 0xff;
      const tampered = JSON.stringify({ ...envelope, ct: bytes.toString('base64') });

      // GCM is authenticated: a flipped bit fails the tag rather than
      // decrypting to garbage that might be written back into the record.
      expect(() => decrypt(tampered)).toThrow();
    });

    it('encrypts revision snapshots as well as the live note', () => {
      // note_revisions holds full content and is exactly as sensitive.
      t.raw
        .prepare(
          `INSERT INTO note_revisions (id, note_id, version, content, author_id, created_at)
           SELECT 'rev-test', ?, 1, content, '11111111-0000-4000-8000-000000000001', 1
           FROM notes WHERE id = ?`,
        )
        .run(NOTES.okaforDraft, NOTES.okaforDraft);

      const row = t.raw
        .prepare('SELECT content FROM note_revisions WHERE id = ?')
        .get('rev-test') as { content: string };
      expect(() => JSON.parse(row.content)).not.toThrow();
      expect(row.content).not.toContain('Patient');
    });
  });

  describe('append-only audit (D6)', () => {
    it('rejects UPDATE on audit_events', () => {
      expect(() => t.raw.prepare("UPDATE audit_events SET action = 'tampered'").run()).toThrow(
        /append-only/,
      );
    });

    it('rejects DELETE on audit_events', () => {
      expect(() => t.raw.prepare('DELETE FROM audit_events').run()).toThrow(/append-only/);
    });

    it('rejects UPDATE and DELETE on note_addenda', () => {
      // A BEFORE UPDATE trigger only fires against matching rows, so an empty
      // table would make this assertion vacuous. Insert one first.
      t.raw
        .prepare(
          `INSERT INTO note_addenda (id, note_id, content, author_id, created_at)
           VALUES ('add-test', ?, ?, ?, 1)`,
        )
        .run(NOTES.okaforFinalized, encrypt('Correction: dosage misstated.'), USERS.okafor.id);

      expect(t.raw.prepare('SELECT COUNT(*) n FROM note_addenda').get()).toEqual({ n: 1 });

      expect(() => t.raw.prepare("UPDATE note_addenda SET content = 'x'").run()).toThrow(
        /append-only/,
      );
      expect(() => t.raw.prepare('DELETE FROM note_addenda').run()).toThrow(/append-only/);
    });
  });

  describe('finalized notes are immutable (D5)', () => {
    it('rejects a content edit on a finalized note', () => {
      expect(() =>
        t.raw.prepare('UPDATE notes SET content = ? WHERE id = ?').run('tampered', NOTES.okaforFinalized),
      ).toThrow(/immutable/);
    });

    it('rejects a status change away from finalized', () => {
      expect(() =>
        t.raw.prepare("UPDATE notes SET status = 'draft' WHERE id = ?").run(NOTES.okaforFinalized),
      ).toThrow(/immutable/);
    });

    it('still allows edits to a draft note', () => {
      expect(() =>
        t.raw.prepare('UPDATE notes SET content = ? WHERE id = ?').run('{"ct":"x"}', NOTES.okaforDraft),
      ).not.toThrow();
    });
  });

  describe('CHECK constraints (D2)', () => {
    it('rejects an out-of-range note status', () => {
      expect(() =>
        t.raw
          .prepare(
            `INSERT INTO notes (id, session_id, status, content, version, updated_at)
             VALUES ('bogus', ?, 'archived', 'c', 1, 1)`,
          )
          .run(SESSIONS.upcoming),
      ).toThrow(/CHECK constraint failed/);
    });

    it('rejects a finalized note with no finalized_at', () => {
      expect(() =>
        t.raw
          .prepare(
            `INSERT INTO notes (id, session_id, status, content, version, updated_at)
             VALUES ('bogus2', ?, 'finalized', 'c', 1, 1)`,
          )
          .run(SESSIONS.upcoming),
      ).toThrow(/CHECK constraint failed/);
    });

    it('enforces one note per session', () => {
      expect(() =>
        t.raw
          .prepare(
            `INSERT INTO notes (id, session_id, status, content, version, updated_at)
             VALUES ('dupe', ?, 'draft', 'c', 1, 1)`,
          )
          .run(SESSIONS.okaforDraft),
      ).toThrow(/UNIQUE constraint failed/);
    });

    it('enforces foreign keys (they are OFF by default in SQLite)', () => {
      expect(() =>
        t.raw
          .prepare(
            `INSERT INTO notes (id, session_id, status, content, version, updated_at)
             VALUES ('orphan', 'no-such-session', 'draft', 'c', 1, 1)`,
          )
          .run(),
      ).toThrow(/FOREIGN KEY constraint failed/);
    });

    it('treats emails case-insensitively for uniqueness', () => {
      expect(() =>
        t.raw
          .prepare(
            `INSERT INTO users (id, name, email, role, password_hash, created_at)
             VALUES ('dupe-email', 'Impostor', 'R.OKAFOR@LAKESIDEBH.EXAMPLE', 'clinician', 'x', 1)`,
          )
          .run(),
      ).toThrow(/UNIQUE constraint failed/);
    });
  });
});
