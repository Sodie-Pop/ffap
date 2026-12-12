import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { migrations } from './migrations.ts';

export type Db = Database.Database;

/** Opens the database. Pass ":memory:" for tests. */
export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

/**
 * Applies any migrations that have not run yet. Returns the names applied.
 * `upTo` stops after that migration id; tests use it to build an older database.
 */
export function migrate(db: Db, upTo = Number.MAX_SAFE_INTEGER): string[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    ) STRICT;
  `);

  const applied = new Set(
    (db.prepare('SELECT id FROM schema_migrations').all() as Array<{ id: number }>).map((r) => r.id),
  );
  const record = db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)');
  const ran: string[] = [];

  for (const migration of [...migrations].sort((a, b) => a.id - b.id)) {
    if (applied.has(migration.id) || migration.id > upTo) continue;
    const apply = db.transaction(() => {
      db.exec(migration.sql);
      if (migration.rebuildsTables) {
        const broken = db.pragma('foreign_key_check') as unknown[];
        if (broken.length > 0) throw new Error(`migration ${migration.id} left ${broken.length} broken reference(s)`);
      }
      record.run(migration.id, migration.name, Math.floor(Date.now() / 1000));
    });
    if (migration.rebuildsTables) {
      // SQLite's documented way to recreate a referenced table: the setting cannot change inside a transaction.
      db.pragma('foreign_keys = OFF');
      try {
        apply();
      } finally {
        db.pragma('foreign_keys = ON');
      }
    } else {
      apply();
    }
    ran.push(`${String(migration.id).padStart(3, '0')}_${migration.name}`);
  }
  return ran;
}

export function writeAudit(
  db: Db,
  now: number,
  actor: string,
  action: string,
  target?: string,
  detail?: Record<string, unknown>,
): void {
  db.prepare('INSERT INTO audit (ts, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
    now,
    actor,
    action,
    target ?? null,
    detail ? JSON.stringify(detail) : null,
  );
}
