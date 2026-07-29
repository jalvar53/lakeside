import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '@/server/errors';
import { auditRepo, userRepo, type UserRow } from '@/server/repos';
import { getInbox } from '@/server/services/appointments';
import { addAddendum, getNote, transitionNote, updateNoteContent } from '@/server/services/notes';
import { assignHost, getBoard } from '@/server/services/sessions';
import { makeTestDb, NOTES, SESSIONS, USERS, versionOf, type TestDb } from './helpers';

/**
 * The access matrix (ARD §5). Every assertion here is a denial except where
 * noted — this is the suite that would catch a refactor quietly widening a role.
 */
describe('access control', () => {
  let t: TestDb;
  let okafor: UserRow;
  let whitfield: UserRow;
  let vasquez: UserRow; // supervisor
  let amadi: UserRow; // admin

  beforeEach(() => {
    t = makeTestDb();
    okafor = userRepo.byId(t.db, USERS.okafor.id)!;
    whitfield = userRepo.byId(t.db, USERS.whitfield.id)!;
    vasquez = userRepo.byId(t.db, USERS.vasquez.id)!;
    amadi = userRepo.byId(t.db, USERS.amadi.id)!;
  });
  afterEach(() => t.cleanup());

  describe('clinicians are scoped to their own sessions', () => {
    it('shows a clinician only their own sessions', () => {
      const board = getBoard(t.db, okafor);
      expect(board.items.length).toBeGreaterThan(0);
      for (const item of board.items) {
        expect(item.hostEmail).toBe(USERS.okafor.email);
      }
    });

    it('never leaks unassigned sessions into a clinician board', () => {
      const board = getBoard(t.db, okafor);
      expect(board.items.some((i) => i.hostEmail === null)).toBe(false);
    });

    it("ignores a clinician's attempt to filter to another clinician", () => {
      // The client can send anything; scoping is applied server-side regardless.
      const board = getBoard(t.db, okafor, { clinicianEmail: USERS.whitfield.email });
      expect(board.items.length).toBeGreaterThan(0);
      for (const item of board.items) {
        expect(item.hostEmail).toBe(USERS.okafor.email);
      }
    });

    it('does not expose the clinician roster to a clinician', () => {
      expect(getBoard(t.db, okafor).clinicians).toEqual([]);
      expect(getBoard(t.db, vasquez).clinicians.length).toBeGreaterThan(0);
    });
  });

  describe('filter chip counts describe the scope, not the filtered view', () => {
    it('keeps every count stable when a status filter is applied', () => {
      const unfiltered = getBoard(t.db, okafor).counts;
      expect(unfiltered.draft).toBeGreaterThan(0);
      expect(unfiltered.finalized).toBeGreaterThan(0);

      // Counting the filtered set would make every chip except the active one
      // read zero — wrong, and it reflows the row as the numbers change width.
      const whileFiltered = getBoard(t.db, okafor, { noteStatus: 'draft' }).counts;
      expect(whileFiltered).toEqual(unfiltered);
    });

    it('still narrows the returned rows', () => {
      const board = getBoard(t.db, okafor, { noteStatus: 'draft' });
      expect(board.items.length).toBe(board.counts.draft);
      expect(board.items.every((i) => i.noteStatus === 'draft')).toBe(true);
    });

    it('keeps counts stable across the Unassigned chip too', () => {
      // Unassigned is a way of looking at the same scope, not a different
      // scope. Treating it as scope shrank every count and changed the chip
      // widths, which is the layout shift this whole rule exists to prevent.
      const unfiltered = getBoard(t.db, vasquez).counts;
      const whileFiltered = getBoard(t.db, vasquez, { unassignedOnly: true }).counts;

      expect(whileFiltered).toEqual(unfiltered);
      expect(unfiltered.unassigned).toBeGreaterThan(0);

      const board = getBoard(t.db, vasquez, { unassignedOnly: true });
      expect(board.items.length).toBe(board.counts.unassigned);
      expect(board.items.every((i) => i.hostEmail === null)).toBe(true);
    });

    it('gives every chip a count, including All', () => {
      // A row where some chips carry a number and others do not reads as
      // uneven, and switching between them looks like movement.
      const counts = getBoard(t.db, vasquez).counts;
      expect(counts.total).toBe(counts.draft + counts.ready + counts.finalized + counts.noNote);
      expect(counts.total).toBeGreaterThan(0);
    });

    it('recomputes counts when the scope itself changes', () => {
      // A search narrows the scope, so the counts should follow it.
      const all = getBoard(t.db, okafor).counts;
      const searched = getBoard(t.db, okafor, { query: 'J.D.' }).counts;
      expect(searched.draft + searched.ready + searched.finalized).toBeLessThan(
        all.draft + all.ready + all.finalized,
      );
    });
  });

  describe("cross-clinician access returns 404, not 403", () => {
    it('hides another clinician\'s note behind a not_found', () => {
      let caught: AppError | undefined;
      try {
        getNote(t.db, NOTES.whitfieldDraft, okafor);
      } catch (e) {
        caught = e as AppError;
      }
      // 403 would confirm the record exists, letting an attacker enumerate
      // valid note ids. 404 is indistinguishable from "no such note".
      expect(caught?.code).toBe('not_found');
      expect(caught?.status).toBe(404);
    });

    it('returns the same 404 for a note id that does not exist at all', () => {
      let caught: AppError | undefined;
      try {
        getNote(t.db, 'no-such-note-id', okafor);
      } catch (e) {
        caught = e as AppError;
      }
      expect(caught?.status).toBe(404);
    });

    it('blocks edits to another clinician\'s note', () => {
      expect(() =>
        updateNoteContent(t.db, NOTES.whitfieldDraft, { content: 'x', version: versionOf(t.db, NOTES.whitfieldDraft) }, okafor),
      ).toThrow(/not found/i);
    });

    it('blocks transitions on another clinician\'s note', () => {
      expect(() => transitionNote(t.db, NOTES.whitfieldDraft, { to: 'ready' }, okafor)).toThrow(
        /not found/i,
      );
    });

    it('allows the owning clinician through', () => {
      expect(getNote(t.db, NOTES.okaforDraft, okafor).note.id).toBe(NOTES.okaforDraft);
      expect(getNote(t.db, NOTES.whitfieldDraft, whitfield).note.id).toBe(NOTES.whitfieldDraft);
    });
  });

  describe('admins are operational, not clinical (D4)', () => {
    it('lets an admin read any note', () => {
      expect(getNote(t.db, NOTES.okaforDraft, amadi).note.id).toBe(NOTES.okaforDraft);
    });

    it('refuses an admin editing clinical content', () => {
      let caught: AppError | undefined;
      try {
        updateNoteContent(t.db, NOTES.okaforDraft, { content: 'admin edit', version: versionOf(t.db, NOTES.okaforDraft) }, amadi);
      } catch (e) {
        caught = e as AppError;
      }
      expect(caught?.code).toBe('forbidden');
      expect(caught?.message).toMatch(/cannot author or alter/i);
    });

    it('refuses an admin moving a note through the workflow', () => {
      expect(() => transitionNote(t.db, NOTES.okaforDraft, { to: 'ready' }, amadi)).toThrow(
        /cannot move notes/i,
      );
    });

    it('refuses an admin adding an addendum', () => {
      expect(() => addAddendum(t.db, NOTES.okaforFinalized, 'correction', amadi)).toThrow(
        /cannot add an addendum/i,
      );
    });

    it('reports no clinical permissions to an admin in the note view', () => {
      const view = getNote(t.db, NOTES.okaforDraft, amadi);
      // Exact equality on purpose: adding a permission field must force someone
      // to decide what an admin gets, rather than defaulting them into it.
      expect(view.permissions).toEqual({
        canWrite: false,
        canEdit: false,
        canSubmit: false,
        canFinalize: false,
        canReturn: false,
        canAddAddendum: false,
      });
    });
  });

  describe('supervisors oversee the whole practice', () => {
    it('sees every session including unassigned ones', () => {
      const board = getBoard(t.db, vasquez);
      expect(board.items.some((i) => i.hostEmail === null)).toBe(true);
      const hosts = new Set(board.items.map((i) => i.hostEmail));
      expect(hosts.size).toBeGreaterThan(2);
    });

    it("can edit and finalize another clinician's note", () => {
      updateNoteContent(t.db, NOTES.okaforDraft, { content: 'Supervisor revision.', version: versionOf(t.db, NOTES.okaforDraft) }, vasquez);
      transitionNote(t.db, NOTES.okaforDraft, { to: 'ready' }, vasquez);
      const note = transitionNote(t.db, NOTES.okaforDraft, { to: 'finalized' }, vasquez);
      expect(note.status).toBe('finalized');
      expect(note.finalizedBy).toBe(vasquez.id);
    });

    it('cannot reach the appointment inbox (admin function)', () => {
      expect(() => getInbox(t.db, vasquez)).toThrow(/administrator function/i);
      expect(() => getInbox(t.db, amadi)).not.toThrow();
    });
  });

  describe('assigning an unassigned session', () => {
    it('refuses a clinician', () => {
      expect(() =>
        assignHost(t.db, SESSIONS.unassigned, USERS.okafor.email, okafor),
      ).toThrow(/supervisors and administrators/i);
    });

    it('allows a supervisor, and refuses assigning to a non-clinician', () => {
      expect(() =>
        assignHost(t.db, SESSIONS.unassigned, USERS.amadi.email, vasquez),
      ).toThrow(/clinician on staff/i);

      const updated = assignHost(t.db, SESSIONS.unassigned, USERS.okafor.email, vasquez);
      expect(updated?.hostEmail).toBe(USERS.okafor.email);
    });
  });

  describe('denials are recorded', () => {
    it('writes an access.denied audit event when an admin tries to edit', () => {
      try {
        updateNoteContent(t.db, NOTES.okaforDraft, { content: 'x', version: versionOf(t.db, NOTES.okaforDraft) }, amadi);
      } catch {
        /* expected */
      }
      // Filter to this actor and this attempt: the seed backfills history,
      // including some denials, so asserting on the raw total would be
      // asserting on fixture data rather than on behaviour.
      const denials = auditRepo
        .forResource(t.db, 'note', NOTES.okaforDraft)
        .filter(
          (e) =>
            e.action === 'access.denied' &&
            e.actorId === amadi.id &&
            (e.metadata as { attempted?: string } | null)?.attempted === 'note.update',
        );

      expect(denials).toHaveLength(1);
      expect(denials[0]?.actorRole).toBe('admin');
    });
  });
});
