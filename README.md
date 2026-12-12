# FFAP

Fantastic Food Assistance Program: a satirical "food stamps" game economy in Second Life.
In-world LSL objects talk to this service, which holds every F$ balance.

## Layout

| Path | What it is |
|---|---|
| `server/src` | The service (TypeScript, Hono, SQLite) |
| `server/test` | Tests, including a fake LSL client (`lsl-client.ts`) |
| `lsl/lib` | Shared LSL fragments, inlined into scripts at build time |
| `lsl/src` | LSL scripts |
| `tools` | LSL build tool |
| `deploy` | Service unit for the VPS |

## Develop

Needs Node 24.

```
npm install
cp .env.example .env        # then edit
npm run dev                 # http://localhost:8787
npm run check               # typecheck, lint, tests
```

## How it stays honest

- **Every object has its own key.** A spawner, vendor or terminal enrolls once with a one-time
  code issued to its owner plus a proof from the released script, and signs each request after
  that (`server/src/auth/objects.ts`). Keys are revoked one at a time.
- **The server decides every amount.** Objects never send card values, prices or bonuses.
- **All money moves through one ledger** (`server/src/ledger/ledger.ts`): append-only,
  double-entry, and a balance can never go below zero.
- **Portals have no passwords.** An object in world hands the avatar a one-time login link.

## Operator commands

```
npm run cli -- migrate
npm run cli -- issue-code --kind terminal --avatar <avatar-uuid>
npm run cli -- revoke --key-id <key-id>
npm run cli -- integrity
```

## Building the LSL scripts

```
cp lsl/build.example.json lsl/build.local.json    # then edit; never commit it
npm run build:lsl
```

Output goes to `lsl/dist`. Those files contain the build secret: upload them to Second Life
with **no-modify** permissions and never commit them.
