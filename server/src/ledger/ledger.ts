import type { Db } from '../db/db.ts';
import { ApiError } from '../protocol/wire.ts';
import type { Clock } from '../util/ids.ts';

export type Currency = 'FS' | 'TOKEN';

/** Source of newly issued currency (cards, starting balance, grants). Goes negative. */
export const SYS_MINT = 'sys:mint';
/** Destination of destroyed currency (conversions, removals). */
export const SYS_SINK = 'sys:sink';

export interface Entry {
  account: string;
  currency: Currency;
  delta: number;
}

export interface PostInput {
  /** What happened, e.g. "card_collect", "purchase", "admin_adjust". */
  kind: string;
  /** Who caused it, e.g. "object:<key_id>", "admin:<avatar>", "system". */
  actor: string;
  entries: Entry[];
  refType?: string;
  refId?: string;
  memo?: string;
  /** If given, posting the same key twice has no further effect. */
  idemKey?: string;
}

export interface PostResult {
  txId: number;
  /** True when idemKey matched an earlier transaction and nothing was written. */
  duplicate: boolean;
}

export interface StatementLine {
  txId: number;
  ts: number;
  kind: string;
  delta: number;
  refType: string | null;
  refId: string | null;
  memo: string | null;
}

const isSystemAccount = (account: string): boolean => account.startsWith('sys:');

function isCheckViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'SQLITE_CONSTRAINT_CHECK'
  );
}

/**
 * The only code that changes balances. Every change is a ledger transaction whose
 * entries sum to zero, written together with the cached balances in one SQLite
 * transaction. A balance that would go negative aborts the whole transaction.
 */
export class Ledger {
  private readonly db: Db;
  private readonly now: Clock;

  constructor(db: Db, now: Clock) {
    this.db = db;
    this.now = now;
  }

  /** Posts a balanced set of entries. Safe to call inside an outer db.transaction(). */
  post(input: PostInput): PostResult {
    const run = this.db.transaction((): PostResult => {
      if (input.idemKey) {
        const existing = this.db
          .prepare('SELECT id FROM ledger_tx WHERE idem_key = ?')
          .get(input.idemKey) as { id: number } | undefined;
        if (existing) return { txId: existing.id, duplicate: true };
      }

      const entries = this.normalize(input.entries);

      const info = this.db
        .prepare(
          `INSERT INTO ledger_tx (ts, kind, actor, ref_type, ref_id, memo, idem_key)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.now(),
          input.kind,
          input.actor,
          input.refType ?? null,
          input.refId ?? null,
          input.memo ?? null,
          input.idemKey ?? null,
        );
      const txId = Number(info.lastInsertRowid);

      const insertEntry = this.db.prepare(
        'INSERT INTO ledger_entry (tx_id, account, currency, delta) VALUES (?, ?, ?, ?)',
      );
      // Update-then-insert rather than an upsert: SQLite checks the CHECK constraint on the
      // proposed INSERT row before it resolves the conflict, so an upsert would reject every debit.
      const updateBalance = this.db.prepare(
        'UPDATE balances SET amount = amount + ? WHERE account = ? AND currency = ?',
      );
      const insertBalance = this.db.prepare(
        'INSERT INTO balances (account, currency, amount) VALUES (?, ?, ?)',
      );

      for (const entry of entries) {
        insertEntry.run(txId, entry.account, entry.currency, entry.delta);
        try {
          const updated = updateBalance.run(entry.delta, entry.account, entry.currency);
          if (updated.changes === 0) insertBalance.run(entry.account, entry.currency, entry.delta);
        } catch (error) {
          if (isCheckViolation(error)) {
            throw new ApiError(409, 'INSUFFICIENT_FUNDS', 'Not enough balance');
          }
          throw error;
        }
      }
      return { txId, duplicate: false };
    });
    return run.immediate();
  }

  /** Moves an amount between two accounts. */
  transfer(
    from: string,
    to: string,
    currency: Currency,
    amount: number,
    meta: Omit<PostInput, 'entries'>,
  ): PostResult {
    if (from === to) throw new ApiError(400, 'BAD_REQUEST', 'Cannot transfer to the same account');
    this.requirePositive(amount);
    return this.post({
      ...meta,
      entries: [
        { account: from, currency, delta: -amount },
        { account: to, currency, delta: amount },
      ],
    });
  }

  /** Issues new currency to an account. */
  mint(to: string, currency: Currency, amount: number, meta: Omit<PostInput, 'entries'>): PostResult {
    return this.transfer(SYS_MINT, to, currency, amount, meta);
  }

  /** Destroys currency held by an account. */
  burn(from: string, currency: Currency, amount: number, meta: Omit<PostInput, 'entries'>): PostResult {
    return this.transfer(from, SYS_SINK, currency, amount, meta);
  }

  balance(account: string, currency: Currency): number {
    const row = this.db
      .prepare('SELECT amount FROM balances WHERE account = ? AND currency = ?')
      .get(account, currency) as { amount: number } | undefined;
    return row?.amount ?? 0;
  }

  /** Newest first. Pass the last txId seen as beforeTxId to page backwards. */
  statement(account: string, currency: Currency, limit = 50, beforeTxId?: number): StatementLine[] {
    return this.db
      .prepare(
        `SELECT t.id AS txId, t.ts, t.kind, e.delta, t.ref_type AS refType, t.ref_id AS refId, t.memo
           FROM ledger_entry e JOIN ledger_tx t ON t.id = e.tx_id
          WHERE e.account = ? AND e.currency = ? AND e.tx_id < ?
          ORDER BY e.tx_id DESC LIMIT ?`,
      )
      .all(account, currency, beforeTxId ?? Number.MAX_SAFE_INTEGER, Math.min(Math.max(limit, 1), 200)) as StatementLine[];
  }

  /** Returns a description of every inconsistency found. Empty means the books balance. */
  integrityProblems(): string[] {
    const problems: string[] = [];

    const unbalanced = this.db
      .prepare(
        `SELECT tx_id AS txId, currency, SUM(delta) AS total
           FROM ledger_entry GROUP BY tx_id, currency HAVING SUM(delta) != 0`,
      )
      .all() as Array<{ txId: number; currency: string; total: number }>;
    for (const row of unbalanced) {
      problems.push(`transaction ${row.txId} does not balance in ${row.currency} (off by ${row.total})`);
    }

    const sums = this.db
      .prepare('SELECT account, currency, SUM(delta) AS total FROM ledger_entry GROUP BY account, currency')
      .all() as Array<{ account: string; currency: string; total: number }>;
    const cached = this.db.prepare('SELECT account, currency, amount FROM balances').all() as Array<{
      account: string;
      currency: string;
      amount: number;
    }>;

    const expected = new Map(sums.map((r) => [`${r.account}|${r.currency}`, r.total]));
    for (const row of cached) {
      const key = `${row.account}|${row.currency}`;
      const total = expected.get(key) ?? 0;
      if (total !== row.amount) {
        problems.push(`balance of ${row.account} in ${row.currency} is ${row.amount}, ledger says ${total}`);
      }
      expected.delete(key);
    }
    for (const [key, total] of expected) {
      if (total !== 0) problems.push(`ledger has ${total} for ${key} but no balance row`);
    }

    const grand = this.db
      .prepare('SELECT currency, SUM(amount) AS total FROM balances GROUP BY currency HAVING SUM(amount) != 0')
      .all() as Array<{ currency: string; total: number }>;
    for (const row of grand) {
      problems.push(`all ${row.currency} balances sum to ${row.total}, expected 0`);
    }
    return problems;
  }

  private requirePositive(amount: number): void {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new ApiError(400, 'BAD_REQUEST', 'Amount must be a positive whole number');
    }
  }

  /** Merges entries for the same account and currency, then checks the set is valid. */
  private normalize(entries: Entry[]): Entry[] {
    const merged = new Map<string, Entry>();
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry.delta)) {
        throw new ApiError(400, 'BAD_REQUEST', 'Ledger amounts must be whole numbers');
      }
      const key = `${entry.account}|${entry.currency}`;
      const existing = merged.get(key);
      if (existing) existing.delta += entry.delta;
      else merged.set(key, { ...entry });
    }

    const result = [...merged.values()].filter((e) => e.delta !== 0);
    if (result.length === 0) throw new ApiError(400, 'BAD_REQUEST', 'Nothing to post');

    const totals = new Map<Currency, number>();
    for (const entry of result) {
      totals.set(entry.currency, (totals.get(entry.currency) ?? 0) + entry.delta);
    }
    for (const [currency, total] of totals) {
      if (total !== 0) throw new Error(`Ledger entries do not balance in ${currency} (off by ${total})`);
    }

    const accountExists = this.db.prepare('SELECT 1 FROM accounts WHERE avatar_key = ?');
    for (const entry of result) {
      if (!isSystemAccount(entry.account) && !accountExists.get(entry.account)) {
        throw new ApiError(404, 'NOT_REGISTERED', 'Account is not registered');
      }
    }

    // Apply debits first so an overdraft is caught regardless of entry order.
    return result.sort((a, b) => a.delta - b.delta);
  }
}
