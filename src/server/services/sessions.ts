import type { Db } from '@/db/client';
import type { NoteStatus } from '@/db/schema';
import { isOversight } from '@/domain/notes';
import { forbidden, invalid, notFoundOrForbidden } from '../errors';
import { auditRepo, sessionRepo, userRepo, type SessionListItem, type UserRow } from '../repos';
import type { RequestContext } from './auth';

export interface BoardFilters {
  noteStatus?: NoteStatus;
  clinicianEmail?: string;
  from?: Date;
  to?: Date;
  unassignedOnly?: boolean;
  /** Patient initials. Matched in memory so it never reaches a URL (ARD D9). */
  query?: string;
}

export interface BoardItem extends Omit<SessionListItem, 'scheduledAt' | 'noteUpdatedAt'> {
  scheduledAt: string;
  noteUpdatedAt: string | null;
}

export interface Board {
  items: BoardItem[];
  clinicians: { email: string; name: string }[];
  counts: {
    total: number;
    draft: number;
    ready: number;
    finalized: number;
    noNote: number;
    unassigned: number;
  };
}

export function getBoard(
  db: Db,
  user: UserRow,
  filters: BoardFilters = {},
  ctx: RequestContext = {},
): Board {
  const oversight = isOversight(user.role);

  // Role scoping is applied here, at the query, not by filtering a full result
  // set afterwards — a clinician's rows never leave the database (ARD §5).
  const scoped = {
    ...filters,
    hostEmail: oversight ? filters.clinicianEmail : user.email,
    unassignedOnly: oversight ? filters.unassignedOnly : false,
  };

  /*
   * Chip filters — note status and unassigned — are applied AFTER counting,
   * deliberately. Both are ways of looking at the same scope, not different
   * scopes.
   *
   * Counting the filtered set makes every chip except the active one read zero,
   * which is wrong and visually unstable: the numbers change digit count, the
   * chips change width, and the whole row reflows as you move between them.
   * What DOES narrow the scope is the date range, the clinician selector, and
   * the search box — those legitimately change every count.
   */
  let inScope = sessionRepo.list(db, {
    hostEmail: scoped.hostEmail,
    from: filters.from,
    to: filters.to,
  });

  if (filters.query?.trim()) {
    const q = filters.query.trim().toLowerCase();
    inScope = inScope.filter((s) => s.patientInitials.toLowerCase().includes(q));
  }

  // Every chip gets a count, including "All" and "Unassigned": a row where some
  // chips carry a number and others do not is visually uneven, and the eye
  // reads the difference as movement when switching between them.
  const counts = { total: inScope.length, draft: 0, ready: 0, finalized: 0, noNote: 0, unassigned: 0 };
  for (const s of inScope) {
    if (s.noteStatus === 'draft') counts.draft += 1;
    else if (s.noteStatus === 'ready') counts.ready += 1;
    else if (s.noteStatus === 'finalized') counts.finalized += 1;
    else counts.noNote += 1;
    if (s.hostEmail === null) counts.unassigned += 1;
  }

  let items = inScope;
  if (filters.noteStatus) items = items.filter((s) => s.noteStatus === filters.noteStatus);
  if (scoped.unassignedOnly) items = items.filter((s) => s.hostEmail === null);

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'board.viewed',
    resourceType: 'session_board',
    resourceId: null,
    // Result count, never the results.
    metadata: { resultCount: items.length, scope: oversight ? 'practice' : 'own' },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  return {
    items: items.map((s) => ({
      ...s,
      scheduledAt: s.scheduledAt.toISOString(),
      noteUpdatedAt: s.noteUpdatedAt ? s.noteUpdatedAt.toISOString() : null,
    })),
    clinicians: oversight
      ? userRepo.clinicians(db).map((c) => ({ email: c.email, name: c.name }))
      : [],
    counts,
  };
}

/**
 * A session with no host is a real operational problem, not a display quirk:
 * nobody owns the note. Only oversight roles can resolve it.
 */
export function assignHost(
  db: Db,
  sessionId: string,
  hostEmail: string,
  user: UserRow,
  ctx: RequestContext = {},
) {
  if (!isOversight(user.role)) {
    auditRepo.record(db, {
      actorId: user.id,
      actorRole: user.role,
      action: 'access.denied',
      resourceType: 'session',
      resourceId: sessionId,
      metadata: { attempted: 'session.assign_host' },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
    throw forbidden('Only supervisors and administrators can assign a clinician.');
  }

  const session = sessionRepo.byId(db, sessionId);
  if (!session) throw notFoundOrForbidden();

  const target = userRepo.byEmail(db, hostEmail);
  if (!target || target.role !== 'clinician') {
    throw invalid('Assign the session to a clinician on staff.');
  }

  sessionRepo.assignHost(db, sessionId, target.email);

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'session.host_assigned',
    resourceType: 'session',
    resourceId: sessionId,
    metadata: { from: session.hostEmail, to: target.email },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  return sessionRepo.byId(db, sessionId);
}
