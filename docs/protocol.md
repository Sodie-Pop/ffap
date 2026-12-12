# FFAP object protocol

How in-world objects talk to the server. The implementation is `server/src/api/routes.ts`;
the LSL side is `lsl/lib/api.lsl` and `lsl/lib/core.lsl`.

## Conventions

- Every call is `POST https://ffap.cash/v1/...` with an `application/x-www-form-urlencoded` body.
- Every reply is one line of `|`-separated fields:
  - success: `OK|field|field...` with HTTP 200
  - failure: `ERR|CODE|message` with HTTP 4xx (500 only for a server fault)
- A field never contains a raw `|`, `%`, CR or LF. Split on `|`, then `llUnescapeURL` each field.
- The server decides every amount. An object never sends a value, price or bonus.

## Signed requests

All calls are signed except `/v1/enroll` and `/v1/card/collect`.

```
X-FFAP-Auth: v1 <key_id> <unix time> <nonce> <signature>
signature = Base64( HMAC-SHA256( object secret, "POST\n" + path + "\n" + time + "\n" + nonce + "\n" + body ) )
```

In LSL: `llHMAC(secret, message, "sha256")`. The nonce is `llGenerateKey()`.
The server rejects a time more than 120 seconds off, a nonce it has seen, and a signature
that does not match. It also checks the simulator's `X-SecondLife-*` headers for consistency,
but does not rely on them: anyone can send those.

| Code | Meaning | What the object does |
|---|---|---|
| `UNSIGNED`, `BAD_SIGNATURE` | Header missing, or the key is unknown or wrong | Forget the key and ask the owner to enroll again |
| `REVOKED` | An admin revoked this object | Same |
| `OWNER_CHANGED` | The object's owner is no longer the one who enrolled it | Same |
| `STALE`, `REPLAY` | Time outside the window, or nonce reused | Retry with a fresh request |
| `WRONG_KIND` | This kind of object may not call this route | Nothing; it is a bug |
| `BAD_REQUEST` | A field is missing or malformed | Nothing; it is a bug |

## Enrollment

`POST /v1/enroll` — unsigned. Exchanges a one-time code for the object's own key.

| Field | Value |
|---|---|
| `code` | The code the owner typed, exactly as typed |
| `kind` | `terminal`, `spawner`, `vendor` or `seller` |
| `build` | Build id compiled into the script |
| `object_key`, `owner_key` | `llGetKey()`, `llGetOwner()` |
| `ts` | `llGetUnixTime()` |
| `proof` | `Base64(HMAC-SHA256(build secret, "enroll\n" + code + "\n" + kind + "\n" + object_key + "\n" + owner_key + "\n" + ts))` |

Reply: `OK|key_id|secret`. Store both in protected linkset data.
Errors: `BAD_BUILD`, `BAD_PROOF`, `BAD_CODE` (wrong, expired, used, or issued to another avatar or kind),
`KEY_MISMATCH`, `STALE`.

A code is issued by a terminal (spawner and vendor codes), the admin panel, or the server
command line (any kind). It is bound to one avatar and one kind, lasts 15 minutes and works once.

## Routes

| Route | Who | Fields | Reply |
|---|---|---|---|
| `/v1/ping` | any | none | `OK|server time|kind` |
| `/v1/login-link` | any | `avatar` | `OK|url|expires` — a terminal may ask for anyone; other objects only for their owner (`OWNER_ONLY`) |
| `/v1/enroll-code` | terminal | `avatar`, `kind` (`spawner` or `vendor`) | `OK|code|expires` |
| `/v1/terminal/register` | terminal | `avatar`, `name` (optional) | `OK|created (1 or 0)|balance` |
| `/v1/terminal/balance` | terminal, vendor | `avatar` | `OK|registered (1 or 0)|balance|status` |
| `/v1/spawner/heartbeat` | spawner | `parcel_id`, `parcel_name`, `parcel_owner`, `area`, `z`, `declared` | `OK|cap|live cards|seconds between cards|seconds until next heartbeat` |
| `/v1/spawner/mint` | spawner | `count` (1 to 5) | `OK|card lifetime|token:value|token:value...` |
| `/v1/card/collect` | card (unsigned) | `token`, `avatar` | `OK|value|balance` |

| `/v1/vendor/sync` | vendor | `name`, `mode` (`single`, `multi`, `gacha`), `count`, `price` (gacha only), `p1`..`pN` | `OK|merchant status` |
| `/v1/vendor/purchase` | vendor | `buyer`, `ref`, `slot` (not for gacha) | `OK|purchase id|buyer balance|slot|object name|display name|price charged` |
| `/v1/vendor/refund` | vendor | `purchase` | `OK|buyer balance` |
| `/v1/vendor/linden-sale` | vendor | `buyer`, `amount`, `ref` | `OK` |

| `/v1/seller/credit` | seller | `buyer`, `lindens`, `ref` | `OK|tokens credited|buyer's token balance` |
| `/v1/terminal/claim` | terminal | `avatar` | `OK|claimed (1 or 0)|amount|balance|seconds until the next week` |
| `/v1/hunt/collect` | huntcard | `avatar` | `OK|value|balance` |
| `/v1/pack/check` | token pack (unsigned) | `code` | `OK|tokens|claimed (1 or 0)` |
| `/v1/pack/claim` | token pack (unsigned) | `code`, `avatar` | `OK|tokens|token balance` |

### Weekly allotment, hunt cards and token packs

- **Weekly allotment.** A terminal's claim pays a fixed amount once per avatar per week. The week
  turns over on Monday at 00:00 SLT. A second claim in the same week returns `claimed` 0 and pays nothing.
- **Hunt cards.** A hand-placed card of kind `huntcard`, enrolled with a code that only the admin
  panel or the command line can issue. It pays nothing until an admin gives it a value
  (`NOT_ACTIVE`). Each avatar collects each card once (`ALREADY_COLLECTED`).
- **Token packs.** A pack object carries a one-time code and no object key. `check` lets the
  seller confirm a code typed into a unit; `claim` credits the tokens to the pack's owner and uses
  the code up (`GONE` afterwards). An unknown code answers `NO_PACK` to `check`.

### Frenzies

A frenzy is booked on the web by someone with a working spawner on the parcel. Objects need no
frenzy logic: while one runs, the heartbeat reply carries a higher cap and a shorter interval,
mint allows the faster rate, and the server rolls card values from the paid profile. The
"seconds until next heartbeat" field shrinks so the spawner reports again when a frenzy starts
or ends (never under 30 seconds).

A token seller reports each L$ payment with a fresh `ref`. The amount must be an exact multiple
of the token price, or the reply is `BAD_AMOUNT` and the seller gives the L$ back. Sending the
same `ref` again credits nothing more.

### Vendors

1. On start, and whenever its notecard changes, the vendor sends its whole catalog with sync.
   Each product field is `F$ price|L$ price|weight|object name|display name` (L$ price 0 for none).
   The reply is the merchant's status: `approved`, `pending` or `blocked`.
2. Nobody can be charged at a merchant's vendors until an admin approves the merchant
   (`NOT_APPROVED`, `MERCHANT_BLOCKED`). The merchant can switch a vendor off in the portal (`VENDOR_OFF`).
3. To sell, the vendor calls purchase with the buyer and a fresh `ref` (`llGenerateKey()`).
   The server charges the catalog price, never a price from the request. For a gacha it also
   picks the prize. If the reply is lost, the vendor sends the same `ref` again: it gets the same
   answer and the buyer is not charged twice.
4. If the vendor then finds it cannot hand over the item, it calls refund with the purchase id.
   Only the vendor that made the sale can refund it, once, within two minutes.
5. A merchant buying from their own vendor is a free delivery test.
6. A single-item vendor may also take L$ by right-click Pay. The L$ goes straight to the
   owner in world; linden-sale only records it for the merchant's sales list.

Other purchase errors: `NOT_SYNCED`, `NO_PRODUCT`, `NOT_REGISTERED`, `DISABLED`,
`INSUFFICIENT_FUNDS`, `SLOW_DOWN` (more than 10 purchases by one buyer at one vendor in a minute),
`REF_REUSED`. Refund errors: `NO_PURCHASE`, `TOO_LATE`, `NOT_REFUNDABLE`.

### Spawner and cards

1. The spawner sends a heartbeat when it starts and then at the interval the server gives it.
   The reply says how many live cards it may have. The cap comes from the parcel's area, shared
   between the spawners on that parcel in proportion to `declared`, and never more than `declared`.
2. To place a card the spawner finds a landing spot, then calls mint. The server issues a token
   and decides its value. Minting with no room, or faster than one card per interval, returns
   `OK` with no cards. Minting without a recent heartbeat returns `NO_HEARTBEAT`.
3. The spawner rezzes the card object named for the value and passes the token in the start
   string: `token|death channel|landing spot|lifetime|spin seconds|hover`.
4. When an avatar touches or walks into the card, the card calls collect. A token pays out once.
   `GONE` means it was already collected or has expired; the card deletes itself.
   `NOT_REGISTERED` and `DISABLED` leave the card in place for someone else.
5. A card that expires simply deletes itself. Nothing needs to be reported: the server stops
   counting a token when its lifetime ends.
