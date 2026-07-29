import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { actionLabel, describeDetail } from '@/lib/audit-labels';
import { AppError } from '@/server/errors';
import { noteRepo, userRepo, type UserRow } from '@/server/repos';
import {
  addAddendum,
  getNote,
  getNoteHistory,
  transitionNote,
  updateNoteContent,
} from '@/server/services/notes';
import { makeTestDb, NOTES, USERS, versionOf, type TestDb } from './helpers';

describe('note workflow', () => {
  let t: TestDb;
  let okafor: UserRow;
  let vasquez: UserRow;

  beforeEach(() => {
    t = makeTestDb();
    okafor = userRepo.byId(t.db, USERS.okafor.id)!;
    vasquez = userRepo.byId(t.db, USERS.vasquez.id)!;
  });
  afterEach(() => t.cleanup());

  describe('state machine (ARD §4)', () => {
    it('rejects draft -> finalized, skipping review', () => {
      let caught: AppError | undefined;
      try {
        transitionNote(t.db, NOTES.okaforDraft, { to: 'finalized' }, okafor);
      } catch (e) {
        caught = e as AppError;
      }
      expect(caught?.code).toBe('conflict');
      expect(caught?.message).toMatch(/cannot move from draft to finalized/i);
    });

    it('allows draft -> ready -> finalized', () => {
      expect(transitionNote(t.db, NOTES.okaforDraft, { to: 'ready' }, okafor).status).toBe('ready');
      const finalized = transitionNote(t.db, NOTES.okaforDraft, { to: 'finalized' }, okafor);
      expect(finalized.status).toBe('finalized');
      expect(finalized.finalizedAt).toBeInstanceOf(Date);
      expect(finalized.finalizedBy).toBe(okafor.id);
    });

    it('requires a reason to return a note for revision', () => {
      transitionNote(t.db, NOTES.okaforDraft, { to: 'ready' }, okafor);

      let caught: AppError | undefined;
      try {
        transitionNote(t.db, NOTES.okaforDraft, { to: 'draft' }, vasquez);
      } catch (e) {
        caught = e as AppError;
      }
      expect(caught?.code).toBe('invalid');

      // Whitespace is not a reason.
      expect(() =>
        transitionNote(t.db, NOTES.okaforDraft, { to: 'draft', reason: '   ' }, vasquez),
      ).toThrow(/requires a reason/i);

      const returned = transitionNote(
        t.db,
        NOTES.okaforDraft,
        { to: 'draft', reason: 'Assessment section is incomplete.' },
        vasquez,
      );
      expect(returned.status).toBe('draft');
    });

    it('refuses to finalize an empty note', () => {
      updateNoteContent(t.db, NOTES.okaforDraft, { content: '   ', version: versionOf(t.db, NOTES.okaforDraft) }, okafor);
      transitionNote(t.db, NOTES.okaforDraft, { to: 'ready' }, okafor);
      expect(() => transitionNote(t.db, NOTES.okaforDraft, { to: 'finalized' }, okafor)).toThrow(
        /empty note cannot be finalized/i,
      );
    });

    it('treats finalized as terminal', () => {
      for (const to of ['draft', 'ready', 'finalized'] as const) {
        expect(() => transitionNote(t.db, NOTES.okaforFinalized, { to }, okafor)).toThrow(
          /finalized note cannot change status/i,
        );
      }
    });
  });

  describe('finalized notes are immutable (D5)', () => {
    it('rejects a content edit with a 409 pointing at addenda', () => {
      let caught: AppError | undefined;
      try {
        updateNoteContent(
          t.db,
          NOTES.okaforFinalized,
          { content: 'revised after signing', version: versionOf(t.db, NOTES.okaforFinalized) },
          okafor,
        );
      } catch (e) {
        caught = e as AppError;
      }
      expect(caught?.code).toBe('conflict');
      expect(caught?.message).toMatch(/addendum/i);
    });

    it('leaves the stored content untouched after a rejected edit', () => {
      const before = noteRepo.byId(t.db, NOTES.okaforFinalized)!.content;
      try {
        updateNoteContent(t.db, NOTES.okaforFinalized, { content: 'tampered', version: versionOf(t.db, NOTES.okaforFinalized) }, okafor);
      } catch {
        /* expected */
      }
      expect(noteRepo.byId(t.db, NOTES.okaforFinalized)!.content).toBe(before);
    });
  });

  describe('addenda (D5)', () => {
    it('accepts an addendum on a finalized note', () => {
      addAddendum(t.db, NOTES.okaforFinalized, 'Correction: session ran 60 minutes.', okafor);
      const view = getNote(t.db, NOTES.okaforFinalized, okafor);
      expect(view.addenda).toHaveLength(1);
      expect(view.addenda[0]?.content).toMatch(/ran 60 minutes/);
      expect(view.addenda[0]?.authorName).toBe(okafor.name);
    });

    it('refuses an addendum on a draft — editing is the right tool there', () => {
      expect(() => addAddendum(t.db, NOTES.okaforDraft, 'note', okafor)).toThrow(
        /only to finalized notes/i,
      );
    });

    it('refuses an empty addendum', () => {
      expect(() => addAddendum(t.db, NOTES.okaforFinalized, '   ', okafor)).toThrow(
        /cannot be empty/i,
      );
    });

    it('keeps addenda append-only across multiple corrections', () => {
      addAddendum(t.db, NOTES.okaforFinalized, 'First correction.', okafor);
      addAddendum(t.db, NOTES.okaforFinalized, 'Second correction.', vasquez);
      const view = getNote(t.db, NOTES.okaforFinalized, okafor);
      expect(view.addenda.map((a) => a.content)).toEqual([
        'First correction.',
        'Second correction.',
      ]);
    });
  });

  describe('optimistic concurrency (ARD §8.4)', () => {
    it('gives the second writer a 409 and preserves the first write', () => {
      // Two clinicians open the same note, so both hold the same version.
      const loaded = getNote(t.db, NOTES.okaforDraft, okafor).note.version;

      updateNoteContent(
        t.db,
        NOTES.okaforDraft,
        { content: 'First writer wins.', version: loaded },
        okafor,
      );

      let caught: AppError | undefined;
      try {
        updateNoteContent(
          t.db,
          NOTES.okaforDraft,
          { content: 'Second writer clobbers.', version: loaded },
          vasquez,
        );
      } catch (e) {
        caught = e as AppError;
      }

      expect(caught?.code).toBe('conflict');
      expect(caught?.status).toBe(409);
      expect(caught?.details).toMatchObject({ currentVersion: loaded + 1 });

      // The losing write must not have landed.
      expect(noteRepo.byId(t.db, NOTES.okaforDraft)!.content).toBe('First writer wins.');
    });

    it('lets only one of two simultaneous finalizations win', () => {
      transitionNote(t.db, NOTES.okaforDraft, { to: 'ready' }, okafor);

      // Both supervisors loaded the note while it was `ready` and both click
      // Finalize. Exactly one may sign it — the record must not end up naming
      // the wrong clinician.
      const first = transitionNote(t.db, NOTES.okaforDraft, { to: 'finalized' }, okafor);
      expect(first.finalizedBy).toBe(okafor.id);

      let caught: AppError | undefined;
      try {
        transitionNote(t.db, NOTES.okaforDraft, { to: 'finalized' }, vasquez);
      } catch (e) {
        caught = e as AppError;
      }
      expect(caught?.code).toBe('conflict');

      // Attribution survives the losing attempt.
      expect(noteRepo.byId(t.db, NOTES.okaforDraft)!.finalizedBy).toBe(okafor.id);
    });

    it('increments the version and snapshots content on every accepted save', () => {
      // Delta, not absolute: the seed backfills revision history so the note
      // does not start from a blank slate.
      const start = versionOf(t.db, NOTES.okaforDraft);
      const before = noteRepo.revisions(t.db, NOTES.okaforDraft).length;

      updateNoteContent(t.db, NOTES.okaforDraft, { content: 'a', version: start }, okafor);
      updateNoteContent(t.db, NOTES.okaforDraft, { content: 'b', version: start + 1 }, okafor);

      expect(versionOf(t.db, NOTES.okaforDraft)).toBe(start + 2);
      const after = noteRepo.revisions(t.db, NOTES.okaforDraft);
      expect(after.length - before).toBe(2);
      // Highest version first, and snapshots decrypt back to what was written.
      expect(after[0]?.version).toBe(start + 2);
      expect(after[0]?.content).toBe('b');
    });
  });

  describe('history — "how a note reached its current state"', () => {
    it('records edits and transitions with actor and detail', () => {
      updateNoteContent(t.db, NOTES.okaforDraft, { content: 'Completed assessment.', version: versionOf(t.db, NOTES.okaforDraft) }, okafor);
      transitionNote(t.db, NOTES.okaforDraft, { to: 'ready' }, okafor);
      transitionNote(
        t.db,
        NOTES.okaforDraft,
        { to: 'draft', reason: 'Missing risk assessment.' },
        vasquez,
      );

      const history = getNoteHistory(t.db, NOTES.okaforDraft, okafor);
      const actions = history.map((h) => h.action);
      expect(actions).toContain('note.updated');
      expect(actions).toContain('note.submit');
      expect(actions).toContain('note.return');

      const returned = history.find((h) => h.action === 'note.return');
      expect(returned?.actorName).toBe(vasquez.name);
      expect(returned?.metadata).toMatchObject({
        from: 'ready',
        to: 'draft',
        reason: 'Missing risk assessment.',
      });

      // The history panel and the audit log render from the same module, so
      // one event cannot read two different ways on two screens.
      expect(actionLabel(returned!.action)).toBe('Returned for revision');
      expect(describeDetail(returned!.action, returned!.metadata)).toBe(
        'Ready for review → Draft — “Missing risk assessment.”',
      );
    });

    it('excludes routine reads so the clinical history stays legible', () => {
      getNote(t.db, NOTES.okaforDraft, okafor);
      getNote(t.db, NOTES.okaforDraft, vasquez);
      const history = getNoteHistory(t.db, NOTES.okaforDraft, okafor);
      expect(history.some((h) => h.action === 'note.read')).toBe(false);
    });
  });
});
