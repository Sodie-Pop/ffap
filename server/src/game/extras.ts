import { randomInt } from 'node:crypto';
import type { Accounts } from '../accounts/accounts.ts';
import type { ObjectRow } from '../auth/objects.ts';
import { writeAudit, type Db } from '../db/db.ts';
import type { Ledger } from '../ledger/ledger.ts';
import { ApiError } from '../protocol/wire.ts';
import { sha256Hex } from '../util/crypto.ts';
import { parseUuid, type Clock } from '../util/ids.ts';
import { sltWeekStart } from '../util/slt.ts';
import { GAME } from './rules.ts';

export interface HuntCardRow {
  key_id: string;
  owner_key: string;
  object_name: string | null;
  region: string | null;
  status: string;
  last_seen: number | null;
  label: string | null;
  value: number;
  active: number;
  expires_at: number | null;
  claims: number;
}

export interface PackBatch {
  batch: string;
  tokens: number;
  total: number;
  claimed: number;
  created_at: number;
}

const WEEK_SECONDS = 7 * 86400;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function newPackCode(): string {
  let code = '';
  for (let i = 0; i < 16; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code.match(/.{4}/g)!.join('-');
}

/** The smaller game features: the weekly allotment, hunt cards, and token packs. */
export class Extras {
  private readonly db: Db;
  private readonly ledger: Ledger;
  private readonly accounts: Accounts;
  private readonly now: Clock;

  constructor(db: Db, ledger: Ledger, accounts: Accounts, now: Clock) {
    this.db = db;
    this.ledger = ledger;
    this.accounts = accounts;
    this.now = now;
  }

  private requirePlayer(avatarKey: string): void {
    const account = this.accounts.get(avatarKey);
    if (!account) throw new ApiError(404, 'NOT_REGISTERED', 'Register at an FFAP terminal first');
    if (account.status === 'disabled') throw new ApiError(403, 'DISABLED', 'This account is disabled');
  }

  // --- Weekly allotment -------------------------------------------------------------

  /**
   * Pays the weekly allotment if this avatar has not had it since Monday 00:00 SLT.
   * `claimed` is false when they already had it; `nextIn` is the seconds until the next week.
   */
  claimAllotment(avatarKey: string, actor: string): { claimed: boolean; amount: number; balance: number; nextIn: number } {
    this.requirePlayer(avatarKey);
    const weekStart = sltWeekStart(this.now());
    const result = this.ledger.mint(avatarKey, 'FS', GAME.weeklyAllotment, {
      kind: 'allotment',
      actor,
      // One per avatar per week, however many terminals are asked or how often.
      idemKey: `allotment:${avatarKey}:${weekStart}`,
    });
    return {
      claimed: !result.duplicate,
      amount: GAME.weeklyAllotment,
      balance: this.ledger.balance(avatarKey, 'FS'),
      nextIn: sltWeekStart(weekStart + WEEK_SECONDS + 3 * 3600) - this.now(),
    };
  }

  // --- Hunt cards -------------------------------------------------------------------

  /** Credits a hunt card to an avatar. Each avatar gets each card once. */
  collectHuntCard(card: ObjectRow, avatarKey: string): { value: number; balance: number } {
    const now = this.now();
    const run = this.db.transaction(() => {
      const config = this.db.prepare('SELECT value, active, expires_at FROM hunt_cards WHERE key_id = ?').get(card.key_id) as
        | { value: number; active: number; expires_at: number | null }
        | undefined;
      if (!config || config.value < 1 || !config.active || (config.expires_at !== null && config.expires_at <= now)) {
        throw new ApiError(409, 'NOT_ACTIVE', 'This card is not giving out F$ right now');
      }
      this.requirePlayer(avatarKey);

      const claimed = this.db
        .prepare('INSERT OR IGNORE INTO hunt_claims (key_id, avatar_key, ts, value) VALUES (?, ?, ?, ?)')
        .run(card.key_id, avatarKey, now, config.value);
      if (claimed.changes !== 1) throw new ApiError(409, 'ALREADY_COLLECTED', 'You have already collected this card');

      this.ledger.mint(avatarKey, 'FS', config.value, {
        kind: 'hunt_card',
        actor: `object:${card.key_id}`,
        refType: 'hunt_card',
        refId: card.key_id,
        idemKey: `hunt:${card.key_id}:${avatarKey}`,
      });
      return { value: config.value, balance: this.ledger.balance(avatarKey, 'FS') };
    });
    return run.immediate();
  }

  listHuntCards(): HuntCardRow[] {
    return this.db
      .prepare(
        `SELECT o.key_id, o.owner_key, o.object_name, o.region, o.status, o.last_seen,
                h.label, COALESCE(h.value, 0) AS value, COALESCE(h.active, 1) AS active, h.expires_at,
                (SELECT COUNT(*) FROM hunt_claims c WHERE c.key_id = o.key_id) AS claims
           FROM objects o LEFT JOIN hunt_cards h ON h.key_id = o.key_id
          WHERE o.kind = 'huntcard' ORDER BY o.enrolled_at DESC`,
      )
      .all() as HuntCardRow[];
  }

  /** Sets what a hunt card pays and until when. A value of 0 switches it off. */
  configureHuntCard(
    adminKey: string,
    keyId: string,
    settings: { label: string; value: number; active: boolean; expiresAt: number | null },
  ): boolean {
    if (!Number.isInteger(settings.value) || settings.value < 0 || settings.value > GAME.maxHuntValue) {
      throw new ApiError(400, 'BAD_REQUEST', `Value must be between 0 and ${GAME.maxHuntValue}`);
    }
    const object = this.db.prepare("SELECT 1 FROM objects WHERE key_id = ? AND kind = 'huntcard'").get(keyId);
    if (!object) return false;
    const label = settings.label.trim().slice(0, 63) || null;
    this.db
      .prepare(
        `INSERT INTO hunt_cards (key_id, label, value, active, expires_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key_id) DO UPDATE SET
           label = excluded.label, value = excluded.value, active = excluded.active, expires_at = excluded.expires_at`,
      )
      .run(keyId, label, settings.value, settings.active ? 1 : 0, settings.expiresAt);
    writeAudit(this.db, this.now(), `admin:${adminKey}`, 'hunt_card_configured', keyId, { ...settings, label });
    return true;
  }

  // --- Token packs ------------------------------------------------------------------

  /** Creates one-time pack codes. The codes are returned once and never stored. */
  generatePacks(adminKey: string, count: number, tokens: number, batch: string): string[] {
    if (!Number.isInteger(count) || count < 1 || count > 200) throw new ApiError(400, 'BAD_REQUEST', 'Make 1 to 200 packs at a time');
    if (!Number.isInteger(tokens) || tokens < 1 || tokens > 100) throw new ApiError(400, 'BAD_REQUEST', 'A pack holds 1 to 100 tokens');
    const name = batch.trim().slice(0, 40);
    if (name.length === 0) throw new ApiError(400, 'BAD_REQUEST', 'Give the batch a name');

    const now = this.now();
    const insert = this.db.prepare(
      'INSERT INTO token_packs (code_hash, tokens, batch, created_at, created_by) VALUES (?, ?, ?, ?, ?)',
    );
    const run = this.db.transaction(() => {
      const codes: string[] = [];
      for (let i = 0; i < count; i++) {
        const code = newPackCode();
        insert.run(sha256Hex(normalizeCode(code)), tokens, name, now, adminKey);
        codes.push(code);
      }
      writeAudit(this.db, now, `admin:${adminKey}`, 'token_packs_generated', name, { count, tokens });
      return codes;
    });
    return run.immediate();
  }

  /** What a pack code is worth and whether it has been used. Lets a pack check a typed code. */
  checkPack(code: string): { tokens: number; claimed: boolean } {
    const row = this.db.prepare('SELECT tokens, claimed_at FROM token_packs WHERE code_hash = ?').get(sha256Hex(normalizeCode(code))) as
      | { tokens: number; claimed_at: number | null }
      | undefined;
    if (!row) throw new ApiError(404, 'NO_PACK', 'That is not a pack code');
    return { tokens: row.tokens, claimed: row.claimed_at !== null };
  }

  /** Credits a pack's tokens to an avatar. A code works once. */
  claimPack(code: string, avatarKey: string): { tokens: number; balance: number } {
    const hash = sha256Hex(normalizeCode(code));
    if (!parseUuid(avatarKey)) throw new ApiError(400, 'BAD_REQUEST', 'Bad avatar key');
    const run = this.db.transaction(() => {
      const claimed = this.db
        .prepare('UPDATE token_packs SET claimed_by = ?, claimed_at = ? WHERE code_hash = ? AND claimed_at IS NULL')
        .run(avatarKey, this.now(), hash);
      if (claimed.changes !== 1) throw new ApiError(404, 'GONE', 'This pack was already claimed or is not valid');
      const { tokens } = this.db.prepare('SELECT tokens FROM token_packs WHERE code_hash = ?').get(hash) as { tokens: number };
      // The buyer may be a parcel owner who never registered as a player.
      this.accounts.ensure(avatarKey);
      this.ledger.mint(avatarKey, 'TOKEN', tokens, {
        kind: 'token_pack',
        actor: `avatar:${avatarKey}`,
        refType: 'token_pack',
        refId: hash.slice(0, 16),
        idemKey: `pack:${hash}`,
      });
      return { tokens, balance: this.ledger.balance(avatarKey, 'TOKEN') };
    });
    return run.immediate();
  }

  packBatches(): PackBatch[] {
    return this.db
      .prepare(
        `SELECT batch, MIN(tokens) AS tokens, COUNT(*) AS total, COUNT(claimed_at) AS claimed, MIN(created_at) AS created_at
           FROM token_packs GROUP BY batch ORDER BY created_at DESC`,
      )
      .all() as PackBatch[];
  }

  // --- Cutover ----------------------------------------------------------------------

  /**
   * Brings balances over from the old system. Each avatar is imported at most once, and an
   * imported avatar does not also get the starting balance when they next use a terminal.
   */
  importBalances(rows: Array<{ avatarKey: string; balance: number }>): { imported: number; skipped: number; total: number } {
    let imported = 0;
    let skipped = 0;
    let total = 0;
    const run = this.db.transaction(() => {
      for (const row of rows) {
        const key = parseUuid(row.avatarKey);
        if (!key || !Number.isSafeInteger(row.balance) || row.balance < 1) {
          skipped++;
          continue;
        }
        this.accounts.ensure(key);
        // Shares the registration key on purpose: this takes the place of the welcome bonus.
        const result = this.ledger.mint(key, 'FS', row.balance, {
          kind: 'opening_balance',
          actor: 'system',
          memo: 'Carried over from the previous FFAP',
          idemKey: `register:${key}`,
        });
        if (result.duplicate) {
          skipped++;
        } else {
          imported++;
          total += row.balance;
        }
      }
    });
    run.immediate();
    return { imported, skipped, total };
  }
}
