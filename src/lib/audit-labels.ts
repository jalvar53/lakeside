/**
 * Plain-English rendering of audit events.
 *
 * The audit log is read by practice administrators, who are not engineers.
 * §164.308(a)(1)(ii)(D) expects someone to actually review system activity — a
 * screen full of `session.host_assigned` and raw JSON does not get reviewed, it
 * gets ignored, and a control nobody can use is not a control.
 *
 * The raw action code is kept alongside the label rather than discarded: an
 * audit trail is also evidence, and an engineer answering a question about a
 * specific event needs the exact identifier.
 */

export type Tone = 'neutral' | 'denied' | 'read' | 'clinical';

interface ActionMeta {
  label: string;
  tone: Tone;
}

const ACTIONS: Record<string, ActionMeta> = {
  // Access
  'auth.login': { label: 'Signed in', tone: 'neutral' },
  'auth.logout': { label: 'Signed out', tone: 'neutral' },
  'auth.login_failed': { label: 'Failed sign-in attempt', tone: 'denied' },
  'access.denied': { label: 'Access denied', tone: 'denied' },

  // Reading patient data
  'note.read': { label: 'Opened a note', tone: 'read' },
  'board.viewed': { label: 'Viewed the session board', tone: 'read' },
  'audit.viewed': { label: 'Viewed the audit log', tone: 'read' },
  'appointments.inbox_viewed': { label: 'Viewed the appointment inbox', tone: 'read' },

  // Clinical record
  'note.updated': { label: 'Edited note content', tone: 'clinical' },
  'note.submit': { label: 'Marked ready for review', tone: 'clinical' },
  'note.finalize': { label: 'Finalized the note', tone: 'clinical' },
  'note.return': { label: 'Returned for revision', tone: 'clinical' },
  'note.addendum_added': { label: 'Added an addendum', tone: 'clinical' },

  // Scheduling and operations
  'session.host_assigned': { label: 'Assigned a clinician', tone: 'neutral' },
  'appointment.linked': { label: 'Linked appointment to a session', tone: 'neutral' },
  'appointment.session_created': { label: 'Created a session from an appointment', tone: 'neutral' },
  'appointment.dismissed': { label: 'Dismissed an appointment', tone: 'neutral' },

  // Scheduling vendor
  'webhook.rejected': { label: 'Rejected an unsigned scheduling event', tone: 'denied' },
  'webhook.retried': { label: 'Retried a scheduling event', tone: 'neutral' },
  'webhook.unmatched': { label: 'Scheduling event matched no session', tone: 'neutral' },
  'webhook.discarded_stale': { label: 'Ignored an out-of-date scheduling event', tone: 'neutral' },
  'webhook.session_updated': { label: 'Session updated by the scheduling system', tone: 'neutral' },
  'webhook.session_cancelled': { label: 'Session cancelled by the scheduling system', tone: 'neutral' },
  'webhook.cancel_blocked': { label: 'Blocked a cancellation — note already finalized', tone: 'denied' },

  'system.seed': { label: 'Database seeded', tone: 'neutral' },
};

export function actionLabel(action: string): string {
  return ACTIONS[action]?.label ?? action;
}

export function actionTone(action: string): Tone {
  return ACTIONS[action]?.tone ?? 'neutral';
}

export function isDeniedAction(action: string): boolean {
  return actionTone(action) === 'denied';
}

const RESOURCES: Record<string, string> = {
  note: 'Progress note',
  session: 'Session',
  session_board: 'Session board',
  appointment: 'Appointment',
  webhook_event: 'Scheduling event',
  audit: 'Audit log',
  auth: 'Sign-in',
  system: 'System',
};

export function resourceLabel(type: string): string {
  return RESOURCES[type] ?? type;
}

const STATUSES: Record<string, string> = {
  draft: 'Draft',
  ready: 'Ready for review',
  finalized: 'Finalized',
};

const status = (value: unknown): string =>
  typeof value === 'string' ? (STATUSES[value] ?? value) : String(value);

/** What the attempt was, for a denial. */
const ATTEMPTS: Record<string, string> = {
  'note.update': 'edit a note',
  'note.read': 'open a note',
  'note.addendum': 'add an addendum',
  'audit.search': 'read the audit log',
  'appointments.inbox': 'open the appointment inbox',
  'appointments.link': 'link an appointment',
  'appointments.dismiss': 'dismiss an appointment',
  'appointments.create_session': 'create a session from an appointment',
  'session.assign_host': 'assign a clinician',
  'webhook.retry': 'retry a scheduling event',
};

/**
 * One sentence describing what happened, built from the event's metadata.
 * Returns null when there is nothing useful to add beyond the action label —
 * better an empty cell than noise.
 */
export function describeDetail(
  action: string,
  metadata: Record<string, unknown> | null,
): string | null {
  if (!metadata) return null;
  const m = metadata;

  if (action === 'access.denied') {
    const attempted = typeof m.attempted === 'string' ? m.attempted : null;
    const base = attempted ? (ATTEMPTS[attempted] ?? attempted.replace(/[._]/g, ' ')) : null;
    return base ? `Tried to ${base}` : null;
  }

  if (action === 'auth.login_failed') {
    return m.reason === 'unknown_email' ? 'No account with that email' : 'Incorrect password';
  }

  if (action === 'session.host_assigned' && typeof m.to === 'string') {
    // `from` is null for the common case — a session that had no clinician at
    // all — so this cannot rely on the generic from/to branch below.
    return `${typeof m.from === 'string' && m.from ? m.from : 'Unassigned'} → ${m.to}`;
  }

  if (typeof m.from === 'string' && typeof m.to === 'string') {
    // Host reassignment carries emails; note transitions carry statuses.
    const isTransition = action.startsWith('note.');
    const detail = isTransition
      ? `${status(m.from)} → ${status(m.to)}`
      : `${m.from || 'Unassigned'} → ${m.to}`;
    return typeof m.reason === 'string' && m.reason ? `${detail} — “${m.reason}”` : detail;
  }

  if (action === 'note.updated' && typeof m.toVersion === 'number') {
    const chars = typeof m.length === 'number' ? `, ${m.length.toLocaleString()} characters` : '';
    return `Version ${m.fromVersion} → ${m.toVersion}${chars}`;
  }

  if (action === 'note.read' && typeof m.status === 'string') {
    return status(m.status);
  }

  if (action === 'board.viewed') {
    const n = typeof m.resultCount === 'number' ? m.resultCount : null;
    const scope = m.scope === 'practice' ? 'the whole practice' : 'their own caseload';
    return n === null ? null : `${n} ${n === 1 ? 'session' : 'sessions'} across ${scope}`;
  }

  if (action === 'audit.viewed' && typeof m.resultCount === 'number') {
    return `${m.resultCount} entries`;
  }

  if (action === 'appointment.dismissed' && typeof m.reason === 'string') {
    return `“${m.reason}”`;
  }

  if (action === 'note.addendum_added' && typeof m.length === 'number') {
    return `${m.length.toLocaleString()} characters appended`;
  }

  if (action === 'webhook.cancel_blocked' && typeof m.externalApptId === 'string') {
    return `${m.externalApptId} — the session already had a finalized note`;
  }

  if (action === 'webhook.rejected' && typeof m.reason === 'string') {
    const reasons: Record<string, string> = {
      mismatch: 'Signature did not match',
      stale: 'Timestamp too old — possible replay',
      missing: 'No signature provided',
      malformed: 'Malformed signature header',
    };
    return reasons[m.reason] ?? m.reason;
  }

  if (typeof m.externalApptId === 'string') return m.externalApptId;
  if (action === 'system.seed' && typeof m.notes === 'number') {
    return `${m.users} users, ${m.sessions} sessions, ${m.notes} notes`;
  }

  return null;
}
