import { randomInt } from 'node:crypto';
import type { Accounts } from '../accounts/accounts.ts';
import type { ObjectRow } from '../auth/objects.ts';
import type { Db } from '../db/db.ts';
import type { Ledger } from '../ledger/ledger.ts';
import { ApiError } from '../protocol/wire.ts';
import { randomToken, sha256Hex } from '../util/crypto.ts';
import type { Clock } from '../util/ids.ts';
import { cardValueFor, cardWeightTotal, effectiveCap, GAME, mintsPerMinute, parcelCap, splitShares, spawnInterval, type ValueMode } from './rules.ts';

export interface HeartbeatInput {
  parcelId: string;
  parcelName?: string;
  parcelOwner?: string;
  region?: string;
  area: number;
  z: number;
  /** The most cards this spawner's owner wants it to hold. Also its weight when sharing a parcel. */
  declared: number;
}

/** What the card game needs to know about frenzies. Implemented by Frenzies. */
export interface FrenzySource {
  activeFor(parcelId: string): { mult: number; valueMode: ValueMode; endsAt: number } | undefined;
  secondsToNextChange(parcelId: string): number | undefined;
}

export interface HeartbeatResult {
  cap: number;
  live: number;
  /** Seconds the spawner should leave between cards. */
  interval: number;
  /** Seconds until the spawner should report again. */
  nextHeartbeat: number;
}

export interface IssuedCard {
  token: string;
  value: number;
}

/**
 * The core loop: avatars register, spawners report in and are issued card tokens,
 * cards are collected for F$. The server decides how many cards exist and what each
 * is worth; objects only carry tokens around.
 */
export class CardGame {
  private readonly db: Db;
  private readonly ledger: Ledger;
  private readonly accounts: Accounts;
  private readonly now: Clock;
  private readonly frenzies: FrenzySource;

  constructor(db: Db, ledger: Ledger, accounts: Accounts, now: Clock, frenzies: FrenzySource) {
    this.db = db;
    this.ledger = ledger;
    this.accounts = accounts;
    this.now = now;
    this.frenzies = frenzies;
  }

  /** Registers an avatar, granting the starting balance the first time only. */
  register(avatarKey: string, displayName: string | undefined, actor: string): { created: boolean; balance: number } {
    const run = this.db.transaction(() => {
      const { account } = this.accounts.ensure(avatarKey, displayName);
      if (account.status === 'disabled') throw new ApiError(403, 'DISABLED', 'This account is disabled');
      // The account row may already exist (a merchant gets one when their vendor first syncs),
      // so "first registration" is decided by the bonus itself, which can be posted only once.
      const bonus = this.ledger.mint(avatarKey, 'FS', GAME.startingBalance, {
        kind: 'register_bonus',
        actor,
        idemKey: `register:${avatarKey}`,
      });
      return { created: !bonus.duplicate, balance: this.ledger.balance(avatarKey, 'FS') };
    });
    return run.immediate();
  }

  /** Records where a spawner is and returns how many live cards it may hold. */
  heartbeat(spawner: ObjectRow, input: HeartbeatInput): HeartbeatResult {
    const now = this.now();
    const run = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO parcels (parcel_id, name, region, owner_key, area, first_seen, last_seen)
           VALUES (@parcelId, @name, @region, @owner, @area, @now, @now)
           ON CONFLICT (parcel_id) DO UPDATE SET
             name = COALESCE(excluded.name, name),
             region = COALESCE(excluded.region, region),
             owner_key = COALESCE(excluded.owner_key, owner_key),
             area = excluded.area,
             last_seen = excluded.last_seen`,
        )
        .run({
          parcelId: input.parcelId,
          name: input.parcelName ?? null,
          region: input.region ?? null,
          owner: input.parcelOwner ?? null,
          area: Math.max(0, Math.floor(input.area)),
          now,
        });

      this.db
        .prepare(
          `INSERT INTO spawners (key_id, parcel_id, declared_share, z, last_heartbeat)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (key_id) DO UPDATE SET
             parcel_id = excluded.parcel_id, declared_share = excluded.declared_share,
             z = excluded.z, last_heartbeat = excluded.last_heartbeat`,
        )
        .run(spawner.key_id, input.parcelId, Math.max(0, Math.floor(input.declared)), input.z, now);

      this.recomputeCaps(input.parcelId);

      const row = this.db.prepare('SELECT effective_cap FROM spawners WHERE key_id = ?').get(spawner.key_id) as {
        effective_cap: number;
      };
      // Report again when a frenzy starts or ends, so the spawner picks the change up promptly.
      const toChange = this.frenzies.secondsToNextChange(input.parcelId);
      const nextHeartbeat = toChange === undefined ? GAME.heartbeatSeconds : Math.min(GAME.heartbeatSeconds, toChange + 2);
      return {
        cap: row.effective_cap,
        live: this.liveCards(spawner.key_id),
        interval: spawnInterval(this.frenzies.activeFor(input.parcelId)?.mult),
        nextHeartbeat: Math.max(30, nextHeartbeat),
      };
    });
    return run.immediate();
  }

  /**
   * Issues up to `count` card tokens to a spawner. Fewer (or none) are issued when the
   * spawner is at its cap or has been issued its allowance for the last minute.
   */
  mint(spawner: ObjectRow, count: number): IssuedCard[] {
    const now = this.now();
    const run = this.db.transaction((): IssuedCard[] => {
      const state = this.db
        .prepare('SELECT parcel_id, effective_cap, last_heartbeat FROM spawners WHERE key_id = ?')
        .get(spawner.key_id) as { parcel_id: string | null; effective_cap: number; last_heartbeat: number } | undefined;
      if (!state || state.last_heartbeat < now - GAME.spawnerStaleSeconds) {
        throw new ApiError(409, 'NO_HEARTBEAT', 'Send a heartbeat first');
      }

      // The cap may have changed since this spawner's last heartbeat (a neighbour arrived or left).
      if (state.parcel_id) this.recomputeCaps(state.parcel_id);
      const cap = (
        this.db.prepare('SELECT effective_cap FROM spawners WHERE key_id = ?').get(spawner.key_id) as {
          effective_cap: number;
        }
      ).effective_cap;

      const issuedLastMinute = (
        this.db
          .prepare('SELECT COUNT(*) AS n FROM card_tokens WHERE spawner_key_id = ? AND issued_at > ?')
          .get(spawner.key_id, now - 60) as { n: number }
      ).n;

      const frenzy = state.parcel_id ? this.frenzies.activeFor(state.parcel_id) : undefined;
      const mode: ValueMode = frenzy?.valueMode ?? 'normal';
      const room = Math.min(
        Math.min(count, GAME.maxMintBatch),
        cap - this.liveCards(spawner.key_id),
        mintsPerMinute(frenzy?.mult) - issuedLastMinute,
      );

      const insert = this.db.prepare(
        `INSERT INTO card_tokens (token_hash, spawner_key_id, parcel_id, value, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const cards: IssuedCard[] = [];
      for (let i = 0; i < room; i++) {
        const card = { token: randomToken(18), value: cardValueFor(randomInt(cardWeightTotal(mode)), mode) };
        insert.run(sha256Hex(card.token), spawner.key_id, state.parcel_id, card.value, now, now + GAME.cardTtlSeconds);
        cards.push(card);
      }
      return cards;
    });
    return run.immediate();
  }

  /**
   * Credits a card to the avatar who collected it. A token pays out once.
   * If the avatar cannot collect (not registered, disabled) the card stays collectable.
   */
  collect(token: string, avatarKey: string): { value: number; balance: number } {
    const hash = sha256Hex(token);
    const now = this.now();
    const run = this.db.transaction(() => {
      const card = this.db
        .prepare('SELECT spawner_key_id, value FROM card_tokens WHERE token_hash = ? AND collected_at IS NULL AND expires_at > ?')
        .get(hash, now) as { spawner_key_id: string; value: number } | undefined;
      if (!card) throw new ApiError(404, 'GONE', 'This card was already collected or has expired');

      const account = this.accounts.get(avatarKey);
      if (!account) throw new ApiError(404, 'NOT_REGISTERED', 'Register at an FFAP terminal to collect cards');
      if (account.status === 'disabled') throw new ApiError(403, 'DISABLED', 'This account is disabled');

      const claimed = this.db
        .prepare(
          `UPDATE card_tokens SET collected_by = ?, collected_at = ?
            WHERE token_hash = ? AND collected_at IS NULL AND expires_at > ?`,
        )
        .run(avatarKey, now, hash, now);
      if (claimed.changes !== 1) throw new ApiError(404, 'GONE', 'This card was already collected or has expired');

      this.ledger.mint(avatarKey, 'FS', card.value, {
        kind: 'card_collect',
        actor: `object:${card.spawner_key_id}`,
        refType: 'card',
        refId: hash.slice(0, 16),
        idemKey: `card:${hash}`,
      });
      return { value: card.value, balance: this.ledger.balance(avatarKey, 'FS') };
    });
    return run.immediate();
  }

  /** Cards issued to a spawner that are neither collected nor expired. */
  liveCards(spawnerKeyId: string): number {
    return (
      this.db
        .prepare(
          'SELECT COUNT(*) AS n FROM card_tokens WHERE spawner_key_id = ? AND collected_at IS NULL AND expires_at > ?',
        )
        .get(spawnerKeyId, this.now()) as { n: number }
    ).n;
  }

  /**
   * Folds cards that finished more than `retentionSeconds` ago into daily per-parcel totals
   * and deletes their rows, so the table stays small however long the game runs.
   * Returns the number of rows removed.
   */
  prune(retentionSeconds = 30 * 86400): number {
    const cutoff = this.now() - retentionSeconds;
    const run = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO parcel_daily (parcel_id, day, issued, collected, value_collected)
           SELECT COALESCE(parcel_id, ''), issued_at / 86400, COUNT(*),
                  COALESCE(SUM(collected_at IS NOT NULL), 0),
                  COALESCE(SUM(CASE WHEN collected_at IS NOT NULL THEN value END), 0)
             FROM card_tokens WHERE expires_at < ?
            GROUP BY 1, 2
           ON CONFLICT (parcel_id, day) DO UPDATE SET
             issued = issued + excluded.issued,
             collected = collected + excluded.collected,
             value_collected = value_collected + excluded.value_collected`,
        )
        .run(cutoff);
      return this.db.prepare('DELETE FROM card_tokens WHERE expires_at < ?').run(cutoff).changes;
    });
    return run.immediate();
  }

  /** Shares the parcel's cap between the spawners that are currently reporting from it. */
  private recomputeCaps(parcelId: string): void {
    const parcel = this.db.prepare('SELECT area, manual_cap FROM parcels WHERE parcel_id = ?').get(parcelId) as
      | { area: number; manual_cap: number }
      | undefined;
    if (!parcel) return;

    // Ordered by key so the leftover cards always go to the same spawners.
    const present = this.db
      .prepare(
        `SELECT s.key_id, s.declared_share, s.z
           FROM spawners s JOIN objects o ON o.key_id = s.key_id
          WHERE s.parcel_id = ? AND s.last_heartbeat >= ? AND o.status = 'active'
          ORDER BY s.key_id`,
      )
      .all(parcelId, this.now() - GAME.spawnerStaleSeconds) as Array<{ key_id: string; declared_share: number; z: number }>;

    // A frenzy multiplies the parcel's cap and what each owner declared along with it.
    const mult = this.frenzies.activeFor(parcelId)?.mult ?? 1;
    const total = parcelCap(parcel.area, present.map((s) => s.z), parcel.manual_cap, mult);
    const shares = splitShares(total, present.map((s) => s.declared_share));
    const update = this.db.prepare('UPDATE spawners SET effective_cap = ? WHERE key_id = ?');
    present.forEach((s, i) => update.run(effectiveCap(shares[i]!, s.declared_share * mult), s.key_id));
  }
}
