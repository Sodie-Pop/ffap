import type { Accounts } from '../accounts/accounts.ts';
import type { ObjectRow } from '../auth/objects.ts';
import type { Db } from '../db/db.ts';
import { FRENZY, frenzyCost, GAME, VALUE_MODES, type ValueMode } from '../game/rules.ts';
import { SYS_MINT, SYS_SINK, type Ledger } from '../ledger/ledger.ts';
import { ApiError } from '../protocol/wire.ts';
import type { Clock } from '../util/ids.ts';

/** How recently an avatar's spawner must have reported from a parcel for them to manage it. */
const MANAGE_WINDOW_SECONDS = 7 * 86400;

const SLURL = /^https:\/\/maps\.secondlife\.com\/secondlife\/[A-Za-z0-9%+._~-]+(\/\d{1,4}){0,3}\/?$/;

export interface ActiveFrenzy {
  id: number;
  mult: number;
  valueMode: ValueMode;
  endsAt: number;
}

export interface FrenzyRow {
  id: number;
  parcel_id: string;
  booked_by: string;
  starts_at: number;
  ends_at: number;
  mult: number;
  value_mode: ValueMode;
  tokens: number;
  status: 'booked' | 'cancelled';
}

export interface ManagedParcel {
  parcel_id: string;
  name: string | null;
  region: string | null;
  area: number;
  public_slurl: string | null;
}

export interface BookInput {
  parcelId: string;
  mult: number;
  durationMinutes: number;
  valueMode: ValueMode;
  /** Unix time to start, or undefined to start now. */
  startsAt?: number;
}

export interface DirectoryEntry {
  parcel_id: string;
  name: string | null;
  region: string | null;
  public_slurl: string | null;
  cap: number;
  active: FrenzyRow | undefined;
  next: FrenzyRow | undefined;
}

/**
 * Frenzies and the tokens that pay for them.
 *
 * A parcel is managed by whoever owns a spawner that has recently reported from it.
 * That is checked against enrolled objects, not against anything the browser sends.
 */
export class Frenzies {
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

  // --- Who manages what ---------------------------------------------------------

  parcelsOf(avatarKey: string): ManagedParcel[] {
    return this.db
      .prepare(
        `SELECT DISTINCT p.parcel_id, p.name, p.region, p.area, p.public_slurl
           FROM parcels p JOIN spawners s ON s.parcel_id = p.parcel_id JOIN objects o ON o.key_id = s.key_id
          WHERE o.owner_key = ? AND o.status = 'active' AND s.last_heartbeat >= ?
          ORDER BY p.name`,
      )
      .all(avatarKey, this.now() - MANAGE_WINDOW_SECONDS) as ManagedParcel[];
  }

  manages(avatarKey: string, parcelId: string): boolean {
    return this.parcelsOf(avatarKey).some((p) => p.parcel_id === parcelId);
  }

  private requireManager(avatarKey: string, parcelId: string): void {
    if (!this.manages(avatarKey, parcelId)) {
      throw new ApiError(403, 'NOT_YOUR_PARCEL', 'You need a working spawner on that parcel to manage it');
    }
  }

  // --- Tokens ---------------------------------------------------------------------

  /** Trades F$ for frenzy tokens at the fixed rate, in one ledger transaction. */
  convert(avatarKey: string, tokens: number): void {
    if (!Number.isSafeInteger(tokens) || tokens < 1 || tokens > 1000) {
      throw new ApiError(400, 'BAD_REQUEST', 'Choose a whole number of tokens from 1 to 1000');
    }
    const cost = tokens * FRENZY.fsPerToken;
    this.ledger.post({
      kind: 'token_convert',
      actor: `avatar:${avatarKey}`,
      memo: `${tokens} token(s) for ${cost} F$`,
      entries: [
        { account: avatarKey, currency: 'FS', delta: -cost },
        { account: SYS_SINK, currency: 'FS', delta: cost },
        { account: SYS_MINT, currency: 'TOKEN', delta: -tokens },
        { account: avatarKey, currency: 'TOKEN', delta: tokens },
      ],
    });
  }

  /**
   * Credits tokens bought for L$ at a token seller. The L$ must be an exact multiple of the
   * token price. Reporting the same ref again credits nothing more. Returns [tokens, balance].
   */
  creditLindenSale(seller: ObjectRow, buyerKey: string, lindens: number, ref: string): { tokens: number; balance: number } {
    if (!Number.isSafeInteger(lindens) || lindens < FRENZY.lindenPerToken || lindens % FRENZY.lindenPerToken !== 0) {
      throw new ApiError(400, 'BAD_AMOUNT', `Tokens cost L$${FRENZY.lindenPerToken} each. Pay a multiple of that.`);
    }
    const tokens = lindens / FRENZY.lindenPerToken;
    const run = this.db.transaction(() => {
      const earlier = this.db.prepare('SELECT buyer_key, tokens FROM token_sales WHERE ref = ?').get(ref) as
        | { buyer_key: string; tokens: number }
        | undefined;
      if (earlier) {
        if (earlier.buyer_key !== buyerKey) throw new ApiError(409, 'REF_REUSED', 'Sale reference was already used');
        return { tokens: earlier.tokens, balance: this.ledger.balance(buyerKey, 'TOKEN') };
      }
      // A parcel owner need not be a registered player to hold tokens.
      this.accounts.ensure(buyerKey);
      this.db
        .prepare('INSERT INTO token_sales (ref, ts, seller_key_id, buyer_key, lindens, tokens) VALUES (?, ?, ?, ?, ?, ?)')
        .run(ref, this.now(), seller.key_id, buyerKey, lindens, tokens);
      this.ledger.mint(buyerKey, 'TOKEN', tokens, {
        kind: 'token_purchase',
        actor: `object:${seller.key_id}`,
        refType: 'token_sale',
        refId: ref,
        memo: `L$${lindens}`,
        idemKey: `token_sale:${ref}`,
      });
      return { tokens, balance: this.ledger.balance(buyerKey, 'TOKEN') };
    });
    return run.immediate();
  }

  // --- Booking --------------------------------------------------------------------

  /** Books a frenzy and takes the tokens for it. Returns the frenzy id. */
  book(avatarKey: string, input: BookInput): number {
    const { mult, durationMinutes, valueMode } = input;
    if (!Number.isInteger(mult) || mult < FRENZY.minMult || mult > FRENZY.maxMult) {
      throw new ApiError(400, 'BAD_REQUEST', `Rate must be a whole number from ${FRENZY.minMult} to ${FRENZY.maxMult}`);
    }
    if (
      !Number.isInteger(durationMinutes) ||
      durationMinutes < FRENZY.minDuration ||
      durationMinutes > FRENZY.maxDuration ||
      durationMinutes % FRENZY.durationStep !== 0
    ) {
      throw new ApiError(400, 'BAD_REQUEST', `Length must be ${FRENZY.minDuration} to ${FRENZY.maxDuration} minutes in steps of ${FRENZY.durationStep}`);
    }
    if (!VALUE_MODES.includes(valueMode)) throw new ApiError(400, 'BAD_REQUEST', 'Unknown card value mode');

    const tokens = frenzyCost(mult, durationMinutes, valueMode);
    if (tokens < 1) throw new ApiError(400, 'NOTHING_TO_BOOK', 'Choose a higher rate or better card values');

    const now = this.now();
    const startsAt = input.startsAt ?? now;
    if (input.startsAt !== undefined) {
      if (!Number.isSafeInteger(startsAt) || startsAt < now + FRENZY.minLeadSeconds) {
        throw new ApiError(400, 'TOO_SOON', 'A booked frenzy must start at least five minutes from now');
      }
      if (startsAt > now + FRENZY.maxAheadSeconds) throw new ApiError(400, 'TOO_FAR', 'A frenzy can be booked up to 30 days ahead');
    }
    const endsAt = startsAt + durationMinutes * 60;

    const run = this.db.transaction((): number => {
      this.requireManager(avatarKey, input.parcelId);

      const clash = this.db
        .prepare("SELECT 1 FROM frenzies WHERE parcel_id = ? AND status = 'booked' AND starts_at < ? AND ends_at > ?")
        .get(input.parcelId, endsAt, startsAt);
      if (clash) throw new ApiError(409, 'OVERLAP', 'That parcel already has a frenzy in that time');

      const info = this.db
        .prepare(
          `INSERT INTO frenzies (parcel_id, booked_by, starts_at, ends_at, mult, value_mode, tokens, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.parcelId, avatarKey, startsAt, endsAt, mult, valueMode, tokens, now);
      const id = Number(info.lastInsertRowid);

      this.ledger.burn(avatarKey, 'TOKEN', tokens, {
        kind: 'frenzy',
        actor: `avatar:${avatarKey}`,
        refType: 'frenzy',
        refId: String(id),
        idemKey: `frenzy:${id}`,
      });
      return id;
    });
    return run.immediate();
  }

  /**
   * Cancels a frenzy. One that has not started is refunded in full. One that is running
   * stops, with no refund. Returns the tokens refunded.
   */
  cancel(avatarKey: string, id: number): number {
    const now = this.now();
    const run = this.db.transaction((): number => {
      const frenzy = this.db.prepare('SELECT * FROM frenzies WHERE id = ?').get(id) as FrenzyRow | undefined;
      if (!frenzy) throw new ApiError(404, 'NO_FRENZY', 'No such frenzy');
      // The booker can always cancel their own; so can anyone who manages the parcel now.
      if (frenzy.booked_by !== avatarKey) this.requireManager(avatarKey, frenzy.parcel_id);
      if (frenzy.ends_at <= now) throw new ApiError(409, 'ALREADY_OVER', 'That frenzy has already finished');

      const claimed = this.db
        .prepare("UPDATE frenzies SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'booked'")
        .run(now, id);
      if (claimed.changes !== 1) throw new ApiError(409, 'ALREADY_CANCELLED', 'That frenzy was already cancelled');

      if (frenzy.starts_at <= now) return 0;
      // The refund goes to whoever paid, whoever pressed cancel.
      this.ledger.transfer(SYS_SINK, frenzy.booked_by, 'TOKEN', frenzy.tokens, {
        kind: 'frenzy_refund',
        actor: `avatar:${avatarKey}`,
        refType: 'frenzy',
        refId: String(id),
        idemKey: `frenzy_refund:${id}`,
      });
      return frenzy.tokens;
    });
    return run.immediate();
  }

  // --- What the game asks -----------------------------------------------------------

  /** The frenzy running on a parcel right now, if any. */
  activeFor(parcelId: string): ActiveFrenzy | undefined {
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT id, mult, value_mode AS valueMode, ends_at AS endsAt FROM frenzies
          WHERE parcel_id = ? AND status = 'booked' AND starts_at <= ? AND ends_at > ? LIMIT 1`,
      )
      .get(parcelId, now, now) as ActiveFrenzy | undefined;
    return row;
  }

  /** Seconds until the next frenzy starts or ends on a parcel, or undefined if none is booked. */
  secondsToNextChange(parcelId: string): number | undefined {
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT MIN(CASE WHEN starts_at > ? THEN starts_at ELSE ends_at END) AS t FROM frenzies
          WHERE parcel_id = ? AND status = 'booked' AND ends_at > ?`,
      )
      .get(now, parcelId, now) as { t: number | null };
    return row.t === null ? undefined : row.t - now;
  }

  // --- Lists ------------------------------------------------------------------------

  /** Running and upcoming frenzies first, then the most recent finished or cancelled ones. */
  listFor(parcelIds: string[], limit = 30): FrenzyRow[] {
    if (parcelIds.length === 0) return [];
    const marks = parcelIds.map(() => '?').join(', ');
    return this.db
      .prepare(
        `SELECT * FROM frenzies WHERE parcel_id IN (${marks})
          ORDER BY (status = 'booked' AND ends_at > ?) DESC, starts_at DESC LIMIT ?`,
      )
      .all(...parcelIds, this.now(), limit) as FrenzyRow[];
  }

  /** Sets the map link shown for a parcel in the public directory. Empty clears it. */
  setSlurl(avatarKey: string, parcelId: string, url: string): void {
    this.requireManager(avatarKey, parcelId);
    const value = url.trim();
    if (value !== '' && (value.length > 255 || !SLURL.test(value))) {
      throw new ApiError(400, 'BAD_SLURL', 'Use a map link that starts with https://maps.secondlife.com/secondlife/');
    }
    this.db.prepare('UPDATE parcels SET public_slurl = ? WHERE parcel_id = ?').run(value === '' ? null : value, parcelId);
  }

  /**
   * Parcels with a spawner reporting now, for the public directory. A parcel merged into
   * another is listed under that one. Parcels in a frenzy come first.
   */
  directory(): DirectoryEntry[] {
    const now = this.now();
    const rows = this.db
      .prepare(
        `SELECT COALESCE(p.merged_into, p.parcel_id) AS listing, p.parcel_id, SUM(s.effective_cap) AS cap
           FROM parcels p JOIN spawners s ON s.parcel_id = p.parcel_id JOIN objects o ON o.key_id = s.key_id
          WHERE s.last_heartbeat >= ? AND o.status = 'active'
          GROUP BY p.parcel_id`,
      )
      .all(now - GAME.spawnerStaleSeconds) as Array<{ listing: string; parcel_id: string; cap: number }>;

    const listings = new Map<string, { members: string[]; cap: number }>();
    for (const row of rows) {
      const entry = listings.get(row.listing) ?? { members: [], cap: 0 };
      entry.members.push(row.parcel_id);
      entry.cap += row.cap;
      listings.set(row.listing, entry);
    }

    const parcel = this.db.prepare('SELECT parcel_id, name, region, public_slurl FROM parcels WHERE parcel_id = ?');
    const entries: DirectoryEntry[] = [];
    for (const [listing, { members, cap }] of listings) {
      const info = parcel.get(listing) as Pick<DirectoryEntry, 'parcel_id' | 'name' | 'region' | 'public_slurl'> | undefined;
      if (!info) continue;
      const booked = this.listFor(members, 50).filter((f) => f.status === 'booked' && f.ends_at > now);
      entries.push({
        ...info,
        cap,
        active: booked.find((f) => f.starts_at <= now),
        next: booked.filter((f) => f.starts_at > now).sort((a, b) => a.starts_at - b.starts_at)[0],
      });
    }
    return entries.sort(
      (a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)) || (a.name ?? '').localeCompare(b.name ?? ''),
    );
  }
}
