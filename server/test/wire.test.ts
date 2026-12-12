import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { ApiError, decodeField, encodeField, errLine, Form, okLine } from '../src/protocol/wire.ts';

describe('wire format', () => {
  it('escapes the characters that would break a one-line reply', () => {
    const tricky = 'Bob | 100% "sure"\r\nERR|FAKE';
    const line = okLine(tricky, 5);
    expect(line.split('|')).toHaveLength(3);
    expect(line).not.toMatch(/[\r\n]/);
    expect(decodeField(line.split('|')[1]!)).toBe(tricky);
  });

  it('leaves ordinary text readable', () => {
    expect(encodeField('https://ffap.cash/login/abc_DEF-123')).toBe('https://ffap.cash/login/abc_DEF-123');
    expect(okLine('a', 2, 'c')).toBe('OK|a|2|c');
    expect(errLine('BAD_CODE', 'Try again')).toBe('ERR|BAD_CODE|Try again');
  });

  it('reads and validates form fields', () => {
    const form = new Form('avatar=A0000000-0000-4000-8000-000000000001&count=7&kind=spawner&blank=');
    expect(form.uuid('avatar')).toBe('a0000000-0000-4000-8000-000000000001');
    expect(form.integer('count', 1, 10)).toBe(7);
    expect(form.oneOf('kind', ['spawner', 'vendor'] as const)).toBe('spawner');
    expect(form.optional('blank')).toBeUndefined();
    expect(form.optional('missing')).toBeUndefined();
  });

  it('rejects bad form fields', () => {
    const form = new Form(
      'avatar=not-a-key&null=00000000-0000-0000-0000-000000000000&count=11&frac=1.5&kind=admin&long=' + 'x'.repeat(300),
    );
    for (const read of [
      () => form.uuid('avatar'),
      () => form.uuid('null'),
      () => form.integer('count', 1, 10),
      () => form.integer('frac', 0, 10),
      () => form.oneOf('kind', ['spawner', 'vendor'] as const),
      () => form.string('long'),
      () => form.string('missing'),
    ]) {
      expect(read).toThrow(ApiError);
    }
  });
});

describe('configuration', () => {
  const production = {
    FFAP_ENV: 'production',
    FFAP_BASE_URL: 'https://ffap.cash/',
    FFAP_BUILD_SECRETS: 'r1=0123456789abcdef0123456789abcdef0123',
    FFAP_ADMIN_AVATARS: 'A0000000-0000-4000-8000-000000000001',
  };

  it('loads a production configuration', () => {
    const config = loadConfig(production);
    expect(config.baseUrl).toBe('https://ffap.cash');
    expect(config.requireSlHeaders).toBe(true);
    expect(config.buildSecrets.get('r1')).toBe('0123456789abcdef0123456789abcdef0123');
    expect(config.adminAvatars.has('a0000000-0000-4000-8000-000000000001')).toBe(true);
  });

  it('refuses unsafe production settings', () => {
    expect(() => loadConfig({ ...production, FFAP_BASE_URL: 'http://ffap.cash' })).toThrow(/https/);
    expect(() => loadConfig({ ...production, FFAP_BUILD_SECRETS: '' })).toThrow(/at least one build/);
    expect(() => loadConfig({ ...production, FFAP_BUILD_SECRETS: 'r1=short' })).toThrow(/placeholder or shorter/);
    expect(() =>
      loadConfig({ ...production, FFAP_BUILD_SECRETS: 'r1=CHANGE_ME_GENERATE_A_RANDOM_VALUE_AT_LEAST_32_CHARS' }),
    ).toThrow(/placeholder/);
    expect(() => loadConfig({ ...production, FFAP_ADMIN_AVATARS: 'nobody' })).toThrow(/invalid key/);
  });
});
