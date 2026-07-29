import { describe, expect, it } from 'vitest';
import {
  actionLabel,
  actionTone,
  describeDetail,
  isDeniedAction,
  resourceLabel,
} from '@/lib/audit-labels';
import { auditRepo, userRepo } from '@/server/repos';
import { getBoard } from '@/server/services/sessions';
import { transitionNote, updateNoteContent } from '@/server/services/notes';
import { makeTestDb, NOTES, USERS, versionOf } from './helpers';

/**
 * The audit log is reviewed by practice administrators, not engineers
 * (§164.308(a)(1)(ii)(D)). A screen of raw action codes does not get reviewed,
 * and a control nobody can read is not a control.
 */
describe('audit log readability', () => {
  it('renders actions as plain English', () => {
    expect(actionLabel('session.host_assigned')).toBe('Assigned a clinician');
    expect(actionLabel('note.finalize')).toBe('Finalized the note');
    expect(actionLabel('access.denied')).toBe('Access denied');
    expect(actionLabel('webhook.cancel_blocked')).toBe(
      'Blocked a cancellation — note already finalized',
    );
  });

  it('renders resource types as record names', () => {
    expect(resourceLabel('note')).toBe('Progress note');
    expect(resourceLabel('webhook_event')).toBe('Scheduling event');
    expect(resourceLabel('session_board')).toBe('Session board');
  });

  it('falls back to the raw code rather than showing nothing', () => {
    // An action added later must still render, just without a friendly name.
    expect(actionLabel('note.some_future_action')).toBe('note.some_future_action');
    expect(resourceLabel('future_thing')).toBe('future_thing');
    expect(actionTone('note.some_future_action')).toBe('neutral');
  });

  describe('details', () => {
    it('spells out a workflow transition with its reason', () => {
      expect(
        describeDetail('note.return', { from: 'ready', to: 'draft', reason: 'Missing risk assessment.' }),
      ).toBe('Ready for review → Draft — “Missing risk assessment.”');
    });

    it('translates statuses rather than showing raw enum values', () => {
      expect(describeDetail('note.submit', { from: 'draft', to: 'ready' })).toBe(
        'Draft → Ready for review',
      );
    });

    it('says what a denied attempt was trying to do', () => {
      expect(describeDetail('access.denied', { attempted: 'note.update' })).toBe(
        'Tried to edit a note',
      );
      expect(describeDetail('access.denied', { attempted: 'session.assign_host' })).toBe(
        'Tried to assign a clinician',
      );
    });

    it('describes a board view without naming any patient', () => {
      const detail = describeDetail('board.viewed', { resultCount: 12, scope: 'own' });
      expect(detail).toBe('12 sessions across their own caseload');
      expect(detail).not.toMatch(/[A-Z]\.[A-Z]\./);
    });

    it('explains why a scheduling event was rejected', () => {
      expect(describeDetail('webhook.rejected', { reason: 'stale' })).toBe(
        'Timestamp too old — possible replay',
      );
    });

    it('returns null rather than noise when there is nothing to add', () => {
      expect(describeDetail('auth.login', null)).toBeNull();
      expect(describeDetail('auth.logout', {})).toBeNull();
    });

    it('shows a host assignment as people, not statuses', () => {
      // The common case: a session that had nobody. `from` is null, so this
      // must not fall through to the generic transition branch and vanish.
      expect(
        describeDetail('session.host_assigned', { from: null, to: 'p.raman@lakesidebh.example' }),
      ).toBe('Unassigned → p.raman@lakesidebh.example');
      expect(
        describeDetail('session.host_assigned', {
          from: 'r.okafor@lakesidebh.example',
          to: 'p.raman@lakesidebh.example',
        }),
      ).toBe('r.okafor@lakesidebh.example → p.raman@lakesidebh.example');
    });
  });

  describe('"refused only" covers everything that was refused', () => {
    it('includes rejected logins and forged webhooks, not just authz denials', () => {
      expect(isDeniedAction('access.denied')).toBe(true);
      expect(isDeniedAction('auth.login_failed')).toBe(true);
      expect(isDeniedAction('webhook.rejected')).toBe(true);
      expect(isDeniedAction('webhook.cancel_blocked')).toBe(true);

      expect(isDeniedAction('auth.login')).toBe(false);
      expect(isDeniedAction('note.finalize')).toBe(false);
    });
  });

  describe('against real events', () => {
    it('gives every action the console actually emits a human label', () => {
      const t = makeTestDb();
      try {
        const okafor = userRepo.byId(t.db, USERS.okafor.id)!;
        const amadi = userRepo.byId(t.db, USERS.amadi.id)!;

        // Generate a spread of real events.
        getBoard(t.db, okafor);
        updateNoteContent(
          t.db,
          NOTES.okaforDraft,
          { content: 'S: Updated.', version: versionOf(t.db, NOTES.okaforDraft) },
          okafor,
        );
        transitionNote(t.db, NOTES.okaforDraft, { to: 'ready' }, okafor);
        try {
          updateNoteContent(t.db, NOTES.okaforDraft, { content: 'x', version: 99 }, amadi);
        } catch {
          /* expected denial */
        }

        const actions = new Set(auditRepo.search(t.db, { limit: 500 }).map((e) => e.action));
        expect(actions.size).toBeGreaterThan(4);

        // Anything unlabelled falls through as a raw dotted code — which is
        // precisely what an administrator cannot read.
        const unlabelled = [...actions].filter((a) => actionLabel(a) === a);
        expect(unlabelled).toEqual([]);
      } finally {
        t.cleanup();
      }
    });
  });
});
