import { beforeEach, describe, expect, it } from 'vitest';
import { ALICE, BASE_URL, BOB, createWorld, type TestWorld } from './helpers.ts';
import { enrolledObject, type FakeObject } from './lsl-client.ts';

const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL };

function sessionCookie(response: Response): string {
  const header = response.headers.get('set-cookie') ?? '';
  return header.split(';')[0] ?? '';
}

describe('portal sign-in', () => {
  let world: TestWorld;
  let terminal: FakeObject;

  async function loginPath(avatar: string): Promise<string> {
    const reply = await terminal.post('/v1/login-link', { avatar });
    expect(reply.ok).toBe(true);
    expect(reply.fields[0]!.startsWith(`${BASE_URL}/login/`)).toBe(true);
    return reply.fields[0]!.slice(BASE_URL.length);
  }

  async function signIn(avatar: string): Promise<string> {
    const response = await world.app.request(await loginPath(avatar), { method: 'POST', headers: FORM });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/me');
    return sessionCookie(response);
  }

  beforeEach(async () => {
    world = createWorld();
    terminal = await enrolledObject(world, 'terminal', ALICE);
  });

  it('signs an avatar in through a link issued in world', async () => {
    world.deps.accounts.ensure(BOB, 'Bob Resident');
    world.deps.ledger.mint(BOB, 'FS', 125, { kind: 'test', actor: 'test' });

    const cookie = await signIn(BOB);
    const page = await world.app.request('/me', { headers: { Cookie: cookie } });
    const body = await page.text();
    expect(page.status).toBe(200);
    expect(body).toContain('Bob Resident');
    expect(body).toContain('125 F$');
  });

  it('does not use the link up when it is only opened', async () => {
    const path = await loginPath(BOB);
    for (let i = 0; i < 3; i++) {
      const preview = await world.app.request(path);
      expect(preview.status).toBe(200);
      expect(preview.headers.get('set-cookie')).toBeNull();
    }
    const response = await world.app.request(path, { method: 'POST', headers: FORM });
    expect(response.status).toBe(303);
  });

  it('accepts a login link only once', async () => {
    const path = await loginPath(BOB);
    expect((await world.app.request(path, { method: 'POST', headers: FORM })).status).toBe(303);
    const again = await world.app.request(path, { method: 'POST', headers: FORM });
    expect(again.status).toBe(404);
    expect(again.headers.get('set-cookie')).toBeNull();
  });

  it('rejects a login link after five minutes', async () => {
    const path = await loginPath(BOB);
    world.advance(301);
    expect((await world.app.request(path)).status).toBe(404);
    expect((await world.app.request(path, { method: 'POST', headers: FORM })).status).toBe(404);
  });

  it('rejects a login posted from another site', async () => {
    const path = await loginPath(BOB);
    const response = await world.app.request(path, {
      method: 'POST',
      headers: { ...FORM, Origin: 'https://evil.example' },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('sets a locked-down session cookie and stores only its hash', async () => {
    const response = await world.app.request(await loginPath(BOB), { method: 'POST', headers: FORM });
    const header = response.headers.get('set-cookie')!;
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/SameSite=Lax/i);
    const value = sessionCookie(response).split('=')[1]!;
    expect(JSON.stringify(world.db.prepare('SELECT * FROM sessions').all())).not.toContain(value);
  });

  it('marks the cookie Secure in production', async () => {
    const production = createWorld({ env: 'production' });
    const prodTerminal = await enrolledObject(production, 'terminal', ALICE);
    const reply = await prodTerminal.post('/v1/login-link', { avatar: BOB });
    const response = await production.app.request(reply.fields[0]!.slice(BASE_URL.length), {
      method: 'POST',
      headers: FORM,
    });
    expect(response.headers.get('set-cookie')).toMatch(/Secure/i);
  });

  it('sends visitors without a session away from the account page', async () => {
    const response = await world.app.request('/me');
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/signed-out');
  });

  it('expires a session after a day', async () => {
    const cookie = await signIn(BOB);
    world.advance(24 * 60 * 60 + 1);
    expect((await world.app.request('/me', { headers: { Cookie: cookie } })).status).toBe(303);
  });

  it('signs out only with the session form token', async () => {
    const cookie = await signIn(BOB);

    const forged = await world.app.request('/logout', {
      method: 'POST',
      headers: { ...FORM, Cookie: cookie },
      body: '_csrf=guess',
    });
    expect(forged.status).toBe(403);
    expect((await world.app.request('/me', { headers: { Cookie: cookie } })).status).toBe(200);

    const page = await (await world.app.request('/me', { headers: { Cookie: cookie } })).text();
    const csrf = /name="_csrf" value="([^"]+)"/.exec(page)![1]!;
    const done = await world.app.request('/logout', {
      method: 'POST',
      headers: { ...FORM, Cookie: cookie },
      body: `_csrf=${encodeURIComponent(csrf)}`,
    });
    expect(done.status).toBe(303);
    expect((await world.app.request('/me', { headers: { Cookie: cookie } })).status).toBe(303);
  });

  it('escapes names supplied from in world', async () => {
    world.deps.accounts.ensure(BOB, '<script>alert(1)</script>');
    const cookie = await signIn(BOB);
    const body = await (await world.app.request('/me', { headers: { Cookie: cookie } })).text();
    expect(body).not.toContain('<script>alert(1)</script>');
    expect(body).toContain('&lt;script&gt;');
  });

  it('sends security headers on pages', async () => {
    const response = await world.app.request('/');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });
});
