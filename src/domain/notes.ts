import type { NoteStatus, Role } from '@/db/schema';

/**
 * Note lifecycle (ARD §4).
 *
 *   draft ──submit──> ready ──finalize──> finalized ──> (addenda only)
 *     ^                  │
 *     └──return (reason)─┘
 *
 * draft -> finalized directly is rejected: every note passes through ready.
 * finalized is terminal: corrections are addenda, never overwrites (D5).
 */
export const TRANSITIONS: Record<NoteStatus, NoteStatus[]> = {
  draft: ['ready'],
  ready: ['finalized', 'draft'],
  finalized: [],
};

export type TransitionAction = 'submit' | 'finalize' | 'return';

export function actionFor(from: NoteStatus, to: NoteStatus): TransitionAction | null {
  if (from === 'draft' && to === 'ready') return 'submit';
  if (from === 'ready' && to === 'finalized') return 'finalize';
  if (from === 'ready' && to === 'draft') return 'return';
  return null;
}

export function canTransition(from: NoteStatus, to: NoteStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Returning a note for revision requires a reason — it lands in the audit trail. */
export function requiresReason(from: NoteStatus, to: NoteStatus): boolean {
  return from === 'ready' && to === 'draft';
}

/**
 * Clinical write access (ARD D4).
 *
 * Admins are operational staff, not licensed clinicians. They get full
 * visibility and zero clinical write access — separation of duties. This is the
 * load-bearing rule in the access model, so it lives in one place.
 *
 * ASSUMPTION: the practice is modelled as licensed-clinician-signs-own-note.
 * A pre-licensure practice requiring supervisor countersignature before
 * finalization is equally defensible; that would be a flag here, not a
 * redesign. Documented in NOTES.md.
 */
export function canWriteClinical(role: Role, isOwnSession: boolean): boolean {
  if (role === 'admin') return false;
  if (role === 'supervisor') return true;
  return isOwnSession;
}

export function canReadSession(role: Role, isOwnSession: boolean): boolean {
  return role === 'admin' || role === 'supervisor' || isOwnSession;
}

export function isOversight(role: Role): boolean {
  return role === 'supervisor' || role === 'admin';
}
