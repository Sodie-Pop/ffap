import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { GAME } from '../src/game/rules.ts';
import { ALICE, BASE_URL, BOB, CAROL, createWorld, type TestWorld } from './helpers.ts';
import { enrolledObject, type FakeObject, type Reply } from './lsl-client.ts';

const PARCEL = '11111111-1111-4111-8111-111111111111';
const CARD_VALUES = GAME.cardValues.map(([value]) => value);

function heartbeat(spawner: FakeObject, fields: Partial<Record<string, string | number>> = {}): Promise<Reply> {
  return spawner.post('/v1/spawner/heartbeat', {
    parcel_id: PARCEL,
    parcel_name: 'Test Parcel',
    parcel_owner: spawner.ownerKey,
    area: 4096,
    z: 22.5,
    declared: 15,
    ...fields,
  } as Record<string, string | number>);
}

/** Splits "token:value" fields of a mint reply. */
function cardsOf(reply: Reply): Array<{ token: string; value: number }> {
  return reply.fields.slice(1).map((field) => {
    const split = field.lastIndexOf(':');
    return { token: field.slice(0, split), value: Number(field.slice(split + 1)) };
  });
}

async function collect(world: TestWorld, token: string, avatar: string): Promise<Reply> {
  const response = await world.app.request('/v1/card/collect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-SecondLife-Shard': 'Production' },
    body: `token=${encodeURIComponent(token)}&avatar=${avatar}`,
  });
  const raw = await response.text();
  const parts = raw.split('|');
  return { status: response.status, raw, ok: parts[0] === 'OK', fields: parts.slice(1) };
}

describe('registration', () => {
  let world: TestWorld;
  let terminal: FakeObject;
  beforeEach(async () => {
    world = createWorld();
    terminal = await enrolledObject(world, 'terminal', ALICE);
  });

  it('grants the starting balance once', async () => {
    const first = await terminal.post('/v1/terminal/register', { avatar: BOB, name: 'Bob Resident' });
    expect(first.fields).toEqual(['1', String(GAME.startingBalance)]);

    const again = await terminal.post('/v1/terminal/register', { avatar: BOB, name: 'Bob Resident' });
    expect(again.fields).toEqual(['0', String(GAME.startingBalance)]);
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('ignores any amount the object tries to send', async () => {
    const reply = await terminal.post('/v1/terminal/register', { avatar: BOB, starting_balance: 1000000, amount: 1000000 });
    expect(reply.fields[1]).toBe(String(GAME.startingBalance));
  });

  it('is refused to objects that are not terminals', async () => {
    const spawner = await enrolledObject(world, 'spawner', ALICE);
    const reply = await spawner.post('/v1/terminal/register', { avatar: BOB });
    expect(reply.fields[0]).toBe('WRONG_KIND');
    expect(world.deps.accounts.get(BOB)).toBeUndefined();
  });

  it('refuses a disabled account', async () => {
    await terminal.post('/v1/terminal/register', { avatar: BOB });
    world.deps.accounts.setStatus(BOB, 'disabled');
    expect((await terminal.post('/v1/terminal/register', { avatar: BOB })).fields[0]).toBe('DISABLED');
  });

  it('reports balance and registration state', async () => {
    expect((await terminal.post('/v1/terminal/balance', { avatar: BOB })).fields).toEqual(['0', '0', 'none']);
    await terminal.post('/v1/terminal/register', { avatar: BOB });
    expect((await terminal.post('/v1/terminal/balance', { avatar: BOB })).fields).toEqual([
      '1',
      String(GAME.startingBalance),
      'active',
    ]);
  });
});

describe('spawner caps', () => {
  let world: TestWorld;
  beforeEach(() => {
    world = createWorld();
  });

  it('gives a lone spawner the parcel cap, limited by what its owner declared', async () => {
    const spawner = await enrolledObject(world, 'spawner', ALICE);
    expect((await heartbeat(spawner, { area: 4096, declared: 50 })).fields[0]).toBe('15');
    expect((await heartbeat(spawner, { area: 4096, declared: 6 })).fields[0]).toBe('6');
    expect((await heartbeat(spawner, { area: 512, declared: 50 })).fields[0]).toBe('2');
  });

  it('tells the spawner its pacing', async () => {
    const spawner = await enrolledObject(world, 'spawner', ALICE);
    const reply = await heartbeat(spawner);
    expect(reply.fields.slice(1)).toEqual(['0', String(GAME.spawnIntervalSeconds), String(GAME.heartbeatSeconds)]);
  });

  it('splits a parcel between its spawners so the total never exceeds the cap', async () => {
    const a = await enrolledObject(world, 'spawner', ALICE);
    const b = await enrolledObject(world, 'spawner', ALICE);
    await heartbeat(a, { declared: 20 });
    await heartbeat(b, { declared: 10 });
    const capA = Number((await heartbeat(a, { declared: 20 })).fields[0]);
    const capB = Number((await heartbeat(b, { declared: 10 })).fields[0]);
    expect([capA, capB]).toEqual([10, 5]);
  });

  it('adds the height bonus when spawners are far apart vertically', async () => {
    const ground = await enrolledObject(world, 'spawner', ALICE);
    const sky = await enrolledObject(world, 'spawner', ALICE);
    await heartbeat(ground, { z: 20, declared: 50 });
    await heartbeat(sky, { z: 2000, declared: 50 });
    const caps = [
      Number((await heartbeat(ground, { z: 20, declared: 50 })).fields[0]),
      Number((await heartbeat(sky, { z: 2000, declared: 50 })).fields[0]),
    ];
    expect(caps[0]! + caps[1]!).toBe(19);
  });

  it('returns a silent spawner’s share to the others', async () => {
    const a = await enrolledObject(world, 'spawner', ALICE);
    const b = await enrolledObject(world, 'spawner', ALICE);
    await heartbeat(a, { declared: 50 });
    await heartbeat(b, { declared: 50 });
    world.advance(GAME.spawnerStaleSeconds + 1);
    expect((await heartbeat(a, { declared: 50 })).fields[0]).toBe('15');
  });

  it('honours an admin cap on the parcel', async () => {
    const spawner = await enrolledObject(world, 'spawner', ALICE);
    await heartbeat(spawner, { declared: 80 });
    world.db.prepare('UPDATE parcels SET manual_cap = 40 WHERE parcel_id = ?').run(PARCEL);
    expect((await heartbeat(spawner, { declared: 80 })).fields[0]).toBe('40');
  });

  it('rejects malformed reports', async () => {
    const spawner = await enrolledObject(world, 'spawner', ALICE);
    expect((await heartbeat(spawner, { parcel_id: 'nope' })).status).toBe(400);
    expect((await heartbeat(spawner, { area: -5 })).status).toBe(400);
    expect((await heartbeat(spawner, { declared: 100000 })).status).toBe(400);
  });
});

describe('minting cards', () => {
  let world: TestWorld;
  let spawner: FakeObject;
  const mint = (count: number) => spawner.post('/v1/spawner/mint', { count });

  beforeEach(async () => {
    world = createWorld();
    spawner = await enrolledObject(world, 'spawner', ALICE);
  });

  it('requires a recent heartbeat', async () => {
    expect((await mint(1)).fields[0]).toBe('NO_HEARTBEAT');
    await heartbeat(spawner);
    expect((await mint(1)).ok).toBe(true);
    world.advance(GAME.spawnerStaleSeconds + 1);
    expect((await mint(1)).fields[0]).toBe('NO_HEARTBEAT');
  });

  it('issues tokens with server-chosen values and stores only their hashes', async () => {
    await heartbeat(spawner);
    const reply = await mint(3);
    const cards = cardsOf(reply);
    expect(reply.fields[0]).toBe(String(GAME.cardTtlSeconds));
    expect(cards).toHaveLength(3);
    for (const card of cards) {
      expect(CARD_VALUES).toContain(card.value);
      expect(card.token.length).toBeGreaterThanOrEqual(24);
    }
    const stored = JSON.stringify(world.db.prepare('SELECT * FROM card_tokens').all());
    for (const card of cards) expect(stored).not.toContain(card.token);
  });

  it('refuses a batch larger than the limit', async () => {
    await heartbeat(spawner);
    expect((await mint(GAME.maxMintBatch + 1)).status).toBe(400);
  });

  it('never issues more than one minute’s allowance in a minute', async () => {
    await heartbeat(spawner);
    let issued = 0;
    for (let i = 0; i < 6; i++) issued += cardsOf(await mint(5)).length;
    expect(issued).toBe(6);

    world.advance(61);
    await heartbeat(spawner);
    expect(cardsOf(await mint(5))).toHaveLength(5);
  });

  it('never lets live cards exceed the cap, however often the spawner asks', async () => {
    await heartbeat(spawner, { declared: 4 });
    let issued = 0;
    for (let minute = 0; minute < 5; minute++) {
      issued += cardsOf(await mint(5)).length;
      issued += cardsOf(await mint(5)).length;
      world.advance(61);
      await heartbeat(spawner, { declared: 4 });
    }
    expect(issued).toBe(4);
    expect(world.deps.cards.liveCards(spawner.keyId)).toBe(4);
  });

  it('frees room when cards are collected or expire', async () => {
    await world.deps.cards.register(BOB, 'Bob', 'test');
    await heartbeat(spawner, { declared: 2 });
    const [first] = cardsOf(await mint(2));
    expect(cardsOf(await mint(1))).toHaveLength(0);

    expect((await collect(world, first!.token, BOB)).ok).toBe(true);
    expect(cardsOf(await mint(1))).toHaveLength(1);

    world.advance(GAME.cardTtlSeconds + 1);
    await heartbeat(spawner, { declared: 2 });
    expect(world.deps.cards.liveCards(spawner.keyId)).toBe(0);
    expect(cardsOf(await mint(2))).toHaveLength(2);
  });

  it('applies a neighbour’s arrival to the next mint without waiting for a heartbeat', async () => {
    await heartbeat(spawner, { area: 1024, declared: 50 });
    const neighbour = await enrolledObject(world, 'spawner', ALICE);
    await heartbeat(neighbour, { area: 1024, declared: 50 });
    const total = cardsOf(await mint(5)).length + cardsOf(await neighbour.post('/v1/spawner/mint', { count: 5 })).length;
    expect(total).toBe(4);
  });

  it('is refused to objects that are not spawners', async () => {
    const vendor = await enrolledObject(world, 'vendor', ALICE);
    expect((await vendor.post('/v1/spawner/mint', { count: 1 })).fields[0]).toBe('WRONG_KIND');
  });
});

describe('collecting cards', () => {
  let world: TestWorld;
  let spawner: FakeObject;
  let card: { token: string; value: number };

  beforeEach(async () => {
    world = createWorld();
    spawner = await enrolledObject(world, 'spawner', ALICE);
    await heartbeat(spawner);
    card = cardsOf(await spawner.post('/v1/spawner/mint', { count: 1 }))[0]!;
    world.deps.cards.register(BOB, 'Bob', 'test');
  });

  it('credits the card’s value to the collector', async () => {
    const reply = await collect(world, card.token, BOB);
    expect(reply.fields).toEqual([String(card.value), String(GAME.startingBalance + card.value)]);
    const line = world.deps.ledger.statement(BOB, 'FS')[0]!;
    expect(line).toMatchObject({ kind: 'card_collect', delta: card.value, refType: 'card' });
  });

  it('pays a card out exactly once when many avatars collect at the same moment', async () => {
    const avatars = Array.from({ length: 25 }, () => randomUUID());
    for (const avatar of avatars) world.deps.cards.register(avatar, undefined, 'test');
    const minted = world.deps.ledger.balance('sys:mint', 'FS');

    const replies = await Promise.all(avatars.map((avatar) => collect(world, card.token, avatar)));

    expect(replies.filter((r) => r.ok)).toHaveLength(1);
    expect(replies.filter((r) => r.fields[0] === 'GONE')).toHaveLength(24);
    expect(world.deps.ledger.balance('sys:mint', 'FS')).toBe(minted - card.value);
    expect(world.deps.ledger.integrityProblems()).toEqual([]);
  });

  it('refuses a second collection by the same avatar', async () => {
    expect((await collect(world, card.token, BOB)).ok).toBe(true);
    const again = await collect(world, card.token, BOB);
    expect(again.status).toBe(404);
    expect(again.fields[0]).toBe('GONE');
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance + card.value);
  });

  it('refuses an expired card', async () => {
    world.advance(GAME.cardTtlSeconds + 1);
    expect((await collect(world, card.token, BOB)).fields[0]).toBe('GONE');
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance);
  });

  it('refuses a made-up token', async () => {
    expect((await collect(world, 'not-a-real-token-000000000', BOB)).fields[0]).toBe('GONE');
  });

  it('leaves the card for someone else when the collector is not registered', async () => {
    const stranger = await collect(world, card.token, CAROL);
    expect(stranger.fields[0]).toBe('NOT_REGISTERED');
    expect((await collect(world, card.token, BOB)).ok).toBe(true);
  });

  it('leaves the card for someone else when the collector is disabled', async () => {
    world.deps.cards.register(CAROL, undefined, 'test');
    world.deps.accounts.setStatus(CAROL, 'disabled');
    expect((await collect(world, card.token, CAROL)).fields[0]).toBe('DISABLED');
    expect(world.deps.ledger.balance(CAROL, 'FS')).toBe(GAME.startingBalance);
    expect((await collect(world, card.token, BOB)).ok).toBe(true);
  });

  it('ignores a value sent by the card', async () => {
    const response = await world.app.request('/v1/card/collect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-SecondLife-Shard': 'Production' },
      body: `token=${card.token}&avatar=${BOB}&value=100000`,
    });
    expect((await response.text()).split('|')[1]).toBe(String(card.value));
    expect(world.deps.ledger.balance(BOB, 'FS')).toBe(GAME.startingBalance + card.value);
  });

  it('shows collected F$ on the account page', async () => {
    await collect(world, card.token, BOB);
    const terminal = await enrolledObject(world, 'terminal', ALICE);
    const link = (await terminal.post('/v1/login-link', { avatar: BOB })).fields[0]!;
    const login = await world.app.request(link.slice(BASE_URL.length), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL },
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const page = await (await world.app.request('/me', { headers: { Cookie: cookie } })).text();
    expect(page).toContain(`${GAME.startingBalance + card.value} F$`);
  });
});
