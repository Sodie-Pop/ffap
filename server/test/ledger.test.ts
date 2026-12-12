import { beforeEach, describe, expect, it } from 'vitest';
import { SYS_MINT, SYS_SINK } from '../src/ledger/ledger.ts';
import { ApiError } from '../src/protocol/wire.ts';
import { ALICE, BOB, CAROL, createWorld, type TestWorld } from './helpers.ts';

const meta = { kind: 'test', actor: 'test' };

function expectApiError(run: () => unknown, code: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ApiError);
  expect((caught as ApiError).code).toBe(code);
}

describe('ledger', () => {
  let world: TestWorld;
  const txCount = () => (world.db.prepare('SELECT COUNT(*) AS n FROM ledger_tx').get() as { n: number }).n;

  beforeEach(() => {
    world = createWorld();
    world.deps.accounts.ensure(ALICE, 'Alice');
    world.deps.accounts.ensure(BOB, 'Bob');
  });

  it('mints to an account and keeps the books balanced', () => {
    world.deps.ledger.mint(ALICE, 'FS', 100, meta);
    expect(world.deps.ledger.balance(ALICE, 'FS')).toBe(100);
    expect(world.deps.ledger.balance(SYS_MINT, 'FS')).toBe(-100);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('transfers between accounts', () => {
    world.deps.ledger.mint(ALICE, 'FS', 100, meta);
    world.deps.ledger.transfer(ALICE, BOB, 'FS', 30, meta);
    expect(world.deps.ledger.balance(ALICE, 'FS')).toBe(70);
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(30);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('refuses an overdraft and writes nothing', () => {
    world.deps.ledger.mint(ALICE, 'FS', 10, meta);
    const before = txCount();
    expectApiError(() => world.deps.ledger.transfer(ALICE, BOB, 'FS', 11, meta), 'INSUFFICIENT_FUNDS');
    expect(txCount()).toBe(before);
    expect(world.deps.ledger.balance(ALICE, 'FS')).toBe(10);
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(0);
  });

  it('refuses a debit from an account that has never held a balance', () => {
    expectApiError(() => world.deps.ledger.transfer(ALICE, BOB, 'FS', 1, meta), 'INSUFFICIENT_FUNDS');
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('lets the same balance be spent only once', () => {
    world.deps.ledger.mint(ALICE, 'FS', 50, meta);
    world.deps.ledger.transfer(ALICE, BOB, 'FS', 50, meta);
    expectApiError(() => world.deps.ledger.transfer(ALICE, BOB, 'FS', 50, meta), 'INSUFFICIENT_FUNDS');
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(50);
  });

  it('keeps currencies separate', () => {
    world.deps.ledger.mint(ALICE, 'TOKEN', 3, meta);
    expect(world.deps.ledger.balance(ALICE, 'FS')).toBe(0);
    expectApiError(() => world.deps.ledger.burn(ALICE, 'FS', 1, meta), 'INSUFFICIENT_FUNDS');
    world.deps.ledger.burn(ALICE, 'TOKEN', 2, meta);
    expect(world.deps.ledger.balance(ALICE, 'TOKEN')).toBe(1);
    expect(world.deps.ledger.balance(SYS_SINK, 'TOKEN')).toBe(2);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('refuses accounts that are not registered', () => {
    expectApiError(() => world.deps.ledger.mint(CAROL, 'FS', 5, meta), 'NOT_REGISTERED');
    expect(txCount()).toBe(0);
  });

  it('refuses zero, negative and fractional amounts', () => {
    for (const amount of [0, -5, 1.5, Number.NaN]) {
      expectApiError(() => world.deps.ledger.mint(ALICE, 'FS', amount, meta), 'BAD_REQUEST');
    }
  });

  it('refuses entries that do not sum to zero', () => {
    expect(() =>
      world.deps.ledger.post({ ...meta, entries: [{ account: ALICE, currency: 'FS', delta: 5 }] }),
    ).toThrow(/do not balance/);
    expect(txCount()).toBe(0);
  });

  it('applies an idempotency key only once', () => {
    const first = world.deps.ledger.mint(ALICE, 'FS', 25, { ...meta, idemKey: 'card:1' });
    const second = world.deps.ledger.mint(ALICE, 'FS', 25, { ...meta, idemKey: 'card:1' });
    expect(first.duplicate).toBe(false);
    expect(second).toEqual({ txId: first.txId, duplicate: true });
    expect(world.deps.ledger.balance(ALICE, 'FS')).toBe(25);
  });

  it('is append-only', () => {
    world.deps.ledger.mint(ALICE, 'FS', 5, meta);
    expect(() => world.db.prepare('UPDATE ledger_entry SET delta = 500').run()).toThrow(/append-only/);
    expect(() => world.db.prepare('DELETE FROM ledger_entry').run()).toThrow(/append-only/);
    expect(() => world.db.prepare("UPDATE ledger_tx SET kind = 'x'").run()).toThrow(/append-only/);
    expect(() => world.db.prepare('DELETE FROM ledger_tx').run()).toThrow(/append-only/);
  });

  it('rolls back with an enclosing transaction', () => {
    const outer = world.db.transaction(() => {
      world.deps.ledger.mint(ALICE, 'FS', 40, meta);
      throw new Error('later step failed');
    });
    expect(() => outer()).toThrow('later step failed');
    expect(world.deps.ledger.balance(ALICE, 'FS')).toBe(0);
    expect(txCount()).toBe(0);
  });

  it('keeps earlier work when a nested post fails and the caller handles it', () => {
    world.deps.ledger.mint(ALICE, 'FS', 10, meta);
    world.db.transaction(() => {
      world.deps.ledger.transfer(ALICE, BOB, 'FS', 4, meta);
      expectApiError(() => world.deps.ledger.transfer(ALICE, BOB, 'FS', 100, meta), 'INSUFFICIENT_FUNDS');
    })();
    expect(world.deps.ledger.balance(ALICE, 'FS')).toBe(6);
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(4);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('reports a balance that was changed outside the ledger', () => {
    world.deps.ledger.mint(ALICE, 'FS', 10, meta);
    world.db.prepare("UPDATE balances SET amount = 9999 WHERE account = ? AND currency = 'FS'").run(ALICE);
    const problems = world.deps.ledger.integrityProblems();
    expect(problems.some((p) => p.includes(ALICE))).toBe(true);
    expect(problems.some((p) => p.includes('sum to'))).toBe(true);
  });

  it('lists a statement newest first and pages backwards', () => {
    world.deps.ledger.mint(ALICE, 'FS', 10, { ...meta, kind: 'first' });
    world.deps.ledger.mint(ALICE, 'FS', 20, { ...meta, kind: 'second' });
    world.deps.ledger.transfer(ALICE, BOB, 'FS', 5, { ...meta, kind: 'third' });

    const all = world.deps.ledger.statement(ALICE, 'FS');
    expect(all.map((line) => [line.kind, line.delta])).toEqual([
      ['third', -5],
      ['second', 20],
      ['first', 10],
    ]);
    const older = world.deps.ledger.statement(ALICE, 'FS', 10, all[0]!.txId);
    expect(older.map((line) => line.kind)).toEqual(['second', 'first']);
  });

  it('stays balanced after many mixed operations', () => {
    world.deps.accounts.ensure(CAROL);
    world.deps.ledger.mint(ALICE, 'FS', 1000, meta);
    const accounts = [ALICE, BOB, CAROL];
    let seed = 42;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let i = 0; i < 500; i++) {
      const from = accounts[next(3)]!;
      const to = accounts[next(3)]!;
      try {
        world.deps.ledger.transfer(from, to, 'FS', 1 + next(120), meta);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
      }
    }
    const total = accounts.reduce((sum, a) => sum + world.deps.ledger.balance(a, 'FS'), 0);
    expect(total).toBe(1000);
    for (const account of accounts) expect(world.deps.ledger.balance(account, 'FS')).toBeGreaterThanOrEqual(0);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });
});
