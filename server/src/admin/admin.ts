import type { Accounts, Account } from '../accounts/accounts.ts';
import type { ObjectAuth, ObjectRow } from '../auth/objects.ts';
import { writeAudit, type Db } from '../db/db.ts';
import type { Currency, Ledger } from '../ledger/ledger.ts';
import { ApiError } from '../protocol/wire.ts';
import type { Clock } from '../util/ids.ts';
import { GAME } from '../game/rules.ts';

export interface Dashboard {
  accounts: number;
  disabledAccounts: number;
  fsInCirculation: number;
  tokensInCirculation: number;
  objectsByKind: Array<{ kind: string; active: number; revoked: number }>;
  liveCards: number;
  collectedLastDay: { cards: number; value: number };
  integrityProblems: string[];
}

export interface AuditRow {
  id: number;
  ts: number;
  actor: string;
  action: string;
  target: string | null;
  detail: string | null;
}

export interface ParcelRow {
  parcel_id: string;
  name: string | null;
  region: string | null;
  owner_key: string | null;
  area: number;
  manual_cap: number;
  merged_into: string | null;
  last_seen: number;
  spawners: number;
}

const MAX_ADJUSTMENT = 1_000_000;

/** What the admin panel can see and do. Every change here is written to the audit table. */
export class Admin {
  private readonly db: Db;
  private readonly ledger: Ledger;
  private readonly accounts: Accounts;
  private readonly objects: ObjectAuth;
  private readonly now: Clock;

  constructor(db: Db, ledger: Ledger, accounts: Accounts, objects: ObjectAuth, now: Clock) {
    this.db = db;
    this.ledger = ledger;
    this.accounts = accounts;
    this.objects = objects;
    this.now = now;
  }

  dashboard(): Dashboard {
    const now = this.now();
    const count = (sql: string, ...params: unknown[]) => (this.db.prepare(sql).get(...params) as { n: number }).n;
    const circulation = (currency: Currency) =>
      count(
        "SELECT COALESCE(SUM(amount), 0) AS n FROM balances WHERE currency = ? AND account NOT LIKE 'sys:%'",
        currency,
      );
    const day = this.db
      .prepare(
        'SELECT COUNT(*) AS cards, COALESCE(SUM(value), 0) AS value FROM card_tokens WHERE collected_at > ?',
      )
      .get(now - 86400) as { cards: number; value: number };

    return {
      accounts: count('SELECT COUNT(*) AS n FROM accounts'),
      disabledAccounts: count("SELECT COUNT(*) AS n FROM accounts WHERE status = 'disabled'"),
      fsInCirculation: circulation('FS'),
      tokensInCirculation: circulation('TOKEN'),
      objectsByKind: this.db
        .prepare(
          `SELECT kind, SUM(status = 'active') AS active, SUM(status = 'revoked') AS revoked
             FROM objects GROUP BY kind ORDER BY kind`,
        )
        .all() as Dashboard['objectsByKind'],
      liveCards: count('SELECT COUNT(*) AS n FROM card_tokens WHERE collected_at IS NULL AND expires_at > ?', now),
      collectedLastDay: day,
      integrityProblems: this.ledger.integrityProblems(),
    };
  }

  /** Finds accounts by key or part of a name. An empty query lists the newest accounts. */
  searchAccounts(query: string, limit = 50): Array<Account & { balance: number }> {
    const q = query.trim().toLowerCase();
    const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    return this.db
      .prepare(
        `SELECT a.*, COALESCE(b.amount, 0) AS balance
           FROM accounts a LEFT JOIN balances b ON b.account = a.avatar_key AND b.currency = 'FS'
          WHERE ? = '' OR a.avatar_key = ? OR LOWER(COALESCE(a.display_name, '')) LIKE ? ESCAPE '\\'
          ORDER BY a.created_at DESC LIMIT ?`,
      )
      .all(q, q, like, limit) as Array<Account & { balance: number }>;
  }

  /** Adds (positive) or removes (negative) currency from an account. A reason is required. */
  adjust(adminKey: string, avatarKey: string, currency: Currency, delta: number, reason: string): void {
    const why = reason.trim();
    if (why.length < 3) throw new ApiError(400, 'BAD_REQUEST', 'Give a reason for the adjustment');
    if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > MAX_ADJUSTMENT) {
      throw new ApiError(400, 'BAD_REQUEST', `Amount must be a whole number between 1 and ${MAX_ADJUSTMENT}`);
    }
    const meta = { kind: 'admin_adjust', actor: `admin:${adminKey}`, memo: why.slice(0, 200) };
    this.db.transaction(() => {
      if (delta > 0) this.ledger.mint(avatarKey, currency, delta, meta);
      else this.ledger.burn(avatarKey, currency, -delta, meta);
      writeAudit(this.db, this.now(), `admin:${adminKey}`, 'balance_adjusted', avatarKey, { currency, delta, reason: why });
    })();
  }

  setAccountStatus(adminKey: string, avatarKey: string, status: Account['status']): boolean {
    const changed = this.accounts.setStatus(avatarKey, status);
    if (changed) writeAudit(this.db, this.now(), `admin:${adminKey}`, `account_${status}`, avatarKey);
    return changed;
  }

  listObjects(limit = 200): ObjectRow[] {
    return this.db
      .prepare('SELECT * FROM objects ORDER BY COALESCE(last_seen, enrolled_at) DESC LIMIT ?')
      .all(limit) as ObjectRow[];
  }

  revokeObject(adminKey: string, keyId: string): boolean {
    return this.objects.revoke(keyId, `admin:${adminKey}`);
  }

  listParcels(limit = 200): ParcelRow[] {
    return this.db
      .prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM spawners s WHERE s.parcel_id = p.parcel_id AND s.last_heartbeat >= ?) AS spawners
           FROM parcels p ORDER BY p.last_seen DESC LIMIT ?`,
      )
      .all(this.now() - GAME.spawnerStaleSeconds, limit) as ParcelRow[];
  }

  /** Sets a fixed card cap for a parcel. Zero returns it to the area-based cap. */
  setParcelCap(adminKey: string, parcelId: string, cap: number): boolean {
    if (!Number.isInteger(cap) || cap < 0 || cap > GAME.maxParcelCap) {
      throw new ApiError(400, 'BAD_REQUEST', `Cap must be between 0 and ${GAME.maxParcelCap}`);
    }
    const changed =
      this.db.prepare('UPDATE parcels SET manual_cap = ? WHERE parcel_id = ?').run(cap, parcelId).changes === 1;
    if (changed) writeAudit(this.db, this.now(), `admin:${adminKey}`, 'parcel_cap_set', parcelId, { cap });
    return changed;
  }

  /**
   * Lists a parcel under another parcel in the public directory, for a venue that spans
   * several parcels. An empty target undoes it.
   */
  setParcelMerge(adminKey: string, parcelId: string, targetId: string | null): boolean {
    if (targetId !== null) {
      const target = this.db.prepare('SELECT merged_into FROM parcels WHERE parcel_id = ?').get(targetId) as
        | { merged_into: string | null }
        | undefined;
      if (!target || targetId === parcelId || target.merged_into !== null) {
        throw new ApiError(400, 'BAD_REQUEST', 'Choose a different parcel that is not itself listed under another');
      }
    }
    const changed =
      this.db.prepare('UPDATE parcels SET merged_into = ? WHERE parcel_id = ?').run(targetId, parcelId).changes === 1;
    if (changed) writeAudit(this.db, this.now(), `admin:${adminKey}`, 'parcel_merge_set', parcelId, { into: targetId });
    return changed;
  }

  recentAudit(limit = 100): AuditRow[] {
    return this.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit) as AuditRow[];
  }
}
