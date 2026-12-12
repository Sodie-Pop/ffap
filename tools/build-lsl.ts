/**
 * Builds the LSL scripts that go in world.
 *
 * LSL has no include mechanism, so shared code lives in lsl/lib and is inlined here:
 *
 *     //#include "core.lsl"
 *
 * Build settings come from lsl/build.local.json (never committed) and replace
 * @@NAME@@ placeholders. Output goes to lsl/dist, which is also never committed
 * because it contains the build secret.
 *
 *     npm run build:lsl
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface BuildSettings {
  /** Public origin of the server, no trailing slash, e.g. https://ffap.cash */
  apiBase: string;
  /** Must match an id in the server's FFAP_BUILD_SECRETS. */
  buildId: string;
  /** Must match that id's secret on the server. */
  buildSecret: string;
}

const INCLUDE = /^[ \t]*\/\/#include\s+"([A-Za-z0-9_.-]+)"[ \t]*$/;
const PLACEHOLDER = /@@([A-Z_]+)@@/g;

/** Values available as @@NAME@@ in LSL sources. */
export function placeholderValues(settings: BuildSettings): Record<string, string> {
  return {
    API_BASE: settings.apiBase.replace(/\/+$/, ''),
    BUILD_ID: settings.buildId,
    BUILD_SECRET: settings.buildSecret,
    // Password for the object's protected linkset data. Derived, so it changes with the build secret.
    LSD_PASS: createHash('sha256').update(`ffap-lsd:${settings.buildSecret}`).digest('base64url').slice(0, 32),
  };
}

export function validateSettings(settings: BuildSettings): void {
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(settings.apiBase.replace(/\/+$/, ''))) {
    throw new Error('apiBase must be an https origin such as https://ffap.cash');
  }
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(settings.buildId)) {
    throw new Error('buildId must be 1-32 letters, digits, dots, dashes or underscores');
  }
  if (settings.buildSecret.length < 32 || settings.buildSecret.includes('CHANGE_ME')) {
    throw new Error('buildSecret must be a random value of at least 32 characters');
  }
  if (/["\\\n\r]/.test(settings.buildSecret)) {
    throw new Error('buildSecret must not contain quotes, backslashes or line breaks');
  }
}

/**
 * Inlines includes and fills placeholders in one script.
 * `readLib` returns the text of a file in lsl/lib. Each fragment is included at most once.
 */
export function buildScript(
  source: string,
  readLib: (name: string) => string,
  values: Record<string, string>,
): string {
  const included = new Set<string>();

  const expand = (text: string, trail: string[]): string =>
    text
      .split(/\r?\n/)
      .map((line) => {
        const match = INCLUDE.exec(line);
        if (!match) return line;
        const name = match[1]!;
        if (trail.includes(name)) throw new Error(`include cycle: ${[...trail, name].join(' -> ')}`);
        if (included.has(name)) return `// (${name} already included)`;
        included.add(name);
        return [`// ---- begin ${name} ----`, expand(readLib(name), [...trail, name]).trimEnd(), `// ---- end ${name} ----`].join('\n');
      })
      .join('\n');

  return expand(source, []).replace(PLACEHOLDER, (whole, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`unknown placeholder ${whole}`);
    return value;
  });
}

function main(): void {
  const root = join(import.meta.dirname, '..', 'lsl');
  const settingsPath = join(root, 'build.local.json');
  if (!existsSync(settingsPath)) {
    throw new Error('lsl/build.local.json is missing. Copy lsl/build.example.json and fill it in.');
  }
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as BuildSettings;
  validateSettings(settings);
  const values = placeholderValues(settings);

  const srcDir = join(root, 'src');
  const outDir = join(root, 'dist');
  mkdirSync(outDir, { recursive: true });

  const sources = existsSync(srcDir) ? readdirSync(srcDir).filter((f) => f.endsWith('.lsl')).sort() : [];
  for (const file of sources) {
    const built = buildScript(
      readFileSync(join(srcDir, file), 'utf8'),
      (name) => readFileSync(join(root, 'lib', name), 'utf8'),
      values,
    );
    writeFileSync(join(outDir, file), `// FFAP build ${settings.buildId}. Generated file: edit lsl/src instead.\n${built}\n`);
    console.log(`built lsl/dist/${file}`);
  }
  console.log(`${sources.length} script(s) built for ${values.API_BASE}, build ${settings.buildId}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
