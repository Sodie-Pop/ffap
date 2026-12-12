/**
 * Schema migrations, applied in order and never edited once released.
 * Add a new entry to change the schema.
 */
export interface Migration {
  id: number;
  name: string;
  sql: string;
  /**
   * Set when the migration drops and recreates a table that others reference. It then runs
   * with foreign keys switched off, and the references are checked before it is committed.
   */
  rebuildsTables?: boolean;
}

export const migrations: Migration[] = [
  {
    id: 1,
    name: 'core',
    sql: `
      -- Players and anyone else who holds a balance. Times are Unix seconds.
      CREATE TABLE accounts (
        avatar_key   TEXT PRIMARY KEY CHECK (length(avatar_key) = 36),
        display_name TEXT,
        status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        created_at   INTEGER NOT NULL
      ) STRICT;

      -- Cached balance per account and currency. The ledger is the source of truth.
      -- System accounts ("sys:...") are the other side of mints and burns and may go negative.
      CREATE TABLE balances (
        account  TEXT NOT NULL,
        currency TEXT NOT NULL CHECK (currency IN ('FS', 'TOKEN')),
        amount   INTEGER NOT NULL CHECK (amount >= 0 OR account LIKE 'sys:%'),
        PRIMARY KEY (account, currency)
      ) STRICT, WITHOUT ROWID;

      -- Append-only double-entry ledger. Entries of one transaction sum to zero per currency.
      CREATE TABLE ledger_tx (
        id       INTEGER PRIMARY KEY,
        ts       INTEGER NOT NULL,
        kind     TEXT NOT NULL,
        actor    TEXT NOT NULL,
        ref_type TEXT,
        ref_id   TEXT,
        memo     TEXT,
        idem_key TEXT UNIQUE
      ) STRICT;

      CREATE TABLE ledger_entry (
        tx_id    INTEGER NOT NULL REFERENCES ledger_tx (id),
        account  TEXT NOT NULL,
        currency TEXT NOT NULL CHECK (currency IN ('FS', 'TOKEN')),
        delta    INTEGER NOT NULL CHECK (delta != 0),
        PRIMARY KEY (tx_id, account, currency)
      ) STRICT, WITHOUT ROWID;

      CREATE INDEX ledger_entry_by_account ON ledger_entry (account, currency, tx_id);
      CREATE INDEX ledger_tx_by_ref ON ledger_tx (ref_type, ref_id);

      CREATE TRIGGER ledger_tx_no_update BEFORE UPDATE ON ledger_tx
        BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
      CREATE TRIGGER ledger_tx_no_delete BEFORE DELETE ON ledger_tx
        BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
      CREATE TRIGGER ledger_entry_no_update BEFORE UPDATE ON ledger_entry
        BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
      CREATE TRIGGER ledger_entry_no_delete BEFORE DELETE ON ledger_entry
        BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;

      -- In-world objects that may call the API. Each has its own signing secret.
      CREATE TABLE objects (
        key_id      TEXT PRIMARY KEY,
        kind        TEXT NOT NULL CHECK (kind IN ('terminal', 'spawner', 'vendor', 'seller')),
        secret      TEXT NOT NULL,
        owner_key   TEXT NOT NULL,
        object_key  TEXT NOT NULL,
        object_name TEXT,
        region      TEXT,
        status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'revoked')),
        build       TEXT NOT NULL,
        enrolled_at INTEGER NOT NULL,
        last_seen   INTEGER
      ) STRICT;

      CREATE INDEX objects_by_owner ON objects (owner_key);

      -- One-time codes that let an avatar's object enroll. Only the hash is stored.
      CREATE TABLE enrollment_codes (
        code_hash      TEXT PRIMARY KEY,
        kind           TEXT NOT NULL,
        avatar_key     TEXT NOT NULL,
        issued_by      TEXT NOT NULL,
        expires_at     INTEGER NOT NULL,
        used_at        INTEGER,
        used_by_key_id TEXT
      ) STRICT;

      -- Replay protection for signed requests. Pruned after the timestamp window.
      CREATE TABLE request_nonces (
        key_id TEXT NOT NULL,
        nonce  TEXT NOT NULL,
        ts     INTEGER NOT NULL,
        PRIMARY KEY (key_id, nonce)
      ) STRICT, WITHOUT ROWID;

      CREATE INDEX request_nonces_by_ts ON request_nonces (ts);

      -- One-time portal login links handed out in world. Only the hash is stored.
      CREATE TABLE login_tokens (
        token_hash TEXT PRIMARY KEY,
        avatar_key TEXT NOT NULL,
        issued_by  TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at    INTEGER
      ) STRICT;

      CREATE TABLE sessions (
        id_hash    TEXT PRIMARY KEY,
        avatar_key TEXT NOT NULL,
        csrf       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;

      -- Admin and security events. Money movements are in the ledger, not here.
      CREATE TABLE audit (
        id     INTEGER PRIMARY KEY,
        ts     INTEGER NOT NULL,
        actor  TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        detail TEXT
      ) STRICT;

      CREATE INDEX audit_by_ts ON audit (ts);
    `,
  },
  {
    id: 2,
    name: 'game_loop',
    sql: `
      -- Parcels that have had a spawner. parcel_id is Second Life's PARCEL_DETAILS_ID.
      CREATE TABLE parcels (
        parcel_id  TEXT PRIMARY KEY,
        name       TEXT,
        region     TEXT,
        owner_key  TEXT,
        area       INTEGER NOT NULL DEFAULT 0,
        manual_cap INTEGER NOT NULL DEFAULT 0,
        first_seen INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL
      ) STRICT;

      -- Game state of each enrolled spawner object.
      CREATE TABLE spawners (
        key_id         TEXT PRIMARY KEY REFERENCES objects (key_id),
        parcel_id      TEXT REFERENCES parcels (parcel_id),
        declared_share INTEGER NOT NULL DEFAULT 0,
        z              REAL NOT NULL DEFAULT 0,
        effective_cap  INTEGER NOT NULL DEFAULT 0,
        last_heartbeat INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX spawners_by_parcel ON spawners (parcel_id, last_heartbeat);

      -- One row per card. The card object holds the token; only its hash is stored.
      -- The value is decided here, at issue time, and never sent back by the card.
      CREATE TABLE card_tokens (
        token_hash     TEXT PRIMARY KEY,
        spawner_key_id TEXT NOT NULL REFERENCES objects (key_id),
        parcel_id      TEXT,
        value          INTEGER NOT NULL CHECK (value > 0),
        issued_at      INTEGER NOT NULL,
        expires_at     INTEGER NOT NULL,
        collected_by   TEXT,
        collected_at   INTEGER
      ) STRICT, WITHOUT ROWID;

      CREATE INDEX card_tokens_by_spawner ON card_tokens (spawner_key_id, issued_at);
      CREATE INDEX card_tokens_by_expiry ON card_tokens (expires_at);
    `,
  },
  {
    id: 3,
    name: 'admin_and_history',
    sql: `
      -- Small server-side values such as the admin password hash.
      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;

      -- An admin session is unlocked with the admin password until this time.
      ALTER TABLE sessions ADD COLUMN admin_until INTEGER NOT NULL DEFAULT 0;

      -- Daily card totals per parcel, kept after the individual card rows are pruned.
      -- day is days since 1970-01-01 UTC.
      CREATE TABLE parcel_daily (
        parcel_id       TEXT NOT NULL,
        day             INTEGER NOT NULL,
        issued          INTEGER NOT NULL DEFAULT 0,
        collected       INTEGER NOT NULL DEFAULT 0,
        value_collected INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (parcel_id, day)
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    id: 4,
    name: 'vendors',
    sql: `
      -- Avatars who sell through FFAP vendors. Nobody can be charged at a merchant's
      -- vendors until an admin has approved the merchant.
      CREATE TABLE merchants (
        avatar_key   TEXT PRIMARY KEY,
        status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'blocked')),
        requested_at INTEGER NOT NULL,
        decided_at   INTEGER,
        decided_by   TEXT
      ) STRICT;

      -- Shop state of each enrolled vendor object.
      CREATE TABLE vendors (
        key_id       TEXT PRIMARY KEY REFERENCES objects (key_id),
        merchant_key TEXT NOT NULL REFERENCES merchants (avatar_key),
        name         TEXT NOT NULL,
        mode         TEXT NOT NULL CHECK (mode IN ('single', 'multi', 'gacha')),
        gacha_price  INTEGER CHECK (gacha_price IS NULL OR gacha_price >= 0),
        active       INTEGER NOT NULL DEFAULT 1,
        synced_at    INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX vendors_by_merchant ON vendors (merchant_key);

      -- What a vendor sells. Prices here are the only prices the server charges.
      CREATE TABLE vendor_products (
        key_id       TEXT NOT NULL REFERENCES vendors (key_id) ON DELETE CASCADE,
        slot         INTEGER NOT NULL,
        object_name  TEXT NOT NULL,
        display_name TEXT NOT NULL,
        price        INTEGER NOT NULL CHECK (price >= 0),
        linden_price INTEGER CHECK (linden_price IS NULL OR linden_price > 0),
        weight       INTEGER NOT NULL DEFAULT 1 CHECK (weight > 0),
        PRIMARY KEY (key_id, slot)
      ) STRICT, WITHOUT ROWID;

      -- Every sale. F$ sales also have ledger transactions; L$ sales are a record only,
      -- because the L$ goes straight from buyer to merchant in world.
      CREATE TABLE purchases (
        id            INTEGER PRIMARY KEY,
        ts            INTEGER NOT NULL,
        vendor_key_id TEXT NOT NULL REFERENCES objects (key_id),
        merchant_key  TEXT NOT NULL,
        buyer_key     TEXT NOT NULL,
        ref           TEXT NOT NULL,
        slot          INTEGER NOT NULL,
        object_name   TEXT NOT NULL,
        display_name  TEXT NOT NULL,
        currency      TEXT NOT NULL CHECK (currency IN ('FS', 'L$')),
        amount        INTEGER NOT NULL CHECK (amount >= 0),
        status        TEXT NOT NULL CHECK (status IN ('paid', 'refunded', 'test', 'logged')),
        refunded_at   INTEGER,
        UNIQUE (vendor_key_id, ref)
      ) STRICT;

      CREATE INDEX purchases_by_merchant ON purchases (merchant_key, id);
      CREATE INDEX purchases_by_buyer ON purchases (buyer_key, id);
    `,
  },
  {
    id: 5,
    name: 'frenzy',
    sql: `
      -- A paid window during which a parcel spawns cards faster, holds more, and may
      -- roll better values. Whether one is running is decided by the clock, not a flag:
      -- it is active when status is 'booked' and starts_at <= now < ends_at.
      CREATE TABLE frenzies (
        id           INTEGER PRIMARY KEY,
        parcel_id    TEXT NOT NULL REFERENCES parcels (parcel_id),
        booked_by    TEXT NOT NULL,
        starts_at    INTEGER NOT NULL,
        ends_at      INTEGER NOT NULL CHECK (ends_at > starts_at),
        mult         INTEGER NOT NULL CHECK (mult >= 1),
        value_mode   TEXT NOT NULL CHECK (value_mode IN ('normal', 'extra', 'max', 'obama')),
        tokens       INTEGER NOT NULL CHECK (tokens > 0),
        status       TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled')),
        created_at   INTEGER NOT NULL,
        cancelled_at INTEGER
      ) STRICT;

      CREATE INDEX frenzies_by_parcel ON frenzies (parcel_id, ends_at);

      -- Frenzy tokens sold for L$ by a token seller object. ref makes a retried report harmless.
      CREATE TABLE token_sales (
        ref           TEXT PRIMARY KEY,
        ts            INTEGER NOT NULL,
        seller_key_id TEXT NOT NULL REFERENCES objects (key_id),
        buyer_key     TEXT NOT NULL,
        lindens       INTEGER NOT NULL,
        tokens        INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;

      -- For the public directory: a map link chosen by the parcel's spawner owner, and an
      -- admin-set pointer that folds this parcel into another parcel's listing.
      ALTER TABLE parcels ADD COLUMN public_slurl TEXT;
      ALTER TABLE parcels ADD COLUMN merged_into TEXT REFERENCES parcels (parcel_id);
    `,
  },
  {
    id: 6,
    name: 'hunt_cards_and_packs',
    // Rebuilds the objects table to drop its fixed list of kinds, so a new kind of object
    // no longer needs a schema change. Kinds are checked in code (OBJECT_KINDS).
    rebuildsTables: true,
    sql: `
      CREATE TABLE objects_new (
        key_id      TEXT PRIMARY KEY,
        kind        TEXT NOT NULL,
        secret      TEXT NOT NULL,
        owner_key   TEXT NOT NULL,
        object_key  TEXT NOT NULL,
        object_name TEXT,
        region      TEXT,
        status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'revoked')),
        build       TEXT NOT NULL,
        enrolled_at INTEGER NOT NULL,
        last_seen   INTEGER
      ) STRICT;
      INSERT INTO objects_new SELECT * FROM objects;
      DROP TABLE objects;
      ALTER TABLE objects_new RENAME TO objects;
      CREATE INDEX objects_by_owner ON objects (owner_key);

      -- A hand-placed card that stays in world. Each avatar may collect it once.
      -- It pays nothing until an admin gives it a value.
      CREATE TABLE hunt_cards (
        key_id     TEXT PRIMARY KEY REFERENCES objects (key_id),
        label      TEXT,
        value      INTEGER NOT NULL DEFAULT 0 CHECK (value >= 0),
        active     INTEGER NOT NULL DEFAULT 1,
        expires_at INTEGER
      ) STRICT;

      CREATE TABLE hunt_claims (
        key_id     TEXT NOT NULL REFERENCES objects (key_id),
        avatar_key TEXT NOT NULL,
        ts         INTEGER NOT NULL,
        value      INTEGER NOT NULL,
        PRIMARY KEY (key_id, avatar_key)
      ) STRICT, WITHOUT ROWID;

      -- Frenzy token packs sold as objects. Each unit carries a one-time code; only its hash is stored.
      CREATE TABLE token_packs (
        code_hash  TEXT PRIMARY KEY,
        tokens     INTEGER NOT NULL CHECK (tokens > 0),
        batch      TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        claimed_by TEXT,
        claimed_at INTEGER
      ) STRICT, WITHOUT ROWID;

      CREATE INDEX token_packs_by_batch ON token_packs (batch);
    `,
  },
];
