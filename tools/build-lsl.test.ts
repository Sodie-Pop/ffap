import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildScript,
  placeholderValues,
  redactedValues,
  secretLines,
  validateSettings,
  type BuildSettings,
} from './build-lsl.ts';

const settings: BuildSettings = {
  apiBase: 'https://ffap.cash/',
  buildId: 'r1',
  buildSecret: 'abcdefghijklmnopqrstuvwxyz0123456789ABCD',
};

const libs: Record<string, string> = {
  'core.lsl': 'string API = "@@API_BASE@@";\n//#include "util.lsl"\n',
  'util.lsl': 'integer two() { return 2; }\n',
  'loop_a.lsl': '//#include "loop_b.lsl"\n',
  'loop_b.lsl': '//#include "loop_a.lsl"\n',
};
const readLib = (name: string): string => {
  const text = libs[name];
  if (text === undefined) throw new Error(`no such fragment: ${name}`);
  return text;
};

describe('the real scripts', () => {
  const root = join(import.meta.dirname, '..', 'lsl');
  const values = placeholderValues(settings);
  const build = (file: string) =>
    buildScript(readFileSync(join(root, 'src', file), 'utf8'), (name) => readFileSync(join(root, 'lib', name), 'utf8'), values);
  const sources = readdirSync(join(root, 'src')).filter((f) => f.endsWith('.lsl'));
  // Scripts that never sign a request. They must not contain the build secret:
  // cards and packs end up owned by other people, and the zone tool talks to no server.
  const unsignedScripts = ['card.lsl', 'token_pack.lsl', 'zone_tool.lsl'];
  const signedScripts = sources.filter((f) => !unsignedScripts.includes(f));

  it('all build with nothing left to fill in', () => {
    expect(sources).toEqual(expect.arrayContaining([...unsignedScripts, 'terminal.lsl', 'spawner.lsl', 'vendor.lsl']));
    for (const file of sources) {
      const out = build(file);
      expect(out, file).not.toContain('@@');
      expect(out, file).not.toContain('#include');
      expect(out.split('{').length, `${file} braces`).toBe(out.split('}').length);
    }
  });

  it('initialises every key global', () => {
    // In LSL an uninitialised key is an empty string, not NULL_KEY, so a check such as
    // `gReq != NULL_KEY` is true from the start. That silently stopped the spawner minting.
    for (const file of sources) {
      const bare = build(file).match(/^key\s+\w+\s*;.*$/gm) ?? [];
      expect(bare, file).toEqual([]);
    }
  });

  it('keeps every secret out of the scripts that do not sign', () => {
    for (const file of unsignedScripts) {
      const out = build(file);
      expect(out, file).not.toContain(settings.buildSecret);
      expect(out, file).not.toContain(values.LSD_PASS);
      expect(out, file).not.toContain('llHMAC');
      expect(out, file).not.toContain('ffap_unenrolled');
    }
  });

  it('can build copies with no secret in them that become the real script when two lines are pasted', () => {
    const lines = secretLines(values);
    for (const file of signedScripts) {
      const real = build(file);
      const redacted = buildScript(
        readFileSync(join(root, 'src', file), 'utf8'),
        (name) => readFileSync(join(root, 'lib', name), 'utf8'),
        redactedValues(values),
      );
      expect(redacted, file).not.toContain(settings.buildSecret);
      expect(redacted, file).not.toContain(values.LSD_PASS);

      const placeholderLines = secretLines(redactedValues(values));
      expect(redacted, file).toContain(placeholderLines);
      expect(redacted.replace(placeholderLines, lines), file).toBe(real);
    }
  });

  it('gives signing scripts the enrollment state exactly once, after their own states', () => {
    for (const file of signedScripts) {
      const out = build(file);
      expect(out.match(/^state ffap_unenrolled/gm), file).toHaveLength(1);
      expect(out.indexOf('state ffap_unenrolled\n'), file).toBeGreaterThan(out.indexOf('\ndefault\n'));
      expect(out, file).toContain(settings.buildSecret);
      expect(out, file).toMatch(/string\s+FFAP_KIND = "(terminal|spawner|vendor|seller)";/);
    }
  });
});

describe('LSL build', () => {
  it('inlines fragments, including nested ones, and fills placeholders', () => {
    const out = buildScript(
      '//#include "core.lsl"\ndefault { state_entry() { llOwnerSay(API + "@@BUILD_ID@@"); } }',
      readLib,
      placeholderValues(settings),
    );
    expect(out).toContain('string API = "https://ffap.cash";');
    expect(out).toContain('integer two() { return 2; }');
    expect(out).toContain('llOwnerSay(API + "r1")');
    expect(out).not.toContain('#include');
    expect(out).not.toContain('@@');
  });

  it('includes a fragment only once', () => {
    const out = buildScript('//#include "util.lsl"\n//#include "core.lsl"\n', readLib, placeholderValues(settings));
    expect(out.match(/integer two\(\)/g)).toHaveLength(1);
  });

  it('fails on a missing fragment, an include cycle or an unknown placeholder', () => {
    const values = placeholderValues(settings);
    expect(() => buildScript('//#include "nope.lsl"', readLib, values)).toThrow(/no such fragment/);
    expect(() => buildScript('//#include "loop_a.lsl"', readLib, values)).toThrow(/include cycle/);
    expect(() => buildScript('string x = "@@NOT_A_THING@@";', readLib, values)).toThrow(/unknown placeholder/);
  });

  it('derives a linkset-data password that differs from the build secret and changes with it', () => {
    const a = placeholderValues(settings).LSD_PASS!;
    const b = placeholderValues({ ...settings, buildSecret: settings.buildSecret + 'x' }).LSD_PASS!;
    expect(a).toHaveLength(32);
    expect(a).not.toBe(b);
    expect(settings.buildSecret).not.toContain(a);
  });

  it('refuses settings that would produce a broken or unsafe script', () => {
    expect(() => validateSettings(settings)).not.toThrow();
    expect(() => validateSettings({ ...settings, apiBase: 'http://ffap.cash' })).toThrow(/https/);
    expect(() => validateSettings({ ...settings, apiBase: 'https://ffap.cash/api' })).toThrow(/https origin/);
    expect(() => validateSettings({ ...settings, buildId: 'has space' })).toThrow(/buildId/);
    expect(() => validateSettings({ ...settings, buildSecret: 'short' })).toThrow(/at least 32/);
    expect(() => validateSettings({ ...settings, buildSecret: 'a"'.repeat(20) })).toThrow(/quotes/);
  });
});
