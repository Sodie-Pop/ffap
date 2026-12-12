import { beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_UNLOCK_SECONDS } from '../src/auth/admin.ts';
import { GAME } from '../src/game/rules.ts';
import { ALICE, BASE_URL, BOB, CAROL, createWorld, type TestWorld } from './helpers.ts';
import { enrolledObject, FakeObject } from './lsl-client.ts';

const PASSWORD = 'correct horse battery staple';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL };
const PARCEL = '11111111-1111-4111-8111-111111111111';

interface Browser {
  cookie: string;
  csrf: string;
  get(path: string): Promise<Response>;
  post(path: string, fields?: Record<string, string | number>, sendCsrf?: boolean): Promise<Response>;
}

/** Signs an avatar in through a terminal link and returns a cookie-carrying client. */
async function signIn(world: TestWorld, terminal: FakeObject, avatar: string): Promise<Browser> {
  const link = (await terminal.post('/v1/login-link', { avatar })).fields[0]!;
  const login = await world.app.request(link.slice(BASE_URL.length), { method: 'POST', headers: FORM });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  const me = await (await world.app.request('/me', { headers: { Cookie: cookie } })).text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(me)![1]!;
  return {
    cookie,
    csrf,
    get: async (path) => world.app.request(path, { headers: { Cookie: cookie } }),
    post: async (path, fields = {}, sendCsrf = true) =>
      world.app.request(path, {
        method: 'POST',
        headers: { ...FORM, Cookie: cookie },
        body: new URLSearchParams({
          ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])),
          ...(sendCsrf ? { _csrf: csrf } : {}),
        }).toString(),
      }),
  };
}

describe('admin access', () => {
  let world: TestWorld;
  let terminal: FakeObject;

  beforeEach(async () => {
    world = createWorld({ adminAvatars: new Set([ALICE]) });
    world.deps.adminAuth.setPassword(PASSWORD);
    terminal = await enrolledObject(world, 'terminal', ALICE);
  });

  it('hides the panel from signed-in avatars who are not admins', async () => {
    const bob = await signIn(world, terminal, BOB);
    for (const path of ['/admin', '/admin/accounts', '/admin/unlock']) {
      expect((await bob.get(path)).status).toBe(404);
    }
    expect((await bob.post('/admin/unlock', { password: PASSWORD })).status).toBe(404);
  });

  it('sends visitors without a session away', async () => {
    const response = await world.app.request('/admin');
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/signed-out');
  });

  it('asks an admin avatar for the password before showing anything', async () => {
    const alice = await signIn(world, terminal, ALICE);
    for (const path of ['/admin', '/admin/accounts', '/admin/objects', '/admin/parcels', '/admin/audit']) {
      const response = await alice.get(path);
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/admin/unlock');
    }
    const blocked = await alice.post(`/admin/accounts/${BOB}/adjust`, { currency: 'FS', delta: 5, reason: 'test' });
    expect(blocked.headers.get('location')).toBe('/admin/unlock');
  });

  it('unlocks with the right password and locks again after an hour', async () => {
    const alice = await signIn(world, terminal, ALICE);
    expect((await alice.post('/admin/unlock', { password: 'wrong password!' })).status).toBe(403);
    expect((await alice.get('/admin')).status).toBe(303);

    const unlocked = await alice.post('/admin/unlock', { password: PASSWORD });
    expect(unlocked.headers.get('location')).toBe('/admin');
    expect((await alice.get('/admin')).status).toBe(200);

    world.advance(ADMIN_UNLOCK_SECONDS + 1);
    expect((await alice.get('/admin')).headers.get('location')).toBe('/admin/unlock');
  });

  it('locks out after five wrong passwords, even for the right one', async () => {
    const alice = await signIn(world, terminal, ALICE);
    for (let i = 0; i < 5; i++) expect((await alice.post('/admin/unlock', { password: `wrong guess ${i}` })).status).toBe(403);
    expect((await alice.post('/admin/unlock', { password: PASSWORD })).status).toBe(429);

    world.advance(15 * 60 + 1);
    expect((await alice.post('/admin/unlock', { password: PASSWORD })).status).toBe(303);
  });

  it('requires the form token on the password form', async () => {
    const alice = await signIn(world, terminal, ALICE);
    expect((await alice.post('/admin/unlock', { password: PASSWORD }, false)).status).toBe(403);
    expect((await alice.get('/admin')).status).toBe(303);
  });

  it('refuses a short admin password and stores only a hash', () => {
    expect(() => world.deps.adminAuth.setPassword('short')).toThrow(/at least 12/);
    const stored = JSON.stringify(world.db.prepare('SELECT * FROM settings').all());
    expect(stored).not.toContain(PASSWORD);
    expect(stored).toContain('argon2id$');
  });
});

describe('admin actions', () => {
  let world: TestWorld;
  let terminal: FakeObject;
  let admin: Browser;

  beforeEach(async () => {
    world = createWorld({ adminAvatars: new Set([ALICE]) });
    world.deps.adminAuth.setPassword(PASSWORD);
    terminal = await enrolledObject(world, 'terminal', ALICE);
    world.deps.cards.register(BOB, 'Bob Resident', 'test');
    admin = await signIn(world, terminal, ALICE);
    await admin.post('/admin/unlock', { password: PASSWORD });
  });

  const audited = (action: string) =>
    world.deps.admin.recentAudit().filter((row) => row.action === action && row.actor === `admin:${ALICE}`);

  it('shows the dashboard with live figures', async () => {
    const body = await (await admin.get('/admin')).text();
    expect(body).toContain('Ledger and balances agree');
    expect(body).toContain('F$ in circulation');
    expect(world.deps.admin.dashboard()).toMatchObject({ accounts: 1, fsInCirculation: GAME.startingBalance });
  });

  it('warns on the dashboard when the books do not balance', async () => {
    world.db.prepare("UPDATE balances SET amount = amount + 7 WHERE account = ? AND currency = 'FS'").run(BOB);
    expect(await (await admin.get('/admin')).text()).toContain('The ledger and balances disagree');
  });

  it('finds accounts by name or key', async () => {
    world.deps.cards.register(CAROL, 'Carol Example', 'test');
    expect(await (await admin.get('/admin/accounts?q=carol')).text()).toContain('Carol Example');
    expect(await (await admin.get('/admin/accounts?q=carol')).text()).not.toContain('Bob Resident');
    expect(await (await admin.get(`/admin/accounts?q=${BOB}`)).text()).toContain('Bob Resident');
    expect(await (await admin.get('/admin/accounts?q=%25')).text()).toContain('No accounts match');
  });

  it('adjusts a balance up and down with a reason, through the ledger', async () => {
    const up = await admin.post(`/admin/accounts/${BOB}/adjust`, { currency: 'FS', delta: 100, reason: 'Event prize' });
    expect(up.headers.get('location')).toBe(`/admin/accounts/${BOB}?m=adjusted`);
    await admin.post(`/admin/accounts/${BOB}/adjust`, { currency: 'FS', delta: -40, reason: 'Correction' });

    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance + 60);
    const [latest] = world.deps.ledger.statement(BOB, 'FS');
    expect(latest).toMatchObject({ kind: 'admin_adjust', delta: -40, memo: 'Correction' });
    expect(audited('balance_adjusted')).toHaveLength(2);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('adjusts frenzy tokens separately from F$', async () => {
    await admin.post(`/admin/accounts/${BOB}/adjust`, { currency: 'TOKEN', delta: 3, reason: 'Playtest tokens' });
    expect(world.deps.ledger.balance(BOB, 'TOKEN')).toBe(3);
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance);
  });

  it('refuses an adjustment without a reason, of zero, or below zero balance', async () => {
    const cases: Array<[Record<string, string | number>, string]> = [
      [{ currency: 'FS', delta: 10, reason: '' }, 'reason'],
      [{ currency: 'FS', delta: 0, reason: 'nothing' }, 'invalid'],
      [{ currency: 'FS', delta: 'abc', reason: 'typo' }, 'invalid'],
      [{ currency: 'FS', delta: 2.5, reason: 'fraction' }, 'invalid'],
      [{ currency: 'FS', delta: -(GAME.startingBalance + 1), reason: 'too much' }, 'funds'],
    ];
    for (const [fields, code] of cases) {
      const response = await admin.post(`/admin/accounts/${BOB}/adjust`, fields);
      expect(response.headers.get('location')).toBe(`/admin/accounts/${BOB}?m=${code}`);
    }
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance);
    expect(audited('balance_adjusted')).toHaveLength(0);
  });

  it('refuses admin actions without the form token', async () => {
    const response = await admin.post(`/admin/accounts/${BOB}/adjust`, { currency: 'FS', delta: 500, reason: 'forged' }, false);
    expect(response.status).toBe(403);
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance);
  });

  it('disables and re-enables an account', async () => {
    await admin.post(`/admin/accounts/${BOB}/status`, { status: 'disabled' });
    expect(world.deps.accounts.get(BOB)!.status).toBe('disabled');
    expect((await terminal.post('/v1/terminal/register', { avatar: BOB })).fields[0]).toBe('DISABLED');

    await admin.post(`/admin/accounts/${BOB}/status`, { status: 'active' });
    expect(world.deps.accounts.get(BOB)!.status).toBe('active');
    expect(audited('account_disabled')).toHaveLength(1);
    expect(audited('account_active')).toHaveLength(1);
  });

  it('revokes an object so it can no longer call the server', async () => {
    const spawner = await enrolledObject(world, 'spawner', BOB);
    expect((await spawner.post('/v1/ping')).ok).toBe(true);

    const response = await admin.post(`/admin/objects/${spawner.keyId}/revoke`);
    expect(response.headers.get('location')).toBe('/admin/objects?m=revoked');
    expect((await spawner.post('/v1/ping')).fields[0]).toBe('REVOKED');
    expect(audited('object_revoked')).toHaveLength(1);
  });

  it('issues an enrollment code that works once and is shown only in the response', async () => {
    const response = await admin.post('/admin/codes', { kind: 'seller', avatar: BOB });
    const body = await response.text();
    const code = /class="amount key">([A-Z2-9]{4}-[A-Z2-9]{4})</.exec(body)![1]!;
    expect(response.headers.get('location')).toBeNull();

    expect((await new FakeObject(world, 'seller', BOB).enroll(code)).ok).toBe(true);
    expect((await new FakeObject(world, 'seller', BOB).enroll(code)).fields[0]).toBe('BAD_CODE');
    expect((await admin.post('/admin/codes', { kind: 'seller', avatar: 'nobody' })).status).toBe(400);
    expect((await admin.post('/admin/codes', { kind: 'bank', avatar: BOB })).status).toBe(400);
  });

  it('sets and clears a fixed parcel cap', async () => {
    const spawner = await enrolledObject(world, 'spawner', BOB);
    const beat = () =>
      spawner.post('/v1/spawner/heartbeat', { parcel_id: PARCEL, area: 4096, z: 20, declared: 90 });
    expect((await beat()).fields[0]).toBe('15');

    await admin.post(`/admin/parcels/${PARCEL}/cap`, { cap: 60 });
    expect((await beat()).fields[0]).toBe('60');
    await admin.post(`/admin/parcels/${PARCEL}/cap`, { cap: 0 });
    expect((await beat()).fields[0]).toBe('15');

    const bad = await admin.post(`/admin/parcels/${PARCEL}/cap`, { cap: 5000 });
    expect(bad.headers.get('location')).toBe('/admin/parcels?m=invalid');
    expect(await (await admin.get('/admin/parcels')).text()).toContain(PARCEL);
  });

  it('lists objects and the audit log, escaping names from in world', async () => {
    world.db.prepare('UPDATE objects SET object_name = ? WHERE key_id = ?').run('<img src=x onerror=alert(1)>', terminal.keyId);
    const objects = await (await admin.get('/admin/objects')).text();
    expect(objects).not.toContain('<img src=x');
    expect(objects).toContain('&lt;img src=x');
    expect(await (await admin.get('/admin/audit')).text()).toContain('object_enrolled');
  });

  it('never renders text taken from the message parameter', async () => {
    const body = await (await admin.get(`/admin/accounts/${BOB}?m=%3Cscript%3Ealert(1)%3C/script%3E`)).text();
    expect(body).not.toContain('alert(1)');
  });
});

describe('account statement', () => {
  it('lists history newest first and pages to older entries', async () => {
    const world = createWorld();
    const terminal = await enrolledObject(world, 'terminal', ALICE);
    world.deps.cards.register(BOB, 'Bob', 'test');
    for (let i = 1; i <= 30; i++) {
      world.deps.ledger.mint(BOB, 'FS', i, { kind: 'card_collect', actor: 'test' });
    }
    const bob = await signIn(world, terminal, BOB);

    const first = await (await bob.get('/me')).text();
    expect(first).toContain('Card collected');
    expect(first).toContain('+30');
    expect(first).not.toContain('Welcome bonus');

    const older = /href="(\/me\?before=\d+)"/.exec(first)![1]!;
    const second = await (await bob.get(older)).text();
    expect(second).toContain('Welcome bonus');
    expect(second).not.toContain('+30<');
    expect(second).not.toContain('Older');
  });
});

describe('card pruning', () => {
  it('folds old cards into daily totals and removes their rows', async () => {
    const world = createWorld();
    const spawner = await enrolledObject(world, 'spawner', ALICE);
    world.deps.cards.register(BOB, 'Bob', 'test');
    await spawner.post('/v1/spawner/heartbeat', { parcel_id: PARCEL, area: 4096, z: 20, declared: 15 });
    const reply = await spawner.post('/v1/spawner/mint', { count: 3 });
    const cards = reply.fields.slice(1).map((f) => ({ token: f.slice(0, f.lastIndexOf(':')), value: Number(f.slice(f.lastIndexOf(':') + 1)) }));
    world.deps.cards.collect(cards[0]!.token, BOB);
    const balance = world.deps.ledger.balance(BOB, 'FS');

    expect(world.deps.cards.prune()).toBe(0);
    world.advance(31 * 86400);
    expect(world.deps.cards.prune()).toBe(3);

    expect((world.db.prepare('SELECT COUNT(*) AS n FROM card_tokens').get() as { n: number }).n).toBe(0);
    expect(world.db.prepare('SELECT issued, collected, value_collected FROM parcel_daily WHERE parcel_id = ?').get(PARCEL)).toEqual({
      issued: 3,
      collected: 1,
      value_collected: cards[0]!.value,
    });
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(balance);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });
});
