import { randomInt } from 'node:crypto';
import type { Config } from '../config.ts';
import { writeAudit, type Db } from '../db/db.ts';
import { ApiError } from '../protocol/wire.ts';
import { hmacBase64, randomToken, safeEqual, sha256Hex } from '../util/crypto.ts';
import { parseUuid, type Clock } from '../util/ids.ts';

export const OBJECT_KINDS = ['terminal', 'spawner', 'vendor', 'seller', 'huntcard'] as const;
export type ObjectKind = (typeof OBJECT_KINDS)[number];

export interface ObjectRow {
  key_id: string;
  kind: ObjectKind;
  secret: string;
  owner_key: string;
  object_key: string;
  object_name: string | null;
  region: string | null;
  status: 'active' | 'pending' | 'revoked';
  build: string;
  enrolled_at: number;
  last_seen: number | null;
}

/** The X-SecondLife-* headers a simulator adds. Hints only: anyone can send them. */
export interface SlHeaders {
  shard?: string;
  objectKey?: string;
  ownerKey?: string;
  objectName?: string;
  region?: string;
}

/** Allowed clock difference between an object and the server, in seconds. */
export const TIMESTAMP_WINDOW = 120;
const ENROLLMENT_CODE_TTL = 15 * 60;
const AUTH_SCHEME = 'v1';

// No I, O, 0 or 1, so a code read aloud or typed into a text box is unambiguous.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** The exact string an object signs for a request. LSL builds the same string. */
export function signingString(method: string, path: string, ts: string, nonce: string, body: string): string {
  return [method.toUpperCase(), path, ts, nonce, body].join('\n');
}

/** The exact string an object signs with its build secret to enroll. */
export function enrollProofString(
  code: string,
  kind: string,
  objectKey: string,
  ownerKey: string,
  ts: string,
): string {
  return ['enroll', code, kind, objectKey, ownerKey, ts].join('\n');
}

function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function newCode(): string {
  let code = '';
  for (let i = 0; i < 8; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export interface EnrollInput {
  code: string;
  kind: ObjectKind;
  build: string;
  objectKey: string;
  ownerKey: string;
  ts: string;
  proof: string;
  sl: SlHeaders;
}

export interface VerifyInput {
  authHeader: string | undefined;
  method: string;
  path: string;
  body: string;
  sl: SlHeaders;
}

/**
 * Identity of in-world objects.
 *
 * An object enrolls once with a one-time code (proves which avatar it belongs to) and a
 * proof made with the build secret (proves it runs a released script). It receives its own
 * secret and signs every later request with it. Nothing an object holds is shared with
 * another object, so one leaked key is revoked without touching the rest.
 */
export class ObjectAuth {
  private readonly db: Db;
  private readonly config: Config;
  private readonly now: Clock;

  constructor(db: Db, config: Config, now: Clock) {
    this.db = db;
    this.config = config;
    this.now = now;
  }

  /** Issues a one-time enrollment code for an avatar's object of the given kind. */
  issueCode(kind: ObjectKind, avatarKey: string, issuedBy: string): { code: string; expiresAt: number } {
    const code = newCode();
    const expiresAt = this.now() + ENROLLMENT_CODE_TTL;
    this.db
      .prepare(
        `INSERT INTO enrollment_codes (code_hash, kind, avatar_key, issued_by, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sha256Hex(normalizeCode(code)), kind, avatarKey, issuedBy, expiresAt);
    writeAudit(this.db, this.now(), issuedBy, 'enrollment_code_issued', avatarKey, { kind });
    return { code, expiresAt };
  }

  enroll(input: EnrollInput): { keyId: string; secret: string } {
    const buildSecret = this.config.buildSecrets.get(input.build);
    if (!buildSecret) throw new ApiError(403, 'BAD_BUILD', 'This script version can no longer enroll');

    this.requireFresh(input.ts);
    this.requireSlMatch(input.sl, input.objectKey, input.ownerKey);

    const expected = hmacBase64(
      buildSecret,
      enrollProofString(input.code, input.kind, input.objectKey, input.ownerKey, input.ts),
    );
    if (!safeEqual(expected, input.proof)) throw new ApiError(403, 'BAD_PROOF', 'Enrollment proof is invalid');

    const now = this.now();
    const run = this.db.transaction(() => {
      // Claim the code in one statement so two enrollments cannot both use it.
      const keyId = randomToken(9);
      const claimed = this.db
        .prepare(
          `UPDATE enrollment_codes SET used_at = ?, used_by_key_id = ?
            WHERE code_hash = ? AND kind = ? AND avatar_key = ?
              AND used_at IS NULL AND expires_at > ?`,
        )
        .run(now, keyId, sha256Hex(normalizeCode(input.code)), input.kind, input.ownerKey, now);
      if (claimed.changes !== 1) {
        throw new ApiError(403, 'BAD_CODE', 'Enrollment code is wrong, expired or already used');
      }

      const secret = randomToken(32);
      this.db
        .prepare(
          `INSERT INTO objects (key_id, kind, secret, owner_key, object_key, object_name, region, build, enrolled_at, last_seen)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          keyId,
          input.kind,
          secret,
          input.ownerKey,
          input.objectKey,
          input.sl.objectName ?? null,
          input.sl.region ?? null,
          input.build,
          now,
          now,
        );
      writeAudit(this.db, now, `object:${keyId}`, 'object_enrolled', input.ownerKey, {
        kind: input.kind,
        build: input.build,
      });
      return { keyId, secret };
    });
    return run.immediate();
  }

  /** Checks the signature on a request and returns the object that sent it. */
  verify(input: VerifyInput): ObjectRow {
    const parts = (input.authHeader ?? '').trim().split(/\s+/);
    if (parts.length !== 5 || parts[0] !== AUTH_SCHEME) {
      throw new ApiError(401, 'UNSIGNED', 'Missing or malformed X-FFAP-Auth header');
    }
    const [, keyId, ts, nonce, signature] = parts as [string, string, string, string, string];
    if (nonce.length < 16 || nonce.length > 64) throw new ApiError(401, 'UNSIGNED', 'Bad nonce');

    const object = this.get(keyId);
    // Same answer for an unknown key and a bad signature, so key ids cannot be probed.
    const expected = hmacBase64(
      object?.secret ?? 'unknown-key-placeholder',
      signingString(input.method, input.path, ts, nonce, input.body),
    );
    if (!object || !safeEqual(expected, signature)) {
      throw new ApiError(401, 'BAD_SIGNATURE', 'Signature is invalid');
    }
    if (object.status === 'revoked') throw new ApiError(403, 'REVOKED', 'This object has been revoked');

    this.requireFresh(ts);

    const slObjectKey = parseUuid(input.sl.objectKey);
    const slOwnerKey = parseUuid(input.sl.ownerKey);
    if (this.config.requireSlHeaders) {
      if (input.sl.shard !== 'Production' || !slObjectKey || !slOwnerKey) {
        throw new ApiError(403, 'NOT_SECOND_LIFE', 'Request did not come from a Second Life object');
      }
    }
    if (slOwnerKey && slOwnerKey !== object.owner_key) {
      throw new ApiError(403, 'OWNER_CHANGED', 'This object changed owner and must enroll again');
    }

    const now = this.now();
    const fresh = this.db
      .prepare('INSERT OR IGNORE INTO request_nonces (key_id, nonce, ts) VALUES (?, ?, ?)')
      .run(keyId, nonce, now);
    if (fresh.changes !== 1) throw new ApiError(401, 'REPLAY', 'Request was already received');

    // A re-rezzed object gets a new key from the simulator; follow it.
    const objectKey = slObjectKey ?? object.object_key;
    this.db
      .prepare(
        `UPDATE objects SET last_seen = ?, object_key = ?,
                object_name = COALESCE(?, object_name), region = COALESCE(?, region)
          WHERE key_id = ?`,
      )
      .run(now, objectKey, input.sl.objectName ?? null, input.sl.region ?? null, keyId);

    return { ...object, object_key: objectKey, last_seen: now };
  }

  get(keyId: string): ObjectRow | undefined {
    return this.db.prepare('SELECT * FROM objects WHERE key_id = ?').get(keyId) as ObjectRow | undefined;
  }

  revoke(keyId: string, actor: string): boolean {
    const changed =
      this.db.prepare("UPDATE objects SET status = 'revoked' WHERE key_id = ?").run(keyId).changes === 1;
    if (changed) writeAudit(this.db, this.now(), actor, 'object_revoked', keyId);
    return changed;
  }

  /** Removes replay records and enrollment codes that can no longer matter. */
  prune(): void {
    const now = this.now();
    this.db.prepare('DELETE FROM request_nonces WHERE ts < ?').run(now - TIMESTAMP_WINDOW * 2);
    this.db.prepare('DELETE FROM enrollment_codes WHERE expires_at < ?').run(now - 86400);
  }

  private requireFresh(ts: string): void {
    if (!/^\d{9,11}$/.test(ts) || Math.abs(this.now() - Number(ts)) > TIMESTAMP_WINDOW) {
      throw new ApiError(401, 'STALE', 'Request timestamp is outside the allowed window');
    }
  }

  private requireSlMatch(sl: SlHeaders, objectKey: string, ownerKey: string): void {
    const slObjectKey = parseUuid(sl.objectKey);
    const slOwnerKey = parseUuid(sl.ownerKey);
    if (this.config.requireSlHeaders && (sl.shard !== 'Production' || !slObjectKey || !slOwnerKey)) {
      throw new ApiError(403, 'NOT_SECOND_LIFE', 'Request did not come from a Second Life object');
    }
    if ((slObjectKey && slObjectKey !== objectKey) || (slOwnerKey && slOwnerKey !== ownerKey)) {
      throw new ApiError(403, 'KEY_MISMATCH', 'Object or owner key does not match the request headers');
    }
  }
}
