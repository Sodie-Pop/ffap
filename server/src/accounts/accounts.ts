import type { Db } from '../db/db.ts';
import type { Clock } from '../util/ids.ts';

export interface Account {
  avatar_key: string;
  display_name: string | null;
  status: 'active' | 'disabled';
  created_at: number;
}

export class Accounts {
  private readonly db: Db;
  private readonly now: Clock;

  constructor(db: Db, now: Clock) {
    this.db = db;
    this.now = now;
  }

  get(avatarKey: string): Account | undefined {
    return this.db.prepare('SELECT * FROM accounts WHERE avatar_key = ?').get(avatarKey) as Account | undefined;
  }

  /** Creates the account if it does not exist. `created` tells the caller which happened. */
  ensure(avatarKey: string, displayName?: string): { account: Account; created: boolean } {
    const info = this.db
      .prepare('INSERT OR IGNORE INTO accounts (avatar_key, display_name, created_at) VALUES (?, ?, ?)')
      .run(avatarKey, displayName ?? null, this.now());
    if (info.changes === 0 && displayName) {
      this.db.prepare('UPDATE accounts SET display_name = ? WHERE avatar_key = ?').run(displayName, avatarKey);
    }
    return { account: this.get(avatarKey)!, created: info.changes === 1 };
  }

  setStatus(avatarKey: string, status: Account['status']): boolean {
    return (
      this.db.prepare('UPDATE accounts SET status = ? WHERE avatar_key = ?').run(status, avatarKey).changes === 1
    );
  }
}
