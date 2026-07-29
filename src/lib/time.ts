/**
 * Session times are pinned to the practice's timezone, not the viewer's.
 *
 * A supervisor reviewing from another state must see the hour the session
 * actually happened at. Rendering in the viewer's local zone silently shifts
 * every appointment, and a progress note filed against the wrong time is a
 * clinical record error, not a display quirk.
 *
 * No 'use client' directive: this module is imported by both Server Components
 * and client components. Putting formatters in a client-only module is how the
 * audit page ended up throwing at render time.
 */

export const PRACTICE_TIMEZONE = 'America/New_York';

/** Shown alongside times so the zone is never ambiguous to the reader. */
export const PRACTICE_TIMEZONE_LABEL = 'ET';

const dateTimeFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: PRACTICE_TIMEZONE,
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

const timeFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: PRACTICE_TIMEZONE,
  hour: 'numeric',
  minute: '2-digit',
});

const dayFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: PRACTICE_TIMEZONE,
  weekday: 'long',
  month: 'long',
  day: 'numeric',
});

/** Stable YYYY-MM-DD in the practice's zone, for grouping and comparison. */
const dayKeyFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: PRACTICE_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function formatDateTime(iso: string): string {
  return `${dateTimeFormat.format(new Date(iso))} ${PRACTICE_TIMEZONE_LABEL}`;
}

export function formatTime(iso: string): string {
  return timeFormat.format(new Date(iso));
}

/** Calendar day in the practice's zone — the grouping key for the board. */
export function dayKey(iso: string): string {
  return dayKeyFormat.format(new Date(iso));
}

export function formatDay(iso: string): string {
  const key = dayKey(iso);
  const today = dayKey(new Date().toISOString());
  if (key === today) return 'Today';

  // "Yesterday"/"Tomorrow" computed against the practice day, not UTC.
  const oneDay = 24 * 60 * 60 * 1000;
  if (key === dayKey(new Date(Date.now() - oneDay).toISOString())) return 'Yesterday';
  if (key === dayKey(new Date(Date.now() + oneDay).toISOString())) return 'Tomorrow';

  return dayFormat.format(new Date(iso));
}
