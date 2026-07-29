/**
 * Local recovery for unsaved note content.
 *
 * This is the one place the application writes clinical narrative to the
 * device, so the rules live here rather than scattered across components.
 *
 * Why it exists at all: a server-side draft cannot help when the network is
 * down, which is precisely the case it needs to cover — the clinician typing
 * between sessions on a phone with one bar. Removing it would trade a real
 * data-loss risk for a smaller exposure risk.
 *
 * What bounds the exposure:
 *   1. Keyed by user AND note, so one clinician never inherits another's text
 *      on a shared workstation.
 *   2. Cleared on every successful save — the window is one failed save long.
 *   3. Cleared on sign-out, including the idle timeout.
 *   4. Age-capped and purged on app load, so a browser closed without signing
 *      out does not leave narrative sitting there indefinitely.
 *
 * What remains, honestly: the text is written to disk unencrypted, and between
 * a crash and the next app load it persists. Documented in NOTES.md.
 */

const PREFIX = 'lakeside:draft:';

/** A draft older than this is assumed abandoned and is discarded unread. */
export const DRAFT_MAX_AGE_MS = 12 * 60 * 60 * 1000;

interface StoredDraft {
  content: string;
  savedAt: number;
}

/**
 * User id is part of the key, not just the value. Reading someone else's draft
 * should be impossible by construction rather than prevented by a check that a
 * later refactor can drop.
 */
function key(userId: string, noteId: string): string {
  return `${PREFIX}${userId}:${noteId}`;
}

export function saveDraft(userId: string, noteId: string, content: string): void {
  try {
    const payload: StoredDraft = { content, savedAt: Date.now() };
    window.localStorage.setItem(key(userId, noteId), JSON.stringify(payload));
  } catch {
    // Private mode, quota exceeded, storage disabled. Recovery is best-effort
    // and must never break the editor.
  }
}

export function readDraft(userId: string, noteId: string): string | null {
  try {
    const raw = window.localStorage.getItem(key(userId, noteId));
    if (!raw) return null;

    const parsed = JSON.parse(raw) as Partial<StoredDraft>;
    if (typeof parsed.content !== 'string' || typeof parsed.savedAt !== 'number') {
      window.localStorage.removeItem(key(userId, noteId));
      return null;
    }
    if (Date.now() - parsed.savedAt > DRAFT_MAX_AGE_MS) {
      window.localStorage.removeItem(key(userId, noteId));
      return null;
    }
    return parsed.content;
  } catch {
    return null;
  }
}

export function clearDraft(userId: string, noteId: string): void {
  try {
    window.localStorage.removeItem(key(userId, noteId));
  } catch {
    /* best effort */
  }
}

/** Every draft for every user on this device. Called on sign-out. */
export function clearAllDrafts(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k?.startsWith(PREFIX)) keys.push(k);
    }
    for (const k of keys) window.localStorage.removeItem(k);
  } catch {
    /* best effort */
  }
}

/**
 * Drops anything past the age cap. Runs on app load so that a browser closed
 * without signing out still gets cleaned up on next use, rather than waiting
 * for a sign-out that may never come.
 */
export function purgeExpiredDrafts(now = Date.now()): number {
  let removed = 0;
  try {
    const stale: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (!k?.startsWith(PREFIX)) continue;
      try {
        const parsed = JSON.parse(window.localStorage.getItem(k) ?? '{}') as Partial<StoredDraft>;
        // Anything unparseable or undated is treated as stale rather than kept.
        if (typeof parsed.savedAt !== 'number' || now - parsed.savedAt > DRAFT_MAX_AGE_MS) {
          stale.push(k);
        }
      } catch {
        stale.push(k);
      }
    }
    for (const k of stale) {
      window.localStorage.removeItem(k);
      removed += 1;
    }
  } catch {
    /* best effort */
  }
  return removed;
}
