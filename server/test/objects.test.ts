import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { signingString } from '../src/auth/objects.ts';
import { hmacBase64 } from '../src/util/crypto.ts';
import { ALICE, BOB, createWorld, type TestWorld } from './helpers.ts';
import { enrolledObject, FakeObject } from './lsl-client.ts';

describe('enrollment', () => {
  let world: TestWorld;
  beforeEach(() => {
    world = createWorld();
  });

  it('gives an object its own key in exchange for a code and a build proof', async () => {
    const spawner = new FakeObject(world, 'spawner', ALICE);
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const reply = await spawner.enroll(code);

    expect(reply.ok).toBe(true);
    expect(spawner.keyId).not.toBe('');
    expect(spawner.secret.length).toBeGreaterThanOrEqual(40);
    const row = world.deps.objects.get(spawner.keyId)!;
    expect(row).toMatchObject({ kind: 'spawner', owner_key: ALICE, object_key: spawner.objectKey, status: 'active' });
  });

  it('accepts the code however the owner typed it', async () => {
    const spawner = new FakeObject(world, 'spawner', ALICE);
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const reply = await spawner.enroll(` ${code.toLowerCase().replace('-', ' ')} `);
    expect(reply.ok).toBe(true);
  });

  it('uses a code only once', async () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    expect((await new FakeObject(world, 'spawner', ALICE).enroll(code)).ok).toBe(true);
    const second = await new FakeObject(world, 'spawner', ALICE).enroll(code);
    expect(second.fields[0]).toBe('BAD_CODE');
  });

  it('rejects an expired code', async () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    world.advance(15 * 60 + 1);
    const reply = await new FakeObject(world, 'spawner', ALICE).enroll(code);
    expect(reply.fields[0]).toBe('BAD_CODE');
  });

  it('rejects a code issued to a different avatar', async () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const reply = await new FakeObject(world, 'spawner', BOB).enroll(code);
    expect(reply.fields[0]).toBe('BAD_CODE');
  });

  it('rejects a code issued for a different kind of object', async () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const reply = await new FakeObject(world, 'terminal', ALICE).enroll(code);
    expect(reply.fields[0]).toBe('BAD_CODE');
  });

  it('rejects a proof made with the wrong build secret, and leaves the code usable', async () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const forged = await new FakeObject(world, 'spawner', ALICE).enroll(code, {
      buildSecret: 'not-the-real-build-secret-0000000000000',
    });
    expect(forged.status).toBe(403);
    expect(forged.fields[0]).toBe('BAD_PROOF');
    expect((await new FakeObject(world, 'spawner', ALICE).enroll(code)).ok).toBe(true);
  });

  it('rejects a build that is not on the accepted list', async () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const reply = await new FakeObject(world, 'spawner', ALICE).enroll(code, { buildId: 'retired' });
    expect(reply.fields[0]).toBe('BAD_BUILD');
  });

  it('rejects a stale enrollment timestamp', async () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const reply = await new FakeObject(world, 'spawner', ALICE).enroll(code, { ts: world.time() - 600 });
    expect(reply.fields[0]).toBe('STALE');
  });

  it('rejects enrollment whose simulator headers disagree with the body', async () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const reply = await new FakeObject(world, 'spawner', ALICE).enroll(code, {
      headers: { 'X-SecondLife-Owner-Key': BOB },
    });
    expect(reply.fields[0]).toBe('KEY_MISMATCH');
  });

  it('rejects enrollment without Second Life headers', async () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const reply = await new FakeObject(world, 'spawner', ALICE).enroll(code, {
      headers: { 'X-SecondLife-Shard': undefined },
    });
    expect(reply.fields[0]).toBe('NOT_SECOND_LIFE');
  });

  it('stores only a hash of the code', () => {
    const { code } = world.deps.objects.issueCode('spawner', ALICE, 'test');
    const dump = JSON.stringify(world.db.prepare('SELECT * FROM enrollment_codes').all());
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(code.replace('-', ''));
  });
});

describe('signed requests', () => {
  let world: TestWorld;
  let terminal: FakeObject;
  beforeEach(async () => {
    world = createWorld();
    terminal = await enrolledObject(world, 'terminal', ALICE);
  });

  it('accepts a correctly signed request', async () => {
    const reply = await terminal.post('/v1/ping');
    expect(reply).toMatchObject({ status: 200, ok: true, fields: [String(world.time()), 'terminal'] });
  });

  it('rejects a request with no signature', async () => {
    const reply = await terminal.post('/v1/ping', {}, { headers: { 'X-FFAP-Auth': undefined } });
    expect(reply.status).toBe(401);
    expect(reply.fields[0]).toBe('UNSIGNED');
  });

  it('rejects a wrong signature', async () => {
    const reply = await terminal.post('/v1/ping', {}, { signWith: 'some-other-secret' });
    expect(reply.status).toBe(401);
    expect(reply.fields[0]).toBe('BAD_SIGNATURE');
  });

  it('gives the same answer for an unknown key id as for a bad signature', async () => {
    const stranger = new FakeObject(world, 'terminal', ALICE);
    stranger.keyId = 'no-such-key';
    stranger.secret = 'whatever';
    const reply = await stranger.post('/v1/ping');
    expect(reply.status).toBe(401);
    expect(reply.fields[0]).toBe('BAD_SIGNATURE');
  });

  it('rejects a body changed after signing', async () => {
    const other = await enrolledObject(world, 'spawner', BOB);
    // Sign a link request for BOB, then send ALICE in the body.
    const ts = String(world.time());
    const nonce = randomUUID();
    const signature = hmacBase64(other.secret, signingString('POST', '/v1/login-link', ts, nonce, `avatar=${BOB}`));
    const reply = await other.post('/v1/login-link', { avatar: ALICE }, { ts: Number(ts), nonce, signature });
    expect(reply.fields[0]).toBe('BAD_SIGNATURE');
  });

  it('rejects a signature made for a different path', async () => {
    const ts = String(world.time());
    const nonce = randomUUID();
    const signature = hmacBase64(terminal.secret, signingString('POST', '/v1/ping', ts, nonce, `avatar=${BOB}`));
    const reply = await terminal.post('/v1/login-link', { avatar: BOB }, { ts: Number(ts), nonce, signature });
    expect(reply.fields[0]).toBe('BAD_SIGNATURE');
  });

  it('rejects a replayed request', async () => {
    const nonce = randomUUID();
    expect((await terminal.post('/v1/ping', {}, { nonce })).ok).toBe(true);
    const replay = await terminal.post('/v1/ping', {}, { nonce });
    expect(replay.status).toBe(401);
    expect(replay.fields[0]).toBe('REPLAY');
  });

  it('rejects timestamps outside the window, in either direction', async () => {
    expect((await terminal.post('/v1/ping', {}, { ts: world.time() - 121 })).fields[0]).toBe('STALE');
    expect((await terminal.post('/v1/ping', {}, { ts: world.time() + 121 })).fields[0]).toBe('STALE');
    expect((await terminal.post('/v1/ping', {}, { ts: world.time() - 119 })).ok).toBe(true);
  });

  it('rejects a revoked object', async () => {
    world.deps.objects.revoke(terminal.keyId, 'test');
    const reply = await terminal.post('/v1/ping');
    expect(reply.status).toBe(403);
    expect(reply.fields[0]).toBe('REVOKED');
  });

  it('rejects a signed request that lacks Second Life headers', async () => {
    const reply = await terminal.post('/v1/ping', {}, { headers: { 'X-SecondLife-Owner-Key': undefined } });
    expect(reply.fields[0]).toBe('NOT_SECOND_LIFE');
  });

  it('rejects an object whose owner changed', async () => {
    const reply = await terminal.post('/v1/ping', {}, { headers: { 'X-SecondLife-Owner-Key': BOB } });
    expect(reply.fields[0]).toBe('OWNER_CHANGED');
  });

  it('follows an object that was re-rezzed with a new object key', async () => {
    terminal.objectKey = randomUUID();
    expect((await terminal.post('/v1/ping')).ok).toBe(true);
    expect(world.deps.objects.get(terminal.keyId)!.object_key).toBe(terminal.objectKey);
  });

  it('prunes replay records once they are outside the window', async () => {
    await terminal.post('/v1/ping');
    world.advance(600);
    world.deps.objects.prune();
    expect((world.db.prepare('SELECT COUNT(*) AS n FROM request_nonces').get() as { n: number }).n).toBe(0);
  });
});

describe('object permissions', () => {
  let world: TestWorld;
  beforeEach(() => {
    world = createWorld();
  });

  it('lets only a terminal hand out enrollment codes', async () => {
    const terminal = await enrolledObject(world, 'terminal', ALICE);
    const spawner = await enrolledObject(world, 'spawner', BOB);

    const refused = await spawner.post('/v1/enroll-code', { kind: 'spawner', avatar: BOB });
    expect(refused.fields[0]).toBe('WRONG_KIND');

    const issued = await terminal.post('/v1/enroll-code', { kind: 'vendor', avatar: BOB });
    expect(issued.ok).toBe(true);
    const vendor = new FakeObject(world, 'vendor', BOB);
    expect((await vendor.enroll(issued.fields[0]!)).ok).toBe(true);
  });

  it('never lets a terminal hand out codes for trusted object kinds', async () => {
    const terminal = await enrolledObject(world, 'terminal', ALICE);
    for (const kind of ['terminal', 'seller']) {
      const reply = await terminal.post('/v1/enroll-code', { kind, avatar: BOB });
      expect(reply.status).toBe(400);
    }
  });

  it('lets a non-terminal request a login link only for its owner', async () => {
    const spawner = await enrolledObject(world, 'spawner', BOB);
    expect((await spawner.post('/v1/login-link', { avatar: ALICE })).fields[0]).toBe('OWNER_ONLY');
    expect((await spawner.post('/v1/login-link', { avatar: BOB })).ok).toBe(true);
  });
});
