import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { FRENZY, GAME } from '../src/game/rules.ts';
import { ApiError } from '../src/protocol/wire.ts';
import { formatSlt, sltToUnix } from '../src/util/slt.ts';
import { ALICE, BASE_URL, BOB, CAROL, createWorld, type TestWorld } from './helpers.ts';
import { enrolledObject, type FakeObject, type Reply } from './lsl-client.ts';

const PARCEL = '11111111-1111-4111-8111-111111111111';
const OTHER_PARCEL = '22222222-2222-4222-8222-222222222222';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL };

const beat = (spawner: FakeObject, parcel = PARCEL, declared = 15, name = 'Bob’s Diner'): Promise<Reply> =>
  spawner.post('/v1/spawner/heartbeat', { parcel_id: parcel, parcel_name: name, area: 4096, z: 20, declared });

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
  return 'OK';
}

describe('SLT times', () => {
  it('reads a wall-clock time as Pacific time, winter and summer', () => {
    expect(sltToUnix('2026-12-12T18:30')).toBe(Date.UTC(2026, 11, 13, 2, 30) / 1000);
    expect(sltToUnix('2026-07-04T12:00')).toBe(Date.UTC(2026, 6, 4, 19, 0) / 1000);
    expect(formatSlt(Date.UTC(2026, 11, 13, 2, 30) / 1000)).toBe('Dec 12, 6:30 PM SLT');
  });

  it('rejects anything that is not a date and time', () => {
    for (const bad of ['', 'tomorrow', '2026-13-01T10:00', '2026-12-12 18:30', '2026-12-12T25:00']) {
      expect(sltToUnix(bad)).toBeUndefined();
    }
  });
});

describe('frenzies', () => {
  let world: TestWorld;
  let spawner: FakeObject; // BOB's, on PARCEL
  const tokens = (who: string) => world.deps.ledger.balance(who, 'TOKEN');
  const give = (who: string, n: number) => world.deps.ledger.mint(who, 'TOKEN', n, { kind: 'test', actor: 'test' });
  const book = (who: string, input: Partial<Parameters<TestWorld['deps']['frenzies']['book']>[1]> = {}) =>
    world.deps.frenzies.book(who, { parcelId: PARCEL, mult: 2, durationMinutes: 20, valueMode: 'normal', ...input });

  beforeEach(async () => {
    world = createWorld({ adminAvatars: new Set([ALICE]) });
    world.deps.cards.register(BOB, 'Bob', 'test');
    world.deps.cards.register(CAROL, 'Carol', 'test');
    spawner = await enrolledObject(world, 'spawner', BOB);
    await beat(spawner);
    give(BOB, 10);
  });

  describe('booking', () => {
    it('takes the tokens and starts at once when no time is given', () => {
      const id = book(BOB);
      expect(tokens(BOB)).toBe(9);
      expect(world.deps.frenzies.activeFor(PARCEL)).toMatchObject({ id, mult: 2, valueMode: 'normal', endsAt: world.time() + 1200 });
      expect(world.deps.ledger.integrityProblems()).toEqual([]);
    });

    it('charges by rate, length and value tier', () => {
      book(BOB, { mult: 3, durationMinutes: 40, valueMode: 'max' }); // (3-1)*(40/20) + 2
      expect(tokens(BOB)).toBe(4);
    });

    it('refuses a booking the owner cannot pay for, and books nothing', () => {
      expect(codeOf(() => book(BOB, { mult: 5, durationMinutes: 180 }))).toBe('INSUFFICIENT_FUNDS');
      expect(tokens(BOB)).toBe(10);
      expect(world.deps.frenzies.activeFor(PARCEL)).toBeUndefined();
      expect(world.deps.frenzies.listFor([PARCEL])).toHaveLength(0);
    });

    it('is only for someone with a working spawner on the parcel', async () => {
      give(CAROL, 10);
      expect(codeOf(() => book(CAROL))).toBe('NOT_YOUR_PARCEL');
      expect(codeOf(() => book(BOB, { parcelId: OTHER_PARCEL }))).toBe('NOT_YOUR_PARCEL');

      world.deps.objects.revoke(spawner.keyId, 'test');
      expect(codeOf(() => book(BOB))).toBe('NOT_YOUR_PARCEL');
      expect(tokens(CAROL)).toBe(10);
    });

    it('refuses overlapping frenzies on one parcel but allows back-to-back ones', () => {
      const start = world.time() + 3600;
      book(BOB, { startsAt: start, durationMinutes: 30 });
      expect(codeOf(() => book(BOB, { startsAt: start + 600 }))).toBe('OVERLAP');
      expect(codeOf(() => book(BOB, { startsAt: start - 600, durationMinutes: 20 }))).toBe('OVERLAP');
      expect(codeOf(() => book(BOB, { startsAt: start + 1800 }))).toBe('OK');
      expect(codeOf(() => book(BOB, { startsAt: start - 1200, durationMinutes: 20 }))).toBe('OK');
    });

    it('enforces the limits on rate, length and start time', () => {
      for (const bad of [{ mult: 0 }, { mult: 6 }, { mult: 2.5 }, { durationMinutes: 5 }, { durationMinutes: 25 }, { durationMinutes: 190 }]) {
        expect(codeOf(() => book(BOB, bad))).toBe('BAD_REQUEST');
      }
      expect(codeOf(() => book(BOB, { mult: 1 }))).toBe('NOTHING_TO_BOOK');
      expect(codeOf(() => book(BOB, { startsAt: world.time() + 60 }))).toBe('TOO_SOON');
      expect(codeOf(() => book(BOB, { startsAt: world.time() + 31 * 86400 }))).toBe('TOO_FAR');
      expect(tokens(BOB)).toBe(10);
    });
  });

  describe('cancelling', () => {
    it('refunds a frenzy that has not started, once', () => {
      const id = book(BOB, { startsAt: world.time() + 3600, mult: 3 });
      expect(tokens(BOB)).toBe(8);
      expect(world.deps.frenzies.cancel(BOB, id)).toBe(2);
      expect(tokens(BOB)).toBe(10);
      expect(codeOf(() => world.deps.frenzies.cancel(BOB, id))).toBe('ALREADY_CANCELLED');
      expect(tokens(BOB)).toBe(10);
      expect(world.deps.ledger.integrityProblems()).toEqual([]);
    });

    it('stops a running frenzy without a refund', () => {
      const id = book(BOB);
      world.advance(60);
      expect(world.deps.frenzies.cancel(BOB, id)).toBe(0);
      expect(tokens(BOB)).toBe(9);
      expect(world.deps.frenzies.activeFor(PARCEL)).toBeUndefined();
    });

    it('refuses to cancel a finished frenzy or someone else’s', async () => {
      const id = book(BOB, { startsAt: world.time() + 3600 });
      expect(codeOf(() => world.deps.frenzies.cancel(CAROL, id))).toBe('NOT_YOUR_PARCEL');
      world.advance(3600 + 1201);
      expect(codeOf(() => world.deps.frenzies.cancel(BOB, id))).toBe('ALREADY_OVER');
      expect(codeOf(() => world.deps.frenzies.cancel(BOB, 9999))).toBe('NO_FRENZY');
    });

    it('returns the tokens to whoever paid, even when a co-owner cancels', async () => {
      const carols = await enrolledObject(world, 'spawner', CAROL);
      await beat(carols);
      const id = book(BOB, { startsAt: world.time() + 3600 });
      expect(world.deps.frenzies.cancel(CAROL, id)).toBe(1);
      expect(tokens(BOB)).toBe(10);
      expect(tokens(CAROL)).toBe(0);
    });
  });

  describe('effect on the game', () => {
    const mintCount = async (count = 5) => (await spawner.post('/v1/spawner/mint', { count })).fields.length - 1;

    it('multiplies the cap, shortens the spawn interval, and ends on time', async () => {
      expect((await beat(spawner, PARCEL, 15)).fields.slice(0, 3)).toEqual(['15', '0', '10']);
      book(BOB, { mult: 3 });
      expect((await beat(spawner, PARCEL, 15)).fields.slice(0, 3)).toEqual(['45', '0', '3']);
      world.advance(1201);
      expect((await beat(spawner, PARCEL, 15)).fields.slice(0, 3)).toEqual(['15', '0', '10']);
    });

    it('lets the spawner mint faster during a frenzy', async () => {
      book(BOB, { mult: 3 });
      await beat(spawner);
      let issued = 0;
      for (let i = 0; i < 8; i++) issued += await mintCount();
      expect(issued).toBe(20);
    });

    it('rolls card values from the paid profile', async () => {
      give(BOB, 20);
      book(BOB, { mult: 5, durationMinutes: 60, valueMode: 'obama' });
      const values: number[] = [];
      for (let minute = 0; minute < 12; minute++) {
        await beat(spawner, PARCEL, 100);
        for (let i = 0; i < 6; i++) {
          const reply = await spawner.post('/v1/spawner/mint', { count: 5 });
          for (const cardField of reply.fields.slice(1)) {
            const token = cardField.slice(0, cardField.lastIndexOf(':'));
            values.push(Number(cardField.slice(cardField.lastIndexOf(':') + 1)));
            world.deps.cards.collect(token, CAROL); // keep room under the cap
          }
        }
        world.advance(61);
      }
      // Normal odds give 85% ones; the Obama profile gives 10%.
      expect(values.length).toBeGreaterThan(200);
      expect(values.filter((v) => v === 1).length / values.length).toBeLessThan(0.3);
    });

    it('tells the spawner to report again when the next frenzy starts or ends', async () => {
      expect((await beat(spawner)).fields[3]).toBe(String(GAME.heartbeatSeconds));
      book(BOB, { startsAt: world.time() + 3600 });
      world.advance(3600 - 40);
      expect((await beat(spawner)).fields[3]).toBe('42');
      world.advance(1200 + 20);
      expect((await beat(spawner)).fields[3]).toBe('30'); // 20 s to the end, but never under 30
    });

    it('does not boost a neighbouring parcel', async () => {
      const elsewhere = await enrolledObject(world, 'spawner', CAROL);
      await beat(elsewhere, OTHER_PARCEL);
      book(BOB, { mult: 5 });
      expect((await beat(elsewhere, OTHER_PARCEL)).fields[0]).toBe('15');
    });
  });

  describe('tokens', () => {
    it('trades F$ for tokens at the fixed rate in one step', () => {
      world.deps.ledger.mint(BOB, 'FS', 2 * FRENZY.fsPerToken, { kind: 'test', actor: 'test' });
      world.deps.frenzies.convert(BOB, 2);
      expect(tokens(BOB)).toBe(12);
      expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance);
      expect(world.deps.ledger.integrityProblems()).toEqual([]);
    });

    it('refuses a trade the account cannot afford, leaving both balances alone', () => {
      expect(codeOf(() => world.deps.frenzies.convert(BOB, 1))).toBe('INSUFFICIENT_FUNDS');
      expect(tokens(BOB)).toBe(10);
      expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance);
      for (const bad of [0, -1, 1.5, 5000]) expect(codeOf(() => world.deps.frenzies.convert(BOB, bad))).toBe('BAD_REQUEST');
    });

    it('credits tokens bought for L$ at a seller, once per payment', async () => {
      const seller = await enrolledObject(world, 'seller', ALICE);
      const ref = randomUUID();
      const first = await seller.post('/v1/seller/credit', { buyer: BOB, lindens: 300, ref });
      expect(first.fields).toEqual(['3', '13']);
      const retry = await seller.post('/v1/seller/credit', { buyer: BOB, lindens: 300, ref });
      expect(retry.fields).toEqual(['3', '13']);
      expect(tokens(BOB)).toBe(13);
      expect((await seller.post('/v1/seller/credit', { buyer: CAROL, lindens: 300, ref })).fields[0]).toBe('REF_REUSED');
    });

    it('lets someone who never registered as a player buy tokens', async () => {
      const seller = await enrolledObject(world, 'seller', ALICE);
      const landlord = randomUUID();
      expect((await seller.post('/v1/seller/credit', { buyer: landlord, lindens: 100, ref: randomUUID() })).fields).toEqual(['1', '1']);
      expect(world.deps.ledger.balance(landlord, 'FS')).toBe(0);
    });

    it('refuses amounts that are not a whole number of tokens', async () => {
      const seller = await enrolledObject(world, 'seller', ALICE);
      for (const lindens of [50, 150, 199]) {
        const reply = await seller.post('/v1/seller/credit', { buyer: BOB, lindens, ref: randomUUID() });
        expect(reply.fields[0]).toBe('BAD_AMOUNT');
      }
      expect(tokens(BOB)).toBe(10);
    });

    it('accepts token sales only from seller objects', async () => {
      const reply = await spawner.post('/v1/seller/credit', { buyer: BOB, lindens: 100000, ref: randomUUID() });
      expect(reply.fields[0]).toBe('WRONG_KIND');
      expect(tokens(BOB)).toBe(10);
    });
  });

  describe('owner portal and directory', () => {
    async function signIn(
      avatar: string,
    ): Promise<{ cookie: string; get(path: string): Promise<Response>; post(path: string, body: string): Promise<Response> }> {
      const terminal = await enrolledObject(world, 'terminal', ALICE);
      const link = (await terminal.post('/v1/login-link', { avatar })).fields[0]!;
      const login = await world.app.request(link.slice(BASE_URL.length), { method: 'POST', headers: FORM });
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
      const me = await (await world.app.request('/me', { headers: { Cookie: cookie } })).text();
      const csrf = encodeURIComponent(/name="_csrf" value="([^"]+)"/.exec(me)![1]!);
      return {
        cookie,
        get: async (path) => world.app.request(path, { headers: { Cookie: cookie } }),
        post: async (path, body) =>
          world.app.request(path, { method: 'POST', headers: { ...FORM, Cookie: cookie }, body: `${body}&_csrf=${csrf}` }),
      };
    }
    const location = (r: Response) => r.headers.get('location');

    it('books and cancels a frenzy through the forms', async () => {
      const bob = await signIn(BOB);
      const page = await (await bob.get('/owner')).text();
      expect(page).toContain('Bob’s Diner');

      const booked = await bob.post('/owner/frenzy', `parcel=${PARCEL}&mult=2&duration=20&mode=extra&start=`);
      expect(location(booked)).toBe('/owner?m=booked');
      expect(tokens(BOB)).toBe(8);
      const id = world.deps.frenzies.activeFor(PARCEL)!.id;

      expect(location(await bob.post(`/owner/frenzy/${id}/cancel`, ''))).toBe('/owner?m=cancelled');
      expect(world.deps.frenzies.activeFor(PARCEL)).toBeUndefined();
    });

    it('books for a later time given in SLT', async () => {
      const bob = await signIn(BOB);
      const start = new Date((world.time() + 7200) * 1000);
      const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles', dateStyle: 'short', timeStyle: 'short' })
        .format(start)
        .replace(' ', 'T');
      expect(location(await bob.post('/owner/frenzy', `parcel=${PARCEL}&mult=2&duration=20&mode=normal&start=${encodeURIComponent(local)}`))).toBe('/owner?m=booked');
      const [row] = world.deps.frenzies.listFor([PARCEL]);
      expect(Math.abs(row!.starts_at - (world.time() + 7200))).toBeLessThan(60);
    });

    it('reports failures with a message code and changes nothing', async () => {
      const bob = await signIn(BOB);
      expect(location(await bob.post('/owner/frenzy', `parcel=${OTHER_PARCEL}&mult=2&duration=20&mode=normal&start=`))).toBe('/owner?m=not_your_parcel');
      expect(location(await bob.post('/owner/frenzy', `parcel=${PARCEL}&mult=5&duration=180&mode=obama&start=`))).toBe('/owner?m=insufficient_funds');
      expect(location(await bob.post('/owner/frenzy', `parcel=${PARCEL}&mult=2&duration=20&mode=normal&start=soon`))).toBe('/owner?m=bad_request');
      expect(location(await bob.post('/owner/convert', 'tokens=1'))).toBe('/owner?m=insufficient_funds');
      expect(tokens(BOB)).toBe(10);
    });

    it('requires a session, and the form token on every action', async () => {
      const body = `parcel=${PARCEL}&mult=2&duration=20&mode=normal&start=`;
      const anonymous = await world.app.request('/owner/frenzy', { method: 'POST', headers: FORM, body });
      expect(location(anonymous)).toBe('/signed-out');

      const bob = await signIn(BOB);
      const actions: Array<[string, string]> = [
        ['/owner/frenzy', body],
        ['/owner/convert', 'tokens=1'],
        [`/owner/parcels/${PARCEL}/slurl`, 'slurl='],
        ['/owner/frenzy/1/cancel', ''],
      ];
      for (const [path, fields] of actions) {
        const response = await world.app.request(path, { method: 'POST', headers: { ...FORM, Cookie: bob.cookie }, body: `${fields}&_csrf=guess` });
        expect(response.status, path).toBe(403);
      }
      expect(tokens(BOB)).toBe(10);
      expect(world.deps.frenzies.listFor([PARCEL])).toHaveLength(0);
    });

    it('accepts only Second Life map links for the directory', async () => {
      const bob = await signIn(BOB);
      const good = 'https://maps.secondlife.com/secondlife/Fenfarg/144/28/64';
      expect(location(await bob.post(`/owner/parcels/${PARCEL}/slurl`, `slurl=${encodeURIComponent(good)}`))).toBe('/owner?m=slurl');
      for (const bad of ['javascript:alert(1)', 'https://evil.example/secondlife/x', 'https://maps.secondlife.com/secondlife/x"onmouseover="y']) {
        expect(location(await bob.post(`/owner/parcels/${PARCEL}/slurl`, `slurl=${encodeURIComponent(bad)}`))).toBe('/owner?m=bad_slurl');
      }
      expect(world.deps.frenzies.parcelsOf(BOB)[0]!.public_slurl).toBe(good);

      const carol = await signIn(CAROL);
      expect(location(await carol.post(`/owner/parcels/${PARCEL}/slurl`, `slurl=${encodeURIComponent(good)}`))).toBe('/owner?m=not_your_parcel');
    });

    it('lists parcels publicly, frenzies first, without needing a session', async () => {
      const elsewhere = await enrolledObject(world, 'spawner', CAROL);
      await beat(elsewhere, OTHER_PARCEL, 15, 'Aardvark Acres');
      book(BOB, { mult: 3, valueMode: 'max' });
      await beat(spawner);

      const body = await (await world.app.request('/directory')).text();
      expect(body.indexOf('Bob’s Diner')).toBeLessThan(body.indexOf('Aardvark Acres'));
      expect(body).toContain('3x Max');
      expect(body).toContain('up to 45');
      expect(await (await world.app.request('/')).text()).toContain('Bob’s Diner');
    });

    it('drops a parcel from the directory when its spawners go quiet', async () => {
      world.advance(GAME.spawnerStaleSeconds + 1);
      expect(await (await world.app.request('/directory')).text()).toContain('No parcels are spawning cards');
    });

    it('lists a merged parcel under the one an admin chose', async () => {
      const annex = await enrolledObject(world, 'spawner', BOB);
      await beat(annex, OTHER_PARCEL, 15, 'Diner Annex');
      world.deps.admin.setParcelMerge(ALICE, OTHER_PARCEL, PARCEL);

      const entries = world.deps.frenzies.directory();
      expect(entries.map((e) => e.name)).toEqual(['Bob’s Diner']);
      expect(entries[0]!.cap).toBe(30);
      expect(codeOf(() => world.deps.admin.setParcelMerge(ALICE, PARCEL, OTHER_PARCEL))).toBe('BAD_REQUEST');
      expect(codeOf(() => world.deps.admin.setParcelMerge(ALICE, PARCEL, PARCEL))).toBe('BAD_REQUEST');
    });
  });
});
