import { Accounts } from './accounts/accounts.ts';
import { Admin } from './admin/admin.ts';
import { AdminAuth } from './auth/admin.ts';
import { ObjectAuth } from './auth/objects.ts';
import { Sessions } from './auth/sessions.ts';
import type { Config } from './config.ts';
import type { Db } from './db/db.ts';
import { CardGame } from './game/cards.ts';
import { Ledger } from './ledger/ledger.ts';
import { Shop } from './shop/shop.ts';
import { systemClock, type Clock } from './util/ids.ts';

/** Everything a request handler needs. Built once at start-up, and per test. */
export interface Deps {
  config: Config;
  db: Db;
  now: Clock;
  ledger: Ledger;
  accounts: Accounts;
  objects: ObjectAuth;
  sessions: Sessions;
  cards: CardGame;
  adminAuth: AdminAuth;
  admin: Admin;
  shop: Shop;
}

export function createDeps(config: Config, db: Db, now: Clock = systemClock): Deps {
  const ledger = new Ledger(db, now);
  const accounts = new Accounts(db, now);
  const objects = new ObjectAuth(db, config, now);
  return {
    config,
    db,
    now,
    ledger,
    accounts,
    objects,
    sessions: new Sessions(db, now),
    cards: new CardGame(db, ledger, accounts, now),
    adminAuth: new AdminAuth(db, config, now),
    admin: new Admin(db, ledger, accounts, objects, now),
    shop: new Shop(db, ledger, accounts, now, (avatarKey) => config.adminAvatars.has(avatarKey)),
  };
}
