import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAllDrafts,
  clearDraft,
  DRAFT_MAX_AGE_MS,
  purgeExpiredDrafts,
  readDraft,
  saveDraft,
} from '@/lib/drafts';

/**
 * Local draft recovery is the only place this application writes clinical
 * narrative to the device (ARD §10). These assertions are the bounds on that
 * exposure, so they are worth more than the feature itself.
 */

class MemoryStorage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  clear() {
    this.map.clear();
  }
  /** Test-only view of what actually sits on disk. */
  raw() {
    return [...this.map.entries()];
  }
}

let storage: MemoryStorage;

const ALICE = '11111111-0000-4000-8000-000000000001';
const BOB = '11111111-0000-4000-8000-000000000002';
const NOTE = '33333333-0000-4000-8000-000000000017';

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('window', { localStorage: storage });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('local draft recovery', () => {
  it('round-trips a draft for the user who wrote it', () => {
    saveDraft(ALICE, NOTE, 'S: Patient reports improved sleep.');
    expect(readDraft(ALICE, NOTE)).toBe('S: Patient reports improved sleep.');
  });

  describe('drafts never cross users on a shared workstation', () => {
    it('does not return one clinician\'s draft to another', () => {
      saveDraft(ALICE, NOTE, 'S: Alice was mid-sentence.');

      // Bob is a supervisor opening the very same note on the same machine.
      expect(readDraft(BOB, NOTE)).toBeNull();
      expect(readDraft(ALICE, NOTE)).toBe('S: Alice was mid-sentence.');
    });

    it('puts the user id in the key, not merely in the value', () => {
      saveDraft(ALICE, NOTE, 'S: sensitive');
      const key = storage.raw()[0]?.[0] ?? '';
      // Scoping enforced by construction: a later refactor that drops a check
      // still cannot read across users.
      expect(key).toContain(ALICE);
      expect(key).toContain(NOTE);
    });

    it('keeps two users\' drafts for the same note independent', () => {
      saveDraft(ALICE, NOTE, 'Alice text');
      saveDraft(BOB, NOTE, 'Bob text');
      expect(readDraft(ALICE, NOTE)).toBe('Alice text');
      expect(readDraft(BOB, NOTE)).toBe('Bob text');
      expect(storage.length).toBe(2);
    });
  });

  describe('clearing', () => {
    it('removes a single draft on a successful save', () => {
      saveDraft(ALICE, NOTE, 'text');
      clearDraft(ALICE, NOTE);
      expect(readDraft(ALICE, NOTE)).toBeNull();
      expect(storage.length).toBe(0);
    });

    it('removes every user\'s drafts on sign-out', () => {
      saveDraft(ALICE, NOTE, 'Alice text');
      saveDraft(BOB, NOTE, 'Bob text');
      saveDraft(ALICE, 'another-note', 'more text');
      expect(storage.length).toBe(3);

      clearAllDrafts();

      // Sign-out clears the device, not just the current user: whoever is
      // leaving may not be who signed in.
      expect(storage.length).toBe(0);
    });

    it('leaves unrelated localStorage keys alone', () => {
      storage.setItem('some-other-app:setting', 'keep me');
      saveDraft(ALICE, NOTE, 'text');
      clearAllDrafts();
      expect(storage.getItem('some-other-app:setting')).toBe('keep me');
    });
  });

  describe('age cap — for the browser that is never signed out of', () => {
    it('refuses to return a draft past the cap, and deletes it', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-07-28T09:00:00Z'));
      saveDraft(ALICE, NOTE, 'S: stale narrative');

      vi.setSystemTime(new Date('2026-07-28T09:00:00Z').getTime() + DRAFT_MAX_AGE_MS + 1000);

      expect(readDraft(ALICE, NOTE)).toBeNull();
      // Not just hidden — actually gone from the device.
      expect(storage.length).toBe(0);
    });

    it('still returns a draft inside the cap', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-07-28T09:00:00Z'));
      saveDraft(ALICE, NOTE, 'S: recent narrative');

      vi.setSystemTime(new Date('2026-07-28T09:00:00Z').getTime() + DRAFT_MAX_AGE_MS - 1000);
      expect(readDraft(ALICE, NOTE)).toBe('S: recent narrative');
    });

    it('purges expired drafts on app load without touching fresh ones', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-07-28T00:00:00Z'));
      saveDraft(ALICE, NOTE, 'old');

      vi.setSystemTime(new Date('2026-07-28T23:00:00Z'));
      saveDraft(BOB, NOTE, 'fresh');

      expect(purgeExpiredDrafts()).toBe(1);
      expect(readDraft(BOB, NOTE)).toBe('fresh');
      expect(storage.length).toBe(1);
    });

    it('treats an undated or corrupt entry as stale rather than keeping it', () => {
      storage.setItem('lakeside:draft:someone:some-note', 'not json at all');
      storage.setItem('lakeside:draft:someone:other-note', JSON.stringify({ content: 'no date' }));

      expect(purgeExpiredDrafts()).toBe(2);
      expect(storage.length).toBe(0);
    });
  });

  describe('resilience', () => {
    it('never throws when storage is unavailable', () => {
      vi.stubGlobal('window', {
        localStorage: {
          get length(): number {
            throw new Error('SecurityError: storage disabled');
          },
          getItem() {
            throw new Error('SecurityError');
          },
          setItem() {
            throw new Error('QuotaExceededError');
          },
          removeItem() {
            throw new Error('SecurityError');
          },
          key() {
            throw new Error('SecurityError');
          },
        },
      });

      // Private browsing and full quota are real; losing recovery is
      // acceptable, breaking the editor is not.
      expect(() => saveDraft(ALICE, NOTE, 'text')).not.toThrow();
      expect(readDraft(ALICE, NOTE)).toBeNull();
      expect(() => clearDraft(ALICE, NOTE)).not.toThrow();
      expect(() => clearAllDrafts()).not.toThrow();
      expect(() => purgeExpiredDrafts()).not.toThrow();
    });
  });
});
