import { argon2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config.ts';
import type { Db } from '../db/db.ts';
import type { Clock } from '../util/ids.ts';

const SETTING = 'admin_password';
const MIN_PASSWORD_LENGTH = 12;
const MAX_FAILURES = 5;
const LOCKOUT_SECONDS = 15 * 60;
/** How long admin pages stay unlocked after the password is entered. */
export const ADMIN_UNLOCK_SECONDS = 60 * 60;

// OWASP-recommended argon2id cost: 64 MiB, 3 passes.
const COST = { memory: 65536, passes: 3, parallelism: 4, tagLength: 32 };

function hashPassword(password: string, salt: Buffer): Buffer {
  return argon2Sync('argon2id', { message: password, nonce: salt, ...COST });
}

/**
 * Admin access needs both: a session for an avatar on the allowlist (signed in with an
 * in-world link like anyone else) and the admin password, which unlocks the admin pages
 * for an hour. Neither alone is enough.
 */
export class AdminAuth {
  private readonly db: Db;
  private readonly config: Config;
  private readonly now: Clock;
  private readonly failures = new Map<string, { count: number; lockedUntil: number }>();

  constructor(db: Db, config: Config, now: Clock) {
    this.db = db;
    this.config = config;
    this.now = now;
  }

  isAdminAvatar(avatarKey: string): boolean {
    return this.config.adminAvatars.has(avatarKey);
  }

  hasPassword(): boolean {
    return this.db.prepare('SELECT 1 FROM settings WHERE key = ?').get(SETTING) !== undefined;
  }

  setPassword(password: string): void {
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Admin password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    const salt = randomBytes(16);
    const value = `argon2id$${salt.toString('base64')}$${hashPassword(password, salt).toString('base64')}`;
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(SETTING, value);
  }

  /** Checks the password for one admin avatar. Repeated failures lock that avatar out for a while. */
  checkPassword(avatarKey: string, password: string): 'ok' | 'wrong' | 'locked' {
    const now = this.now();
    const record = this.failures.get(avatarKey);
    if (record && record.lockedUntil > now) return 'locked';

    const stored = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING) as
      | { value: string }
      | undefined;
    const [scheme, saltB64, hashB64] = (stored?.value ?? '').split('$');
    let matches = false;
    if (scheme === 'argon2id' && saltB64 && hashB64) {
      const expected = Buffer.from(hashB64, 'base64');
      const actual = hashPassword(password, Buffer.from(saltB64, 'base64'));
      matches = expected.length === actual.length && timingSafeEqual(expected, actual);
    }

    if (matches) {
      this.failures.delete(avatarKey);
      return 'ok';
    }
    const count = (record?.count ?? 0) + 1;
    this.failures.set(avatarKey, {
      count: count >= MAX_FAILURES ? 0 : count,
      lockedUntil: count >= MAX_FAILURES ? now + LOCKOUT_SECONDS : 0,
    });
    return 'wrong';
  }
}
