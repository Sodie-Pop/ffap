import type { Db } from '../db/db.ts';
import { randomToken, sha256Hex } from '../util/crypto.ts';
import type { Clock } from '../util/ids.ts';

const LOGIN_TOKEN_TTL = 5 * 60;
const SESSION_TTL = 24 * 60 * 60;

export interface Session {
  avatarKey: string;
  csrf: string;
  expiresAt: number;
  /** Admin pages are usable until this time. Zero if the admin password was never entered. */
  adminUntil: number;
}

/**
 * Portal sign-in. An enrolled object asks for a one-time link for the avatar using it;
 * opening the link and confirming starts a session. There are no passwords for players,
 * owners or merchants.
 */
export class Sessions {
  private readonly db: Db;
  private readonly now: Clock;

  constructor(db: Db, now: Clock) {
    this.db = db;
    this.now = now;
  }

  createLoginToken(avatarKey: string, issuedBy: string): { token: string; expiresAt: number } {
    const token = randomToken(24);
    const expiresAt = this.now() + LOGIN_TOKEN_TTL;
    this.db
      .prepare('INSERT INTO login_tokens (token_hash, avatar_key, issued_by, expires_at) VALUES (?, ?, ?, ?)')
      .run(sha256Hex(token), avatarKey, issuedBy, expiresAt);
    return { token, expiresAt };
  }

  /** Returns the avatar a still-valid token is for, without using it up. */
  peekLoginToken(token: string): string | undefined {
    const row = this.db
      .prepare('SELECT avatar_key FROM login_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
      .get(sha256Hex(token), this.now()) as { avatar_key: string } | undefined;
    return row?.avatar_key;
  }

  /** Uses the token up. Returns the avatar key, or undefined if it was invalid or already used. */
  consumeLoginToken(token: string): string | undefined {
    const hash = sha256Hex(token);
    const now = this.now();
    const claimed = this.db
      .prepare('UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
      .run(now, hash, now);
    if (claimed.changes !== 1) return undefined;
    const row = this.db.prepare('SELECT avatar_key FROM login_tokens WHERE token_hash = ?').get(hash) as {
      avatar_key: string;
    };
    return row.avatar_key;
  }

  create(avatarKey: string): { id: string; session: Session } {
    const id = randomToken(32);
    const now = this.now();
    const session: Session = { avatarKey, csrf: randomToken(24), expiresAt: now + SESSION_TTL, adminUntil: 0 };
    this.db
      .prepare('INSERT INTO sessions (id_hash, avatar_key, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(sha256Hex(id), avatarKey, session.csrf, now, session.expiresAt);
    return { id, session };
  }

  get(id: string | undefined): Session | undefined {
    if (!id) return undefined;
    const row = this.db
      .prepare('SELECT avatar_key, csrf, expires_at, admin_until FROM sessions WHERE id_hash = ? AND expires_at > ?')
      .get(sha256Hex(id), this.now()) as
      | { avatar_key: string; csrf: string; expires_at: number; admin_until: number }
      | undefined;
    return row && { avatarKey: row.avatar_key, csrf: row.csrf, expiresAt: row.expires_at, adminUntil: row.admin_until };
  }

  /** Marks the session as having passed the admin password check, until the given time. */
  unlockAdmin(id: string, until: number): void {
    this.db.prepare('UPDATE sessions SET admin_until = ? WHERE id_hash = ?').run(until, sha256Hex(id));
  }

  destroy(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(sha256Hex(id));
  }

  prune(): void {
    const now = this.now();
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
    this.db.prepare('DELETE FROM login_tokens WHERE expires_at < ?').run(now - 86400);
  }
}
