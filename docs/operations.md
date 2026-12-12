# Operating FFAP

How to run, update and look after the service and its in-world objects.
The wire protocol is in [protocol.md](protocol.md).

## Environments

| | Staging | Production |
|---|---|---|
| Address | `https://next.ffap.cash` | `https://ffap.cash` |
| Build id for scripts | `stg1` | a new id, for example `r1` |
| Data | test accounts only | real balances |

Each environment has its own database, its own build secret and its own admin password.
An object enrolled in one cannot talk to the other.

## Settings

Set in the service's env file. `.env.example` lists them all.

| Setting | Meaning |
|---|---|
| `FFAP_ENV` | `production` on a server |
| `FFAP_PORT` | local port nginx forwards to |
| `FFAP_BASE_URL` | public address, used in login links |
| `FFAP_DB_PATH` | the SQLite file |
| `FFAP_BUILD_SECRETS` | `id=secret` pairs a script may enroll with |
| `FFAP_ADMIN_AVATARS` | avatar keys allowed into the admin panel |
| `FFAP_OFFICE_URL` | where the site's "FFAP Office" links go |

## Deploying an update

On the server, as the service user, from the app folder:

```
git pull --ff-only
npm ci
npm run build
systemctl restart <service>
```

Database migrations run by themselves when the service starts.
Check afterwards: `/healthz` answers `ok`, and `ffap-cli integrity` prints `ledger and balances agree`.

## Command line

`ffap-cli` on the server wraps these (locally: `npm run cli -- <command>`).

| Command | Use |
|---|---|
| `migrate` | apply pending migrations and stop |
| `issue-code --kind <kind> --avatar <key>` | one-time enrollment code; kinds: terminal, spawner, vendor, seller, huntcard |
| `revoke --key-id <id>` | stop an object calling the server |
| `set-admin-password` | set the admin password (prompts, or reads stdin) |
| `integrity` | check the ledger against the balances |
| `import-balances --file <csv> [--dry-run]` | carry balances over from the old system |

## Building the in-world scripts

```
npm run build:lsl
```

Reads `lsl/build.local.json` (never committed): `apiBase`, `buildId`, `buildSecret`.
Writes to `lsl/dist` (never committed):

- the full scripts, which contain the build secret;
- `redacted/`, the same scripts with placeholders where the two secrets go;
- `paste-these-lines.txt`, the two real lines.

Either paste a full script into Second Life yourself, or have a tool upload the redacted
copy and paste the two lines in afterwards. `card.lsl`, `token_pack.lsl` and `zone_tool.lsl`
contain no secret and can be used as built.

Set every script that contains the secret to **no-modify** for the next owner before you give
an object away. That is the only thing keeping the build secret private.

### Retiring a build

Remove its `id=secret` pair from `FFAP_BUILD_SECRETS` and restart. Scripts of that build can
no longer enroll. Objects already enrolled keep working: they use their own keys.

## Setting up objects

Every signing object enrolls once with a one-time code. Codes last 15 minutes, work once, and
are tied to one owner and one kind.

| Object | Who may get a code | Where |
|---|---|---|
| Spawner, vendor | anyone registered | any terminal: Spawner Code or Vendor Code |
| Terminal, token seller, hunt card | staff only | admin panel, Objects page, or `ffap-cli issue-code` |

The very first terminal has to be enrolled with a code from the command line or the admin
panel, since there is no terminal yet to ask.

**Spawner contents:** the spawner script, the notecard `FFAP_Spawner_Config` (see
`lsl/FFAP_Spawner_Config.example`), and five card objects named `FFAP_Card_1`, `FFAP_Card_5`,
`FFAP_Card_10`, `FFAP_Card_25` and `FFAP_Card_50`, each holding the card script.

**Vendor contents:** the vendor script, the notecard `FFAP_Vendor_Config` (see
`lsl/FFAP_Vendor_Config.example`), and the items it sells. A new merchant must be approved on
the admin Merchants page before anyone can be charged there. Vendors owned by an admin avatar
are approved automatically.

**Token seller:** staff-owned. It asks for permission to pay out, which it uses to return
amounts that are not a whole number of tokens.

**Token packs:** create codes on the admin Token packs page; they are shown once. Rez each
unit, touch it and enter one code, then sell the units no-copy and no-modify.

If an object says FFAP no longer accepts it, its key was revoked or its owner changed. Touch
it and enroll it again with a fresh code.

## Admin panel

At `/admin`, for avatars in `FFAP_ADMIN_AVATARS`. Sign in from in world like anyone else (touch
a terminal, My Account), then enter the admin password. The panel stays unlocked for an hour.

Balance adjustments need a reason and go through the ledger. The dashboard shows a warning if
the ledger and the balances ever disagree; that should never happen, and if it does, stop and
investigate before changing anything.

## Backups

The database is one SQLite file. Copy it only with SQLite's online backup (the server's nightly
backup does this); a plain file copy taken mid-write can be broken. Keep a copy off the server.

## Cutover from the old site

One-time steps to replace the PHP site at `ffap.cash`.

1. **Freeze the old site.** Stop new activity so balances stop changing: switch the old
   spawners off and put the old site into maintenance.
2. **Export balances.** From the old database: `uuid, balance` for every user, as CSV.
3. **Bring up production.** A second service like staging, for `ffap.cash`, with a new database,
   a new build id and secret, its own admin password, and `FFAP_BASE_URL=https://ffap.cash`.
   Keep nginx pointing at the old site until step 6.
4. **Import balances.** `ffap-cli import-balances --file users.csv --dry-run`, compare the total
   with the export, then run it without `--dry-run`. Confirm `ffap-cli integrity`.
5. **Build production scripts.** Set `lsl/build.local.json` to the production address and build
   id, run `npm run build:lsl`.
6. **Switch the address.** Point `ffap.cash` at the new service. Check `/healthz` and the homepage.
7. **Replace the in-world objects.** Enroll a terminal first, then put the new scripts in each
   spawner, vendor and seller and enroll them. Objects still running old scripts simply stop
   working once the old site is gone; nothing they do can reach the new service.
8. **Archive the old site.** Keep a final dump of the old database and the old files; remove the
   PHP site and, later, the old database.

Notes on the import:

- The CSV needs `uuid` and `balance` columns. Rows with a balance below 1 are skipped.
- An imported avatar counts as registered: the carried-over balance takes the place of the
  welcome bonus.
- An avatar who has already registered on the new service is skipped, so import before anyone
  can register, and running the import twice changes nothing.
