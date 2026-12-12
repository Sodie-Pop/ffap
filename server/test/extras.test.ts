import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate, openDb } from '../src/db/db.ts';
import { GAME } from '../src/game/rules.ts';
import { ApiError } from '../src/protocol/wire.ts';
import { sltWeekStart } from '../src/util/slt.ts';
import { ALICE, BASE_URL, BOB, CAROL, createWorld, type TestWorld } from './helpers.ts';
import { enrolledObject, type FakeObject, type Reply } from './lsl-client.ts';

const START = GAME.startingBalance;
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL };

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
  return 'OK';
}

/** An unsigned request the way a script without a key sends it. */
async function unsigned(world: TestWorld, path: string, fields: Record<string, string>): Promise<Reply> {
  const response = await world.app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-SecondLife-Shard': 'Production' },
    body: new URLSearchParams(fields).toString(),
  });
  const raw = await response.text();
  const parts = raw.split('|');
  return { status: response.status, raw, ok: parts[0] === 'OK', fields: parts.slice(1) };
}

describe('schema upgrade', () => {
  it('rebuilds the objects table without losing rows or breaking references', () => {
    const db = openDb(':memory:');
    migrate(db, 5);
    db.prepare(
      `INSERT INTO objects (key_id, kind, secret, owner_key, object_key, build, enrolled_at) VALUES ('k1', 'spawner', 's', ?, ?, 'b', 1)`,
    ).run(ALICE, randomUUID());
    db.prepare("INSERT INTO parcels (parcel_id, first_seen, last_seen) VALUES ('p1', 1, 1)").run();
    db.prepare("INSERT INTO spawners (key_id, parcel_id, last_heartbeat) VALUES ('k1', 'p1', 1)").run();
    expect(() =>
      db.prepare("INSERT INTO objects (key_id, kind, secret, owner_key, object_key, build, enrolled_at) VALUES ('k2', 'huntcard', 's', 'o', 'x', 'b', 1)").run(),
    ).toThrow(/CHECK/);

    expect(migrate(db)).toEqual(['006_hunt_cards_and_packs']);

    expect(db.prepare("SELECT kind, owner_key FROM objects WHERE key_id = 'k1'").get()).toEqual({ kind: 'spawner', owner_key: ALICE });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    db.prepare("INSERT INTO objects (key_id, kind, secret, owner_key, object_key, build, enrolled_at) VALUES ('k2', 'huntcard', 's', 'o', 'x', 'b', 1)").run();
    // References to objects are still enforced after the rebuild.
    expect(() => db.prepare("INSERT INTO spawners (key_id, last_heartbeat) VALUES ('nobody', 1)").run()).toThrow(/FOREIGN KEY/);
    expect(migrate(db)).toEqual([]);
  });
});

describe('weekly allotment', () => {
  let world: TestWorld;
  let terminal: FakeObject;
  const claim = (avatar: string) => terminal.post('/v1/terminal/claim', { avatar });

  beforeEach(async () => {
    world = createWorld();
    terminal = await enrolledObject(world, 'terminal', ALICE);
    world.deps.cards.register(BOB, 'Bob', 'test');
  });

  it('pays once a week, with the amount set by the server', async () => {
    const first = await terminal.post('/v1/terminal/claim', { avatar: BOB, amount: 999999 });
    expect(first.fields.slice(0, 3)).toEqual(['1', String(GAME.weeklyAllotment), String(START + GAME.weeklyAllotment)]);

    const again = await claim(BOB);
    expect(again.fields.slice(0, 3)).toEqual(['0', String(GAME.weeklyAllotment), String(START + GAME.weeklyAllotment)]);
    expect(world.deps.ledger.statement(BOB, 'FS')[0]).toMatchObject({ kind: 'allotment', delta: GAME.weeklyAllotment });
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('pays again after Monday midnight SLT, and not a second before', async () => {
    const reply = await claim(BOB);
    const nextIn = Number(reply.fields[3]);
    expect(nextIn).toBeGreaterThan(0);
    expect(nextIn).toBeLessThanOrEqual(7 * 86400);

    world.advance(nextIn - 1);
    expect((await claim(BOB)).fields[0]).toBe('0');
    world.advance(1);
    expect((await claim(BOB)).fields[0]).toBe('1');
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(START + 2 * GAME.weeklyAllotment);
  });

  it('starts the week on Monday at midnight Pacific time', () => {
    // Wednesday 2026-12-09 12:00 SLT is 20:00 UTC; that week began Monday 2026-12-07 00:00 SLT (08:00 UTC).
    expect(sltWeekStart(Date.UTC(2026, 11, 9, 20, 0) / 1000)).toBe(Date.UTC(2026, 11, 7, 8, 0) / 1000);
    // Sunday 23:59 SLT still belongs to the week that began the Monday before.
    expect(sltWeekStart(Date.UTC(2026, 11, 14, 7, 59) / 1000)).toBe(Date.UTC(2026, 11, 7, 8, 0) / 1000);
    expect(sltWeekStart(Date.UTC(2026, 11, 14, 8, 0) / 1000)).toBe(Date.UTC(2026, 11, 14, 8, 0) / 1000);
    // In summer SLT is seven hours behind UTC.
    expect(sltWeekStart(Date.UTC(2026, 6, 8, 12, 0) / 1000)).toBe(Date.UTC(2026, 6, 6, 7, 0) / 1000);
  });

  it('is refused to unregistered and disabled avatars, and to objects that are not terminals', async () => {
    expect((await claim(CAROL)).fields[0]).toBe('NOT_REGISTERED');
    world.deps.accounts.setStatus(BOB, 'disabled');
    expect((await claim(BOB)).fields[0]).toBe('DISABLED');
    const vendor = await enrolledObject(world, 'vendor', ALICE);
    expect((await vendor.post('/v1/terminal/claim', { avatar: BOB })).fields[0]).toBe('WRONG_KIND');
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(START);
  });

  it('refreshes the name on record when a terminal reports a new one', async () => {
    await terminal.post('/v1/terminal/balance', { avatar: BOB, name: 'Bob Renamed' });
    expect(world.deps.accounts.get(BOB)!.display_name).toBe('Bob Renamed');
    await terminal.post('/v1/terminal/balance', { avatar: CAROL, name: 'Carol' });
    expect(world.deps.accounts.get(CAROL)).toBeUndefined();
  });
});

describe('hunt cards', () => {
  let world: TestWorld;
  let card: FakeObject;
  const collect = (avatar: string) => card.post('/v1/hunt/collect', { avatar });
  const configure = (settings: Partial<{ label: string; value: number; active: boolean; expiresAt: number | null }> = {}) =>
    world.deps.extras.configureHuntCard(ALICE, card.keyId, { label: 'Spring hunt', value: 20, active: true, expiresAt: null, ...settings });

  beforeEach(async () => {
    world = createWorld();
    card = await enrolledObject(world, 'huntcard', ALICE);
    world.deps.cards.register(BOB, 'Bob', 'test');
    world.deps.cards.register(CAROL, 'Carol', 'test');
  });

  it('pays nothing until an admin gives it a value', async () => {
    expect((await collect(BOB)).fields[0]).toBe('NOT_ACTIVE');
    configure();
    expect((await collect(BOB)).fields).toEqual(['20', String(START + 20)]);
  });

  it('pays each avatar once', async () => {
    configure();
    expect((await collect(BOB)).ok).toBe(true);
    expect((await collect(BOB)).fields[0]).toBe('ALREADY_COLLECTED');
    expect((await collect(CAROL)).ok).toBe(true);
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(START + 20);
    expect(world.deps.extras.listHuntCards()[0]).toMatchObject({ label: 'Spring hunt', value: 20, claims: 2 });
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('pays one avatar once even when asked many times at once', async () => {
    configure();
    const replies = await Promise.all(Array.from({ length: 10 }, () => collect(BOB)));
    expect(replies.filter((r) => r.ok)).toHaveLength(1);
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(START + 20);
  });

  it('stops paying when switched off, expired, or set to zero', async () => {
    configure({ active: false });
    expect((await collect(BOB)).fields[0]).toBe('NOT_ACTIVE');
    configure({ expiresAt: world.time() + 60 });
    world.advance(61);
    expect((await collect(BOB)).fields[0]).toBe('NOT_ACTIVE');
    configure({ value: 0 });
    expect((await collect(BOB)).fields[0]).toBe('NOT_ACTIVE');
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(START);
  });

  it('limits the value and refuses unregistered avatars and other object kinds', async () => {
    expect(codeOf(() => configure({ value: GAME.maxHuntValue + 1 }))).toBe('BAD_REQUEST');
    expect(codeOf(() => configure({ value: -1 }))).toBe('BAD_REQUEST');
    configure();
    expect((await collect(randomUUID())).fields[0]).toBe('NOT_REGISTERED');
    const spawner = await enrolledObject(world, 'spawner', ALICE);
    expect((await spawner.post('/v1/hunt/collect', { avatar: BOB })).fields[0]).toBe('WRONG_KIND');
    expect(world.deps.extras.configureHuntCard(ALICE, spawner.keyId, { label: '', value: 5, active: true, expiresAt: null })).toBe(false);
  });

  it('cannot be enrolled with a code from a terminal', async () => {
    const terminal = await enrolledObject(world, 'terminal', ALICE);
    expect((await terminal.post('/v1/enroll-code', { kind: 'huntcard', avatar: BOB })).status).toBe(400);
  });
});

describe('token packs', () => {
  let world: TestWorld;
  let codes: string[];

  beforeEach(() => {
    world = createWorld();
    codes = world.deps.extras.generatePacks(ALICE, 3, 5, 'Launch batch');
  });

  it('creates distinct codes and stores only their hashes', () => {
    expect(new Set(codes).size).toBe(3);
    for (const code of codes) expect(code).toMatch(/^([A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}$/);
    const stored = JSON.stringify(world.db.prepare('SELECT * FROM token_packs').all());
    for (const code of codes) {
      expect(stored).not.toContain(code);
      expect(stored).not.toContain(code.replaceAll('-', ''));
    }
    expect(world.deps.extras.packBatches()).toMatchObject([{ batch: 'Launch batch', tokens: 5, total: 3, claimed: 0 }]);
  });

  it('lets a pack check a code, however it was typed', async () => {
    expect((await unsigned(world, '/v1/pack/check', { code: codes[0]!.toLowerCase().replaceAll('-', ' ') })).fields).toEqual(['5', '0']);
    expect((await unsigned(world, '/v1/pack/check', { code: 'AAAA-AAAA-AAAA-AAAA' })).fields[0]).toBe('NO_PACK');
  });

  it('credits the tokens once, even to someone who never registered', async () => {
    const buyer = randomUUID();
    expect((await unsigned(world, '/v1/pack/claim', { code: codes[0]!, avatar: buyer })).fields).toEqual(['5', '5']);
    expect((await unsigned(world, '/v1/pack/claim', { code: codes[0]!, avatar: buyer })).fields[0]).toBe('GONE');
    expect((await unsigned(world, '/v1/pack/claim', { code: codes[0]!, avatar: BOB })).fields[0]).toBe('GONE');
    expect(world.deps.ledger.balance(buyer, 'TOKEN')).toBe(5);
    expect((await unsigned(world, '/v1/pack/check', { code: codes[0]! })).fields).toEqual(['5', '1']);
    expect(world.deps.extras.packBatches()[0]!.claimed).toBe(1);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('gives one pack to one claimer when several try at once', async () => {
    const claimers = Array.from({ length: 8 }, () => randomUUID());
    const replies = await Promise.all(claimers.map((avatar) => unsigned(world, '/v1/pack/claim', { code: codes[1]!, avatar })));
    expect(replies.filter((r) => r.ok)).toHaveLength(1);
    expect(claimers.reduce((sum, avatar) => sum + world.deps.ledger.balance(avatar, 'TOKEN'), 0)).toBe(5);
  });

  it('refuses requests from outside Second Life and bad batch settings', async () => {
    const response = await world.app.request('/v1/pack/claim', { method: 'POST', headers: FORM, body: `code=${codes[2]}&avatar=${BOB}` });
    expect(await response.text()).toContain('NOT_SECOND_LIFE');
    for (const [count, tokens, batch] of [[0, 1, 'x'], [201, 1, 'x'], [1, 0, 'x'], [1, 101, 'x'], [1, 1, ' ']] as const) {
      expect(codeOf(() => world.deps.extras.generatePacks(ALICE, count, tokens, batch))).toBe('BAD_REQUEST');
    }
  });
});

describe('balance import', () => {
  it('carries balances over once and replaces the welcome bonus for those avatars', () => {
    const world = createWorld();
    const rows = [
      { avatarKey: BOB, balance: 205 },
      { avatarKey: CAROL.toUpperCase(), balance: 1529 },
      { avatarKey: '00000000-0000-0000-0000-000000000000', balance: 0 },
      { avatarKey: 'not-a-key', balance: 50 },
      { avatarKey: ALICE, balance: 0 },
    ];
    expect(world.deps.extras.importBalances(rows)).toEqual({ imported: 2, skipped: 3, total: 1734 });
    expect(world.deps.extras.importBalances(rows)).toEqual({ imported: 0, skipped: 5, total: 0 });

    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(205);
    expect(world.deps.ledger.balance(CAROL, 'FS')).toBe(1529);
    expect(world.deps.ledger.statement(BOB, 'FS')[0]).toMatchObject({ kind: 'opening_balance', delta: 205 });

    // An imported avatar who then applies at a terminal is already registered: no second bonus.
    expect(world.deps.cards.register(BOB, 'Bob', 'test')).toEqual({ created: false, balance: 205 });
    // Someone who was not imported still gets it.
    expect(world.deps.cards.register(ALICE, 'Alice', 'test')).toEqual({ created: true, balance: START });
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });
});

describe('admin pages for the extras', () => {
  it('configures a hunt card and creates pack codes from the panel', async () => {
    const world = createWorld({ adminAvatars: new Set([ALICE]) });
    world.deps.adminAuth.setPassword('correct horse battery staple');
    const terminal = await enrolledObject(world, 'terminal', ALICE);
    const card = await enrolledObject(world, 'huntcard', ALICE);
    world.deps.cards.register(BOB, 'Bob', 'test');

    const link = (await terminal.post('/v1/login-link', { avatar: ALICE })).fields[0]!;
    const login = await world.app.request(link.slice(BASE_URL.length), { method: 'POST', headers: FORM });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const me = await (await world.app.request('/me', { headers: { Cookie: cookie } })).text();
    const csrf = encodeURIComponent(/name="_csrf" value="([^"]+)"/.exec(me)![1]!);
    const post = (path: string, body: string) =>
      world.app.request(path, { method: 'POST', headers: { ...FORM, Cookie: cookie }, body: `${body}&_csrf=${csrf}` });
    await post('/admin/unlock', 'password=correct+horse+battery+staple');

    const saved = await post(`/admin/hunt/${card.keyId}`, 'label=Egg+hunt&value=15&active=1&expires=');
    expect(saved.headers.get('location')).toBe('/admin/hunt?m=hunt');
    expect((await card.post('/v1/hunt/collect', { avatar: BOB })).fields[0]).toBe('15');
    expect((await post(`/admin/hunt/${card.keyId}`, 'label=x&value=5000&active=1&expires=')).headers.get('location')).toBe('/admin/hunt?m=invalid');
    expect(await (await world.app.request('/admin/hunt', { headers: { Cookie: cookie } })).text()).toContain('Egg hunt');

    const created = await post('/admin/packs', 'batch=Spring&count=2&tokens=3');
    const body = await created.text();
    const shown = body.match(/([A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}/g) ?? [];
    expect(shown).toHaveLength(2);
    expect(created.headers.get('location')).toBeNull();
    expect(world.deps.extras.checkPack(shown[0]!)).toEqual({ tokens: 3, claimed: false });
    // The codes are not on the page when it is loaded again.
    expect(await (await world.app.request('/admin/packs', { headers: { Cookie: cookie } })).text()).not.toContain(shown[0]!);
    expect((await post('/admin/packs', 'batch=&count=2&tokens=3')).status).toBe(400);
  });
});
