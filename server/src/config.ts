import { parseUuid } from './util/ids.ts';

export type Environment = 'development' | 'test' | 'production';

export interface Config {
  env: Environment;
  port: number;
  /** Public origin with no trailing slash, e.g. https://ffap.cash */
  baseUrl: string;
  dbPath: string;
  /** Build id -> build secret. An object may enroll only with a build listed here. */
  buildSecrets: ReadonlyMap<string, string>;
  adminAvatars: ReadonlySet<string>;
  /** Reject object requests that lack consistent X-SecondLife-* headers. */
  requireSlHeaders: boolean;
  /** Where the site's "FFAP Office" links go: a Second Life map link. */
  officeUrl: string;
}

const MIN_SECRET_LENGTH = 32;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const mode = env.FFAP_ENV ?? 'development';
  if (mode !== 'development' && mode !== 'test' && mode !== 'production') {
    throw new Error(`FFAP_ENV must be development, test or production (got "${mode}")`);
  }

  const port = Number(env.FFAP_PORT ?? '8787');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('FFAP_PORT must be a port number');
  }

  const baseUrl = (env.FFAP_BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');
  if (mode === 'production' && !baseUrl.startsWith('https://')) {
    throw new Error('FFAP_BASE_URL must be https in production');
  }

  const buildSecrets = new Map<string, string>();
  for (const pair of (env.FFAP_BUILD_SECRETS ?? '').split(',')) {
    if (!pair.trim()) continue;
    const eq = pair.indexOf('=');
    const id = eq === -1 ? '' : pair.slice(0, eq).trim();
    const secret = eq === -1 ? '' : pair.slice(eq + 1).trim();
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(id)) {
      throw new Error('FFAP_BUILD_SECRETS entries must look like id=secret');
    }
    if (secret.length < MIN_SECRET_LENGTH || secret.includes('CHANGE_ME')) {
      if (mode === 'production') {
        throw new Error(`Build secret "${id}" is a placeholder or shorter than ${MIN_SECRET_LENGTH} characters`);
      }
    }
    buildSecrets.set(id, secret);
  }
  if (mode === 'production' && buildSecrets.size === 0) {
    throw new Error('FFAP_BUILD_SECRETS must list at least one build in production');
  }

  const adminAvatars = new Set<string>();
  for (const raw of (env.FFAP_ADMIN_AVATARS ?? '').split(',')) {
    if (!raw.trim()) continue;
    const key = parseUuid(raw);
    if (!key) throw new Error(`FFAP_ADMIN_AVATARS contains an invalid key: "${raw.trim()}"`);
    adminAvatars.add(key);
  }

  const officeUrl = env.FFAP_OFFICE_URL ?? 'https://maps.secondlife.com/secondlife/Fenfarg/146/27/64';
  if (!/^https:\/\/maps\.secondlife\.com\/secondlife\/[A-Za-z0-9%+._~/-]+$/.test(officeUrl)) {
    throw new Error('FFAP_OFFICE_URL must be a link starting with https://maps.secondlife.com/secondlife/');
  }

  return {
    env: mode,
    port,
    baseUrl,
    dbPath: env.FFAP_DB_PATH ?? 'data/ffap.sqlite',
    buildSecrets,
    adminAvatars,
    requireSlHeaders: mode === 'production' || env.FFAP_REQUIRE_SL_HEADERS === 'true',
    officeUrl,
  };
}
