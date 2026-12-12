import type { Hono } from 'hono';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { migrate, openDb, type Db } from '../src/db/db.ts';
import { createDeps, type Deps } from '../src/deps.ts';

export const BUILD_ID = 'test1';
export const BUILD_SECRET = 'test-build-secret-0123456789abcdefghij';
export const BASE_URL = 'https://ffap.test';

export const ALICE = 'a0000000-0000-4000-8000-000000000001';
export const BOB = 'b0000000-0000-4000-8000-000000000002';
export const CAROL = 'c0000000-0000-4000-8000-000000000003';

export interface TestWorld {
  app: Hono;
  db: Db;
  deps: Deps;
  config: Config;
  /** Current fake time, Unix seconds. */
  time(): number;
  advance(seconds: number): void;
}

export function createWorld(overrides: Partial<Config> = {}): TestWorld {
  let now = 1_800_000_000;
  const config: Config = {
    env: 'test',
    port: 0,
    baseUrl: BASE_URL,
    dbPath: ':memory:',
    buildSecrets: new Map([[BUILD_ID, BUILD_SECRET]]),
    adminAvatars: new Set(),
    requireSlHeaders: true,
    officeUrl: 'https://maps.secondlife.com/secondlife/Fenfarg/146/27/64',
    ...overrides,
  };
  const db = openDb(':memory:');
  migrate(db);
  const deps = createDeps(config, db, () => now);
  return {
    app: createApp(deps),
    db,
    deps,
    config,
    time: () => now,
    advance: (seconds) => {
      now += seconds;
    },
  };
}
