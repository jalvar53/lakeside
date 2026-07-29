import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';

/**
 * Loads .env for entry points Next.js does not bootstrap itself (seed script,
 * webhook demo, vitest). Node's built-in loader keeps this dependency-free.
 */
let envLoaded = false;

export function loadEnv(): void {
  // Guard on "have we tried", not on one variable being present: checking a
  // single key means a partially populated environment silently skips loading
  // the rest.
  if (envLoaded) return;
  envLoaded = true;
  try {
    process.loadEnvFile(resolve(process.cwd(), '.env'));
  } catch {
    try {
      process.loadEnvFile(resolve(process.cwd(), '.env.example'));
    } catch {
      // Fall through — the crypto module raises a clear error if the key is absent.
    }
  }
}

export type Db = BetterSQLite3Database<typeof schema>;

export function openDatabase(file: string): { db: Db; raw: Database.Database } {
  if (file !== ':memory:') {
    const dir = dirname(resolve(file));
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  const raw = new Database(file);

  // Foreign keys are OFF by default in SQLite. Without this, every reference in
  // the schema is decorative (ARD D2).
  raw.pragma('foreign_keys = ON');
  // WAL gives concurrent readers alongside the single writer; busy_timeout stops
  // a contended write from failing outright with SQLITE_BUSY.
  if (file !== ':memory:') raw.pragma('journal_mode = WAL');
  raw.pragma('busy_timeout = 5000');
  raw.pragma('synchronous = NORMAL');

  raw.exec(schema.DDL);
  raw.exec(schema.TRIGGERS);

  return { db: drizzle(raw, { schema }), raw };
}

export function databaseFile(): string {
  return process.env.DATABASE_FILE ?? './data/lakeside.db';
}

// Singleton for the running app. Held on globalThis so Next's dev-mode module
// reloading does not open a new handle on every edit.
const globalRef = globalThis as unknown as { __lakesideDb?: { db: Db; raw: Database.Database } };

export function getDb(): Db {
  loadEnv();
  if (!globalRef.__lakesideDb) {
    globalRef.__lakesideDb = openDatabase(databaseFile());
  }
  return globalRef.__lakesideDb.db;
}
