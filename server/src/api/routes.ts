import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { OBJECT_KINDS, type ObjectKind, type ObjectRow, type SlHeaders } from '../auth/objects.ts';
import type { Deps } from '../deps.ts';
import { GAME } from '../game/rules.ts';
import { ApiError, errLine, Form, okLine } from '../protocol/wire.ts';
import { SHOP, VENDOR_MODES, type ProductInput } from '../shop/shop.ts';
import { parseUuid } from '../util/ids.ts';

type Env = { Variables: { object: ObjectRow; form: Form } };

const text = (c: Context, line: string) => c.text(line, 200, { 'Cache-Control': 'no-store' });

function slHeaders(c: Context): SlHeaders {
  return {
    shard: c.req.header('x-secondlife-shard'),
    objectKey: c.req.header('x-secondlife-object-key'),
    ownerKey: c.req.header('x-secondlife-owner-key'),
    objectName: c.req.header('x-secondlife-object-name')?.slice(0, 64),
    region: c.req.header('x-secondlife-region')?.slice(0, 96),
  };
}

/**
 * Routes called by in-world objects. All are POST with a form-encoded body and a
 * one-line OK|... or ERR|CODE|message reply. See docs/protocol.md.
 */
export function apiRoutes(deps: Deps): Hono<Env> {
  const app = new Hono<Env>();

  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.text(errLine(error.code, error.message), error.status, { 'Cache-Control': 'no-store' });
    }
    console.error('api error', error);
    return c.text(errLine('INTERNAL', 'Server error'), 500);
  });

  /** Requires a valid signature from an active object, optionally of certain kinds. */
  const signed = (...kinds: ObjectKind[]): MiddlewareHandler<Env> => {
    return async (c, next) => {
      const body = await c.req.text();
      const object = deps.objects.verify({
        authHeader: c.req.header('x-ffap-auth'),
        method: c.req.method,
        path: new URL(c.req.url).pathname,
        body,
        sl: slHeaders(c),
      });
      if (object.status !== 'active') {
        throw new ApiError(403, 'PENDING', 'This object is waiting for approval');
      }
      if (kinds.length > 0 && !kinds.includes(object.kind)) {
        throw new ApiError(403, 'WRONG_KIND', 'This object may not do that');
      }
      c.set('object', object);
      c.set('form', new Form(body));
      await next();
    };
  };

  // First contact: exchange a one-time code and a build proof for this object's own key.
  app.post('/enroll', async (c) => {
    const form = new Form(await c.req.text());
    const result = deps.objects.enroll({
      code: form.string('code', 32),
      kind: form.oneOf('kind', OBJECT_KINDS),
      build: form.string('build', 32),
      objectKey: form.uuid('object_key'),
      ownerKey: form.uuid('owner_key'),
      ts: form.string('ts', 11),
      proof: form.string('proof', 64),
      sl: slHeaders(c),
    });
    return text(c, okLine(result.keyId, result.secret));
  });

  // Lets an object confirm its key still works. Reply: OK|server_time|kind
  app.post('/ping', signed(), (c) => {
    return text(c, okLine(deps.now(), c.get('object').kind));
  });

  // A terminal hands a one-time enrollment code to the avatar using it. Reply: OK|code|expires_at
  app.post('/enroll-code', signed('terminal'), (c) => {
    const form = c.get('form');
    const object = c.get('object');
    const issued = deps.objects.issueCode(
      form.oneOf('kind', ['spawner', 'vendor'] as const),
      form.uuid('avatar'),
      `object:${object.key_id}`,
    );
    return text(c, okLine(issued.code, issued.expiresAt));
  });

  // One-time portal login link. A terminal may ask for whoever is using it;
  // any other object only for its own owner. Reply: OK|url|expires_at
  app.post('/login-link', signed(), (c) => {
    const object = c.get('object');
    const avatar = c.get('form').uuid('avatar');
    if (object.kind !== 'terminal' && avatar !== object.owner_key) {
      throw new ApiError(403, 'OWNER_ONLY', 'Only the owner can get a login link here');
    }
    const login = deps.sessions.createLoginToken(avatar, `object:${object.key_id}`);
    return text(c, okLine(`${deps.config.baseUrl}/login/${login.token}`, login.expiresAt));
  });

  // --- Terminal: registration and balance ---------------------------------

  // Registers the avatar using the terminal. Reply: OK|created (1 or 0)|balance
  app.post('/terminal/register', signed('terminal'), (c) => {
    const form = c.get('form');
    const result = deps.cards.register(
      form.uuid('avatar'),
      form.optional('name', 64),
      `object:${c.get('object').key_id}`,
    );
    return text(c, okLine(result.created ? 1 : 0, result.balance));
  });

  // Reply: OK|registered (1 or 0)|balance|status
  app.post('/terminal/balance', signed('terminal', 'vendor'), (c) => {
    const form = c.get('form');
    const avatar = form.uuid('avatar');
    const name = form.optional('name', 64);
    let account = deps.accounts.get(avatar);
    // Keeps the name on record current, and fills it in for accounts carried over without one.
    if (account && name && name !== account.display_name) account = deps.accounts.ensure(avatar, name).account;
    if (!account) return text(c, okLine(0, 0, 'none'));
    return text(c, okLine(1, deps.ledger.balance(avatar, 'FS'), account.status));
  });

  // Pays the weekly allotment if the avatar has not had it this week (weeks start Monday 00:00 SLT).
  // Reply: OK|claimed (1 or 0)|amount|balance|seconds until the next week
  app.post('/terminal/claim', signed('terminal'), (c) => {
    const result = deps.extras.claimAllotment(c.get('form').uuid('avatar'), `object:${c.get('object').key_id}`);
    return text(c, okLine(result.claimed ? 1 : 0, result.amount, result.balance, result.nextIn));
  });

  // --- Spawner ---------------------------------------------------------------

  // Reports the spawner's parcel and position.
  // Reply: OK|cap|live cards|seconds between cards|seconds until next heartbeat
  app.post('/spawner/heartbeat', signed('spawner'), (c) => {
    const form = c.get('form');
    const parcelOwner = form.optional('parcel_owner', 36);
    const result = deps.cards.heartbeat(c.get('object'), {
      parcelId: form.uuid('parcel_id'),
      parcelName: form.optional('parcel_name', 64),
      parcelOwner: parcelOwner ? (parseUuid(parcelOwner) ?? undefined) : undefined,
      region: slHeaders(c).region,
      area: form.integer('area', 0, 65536),
      z: Number(form.string('z', 16)) || 0,
      declared: form.integer('declared', 0, 1000),
    });
    return text(c, okLine(result.cap, result.live, result.interval, result.nextHeartbeat));
  });

  // Asks for card tokens. Reply: OK|card lifetime in seconds|token:value|token:value...
  // Zero cards is a normal answer when the spawner is at its cap or rate.
  app.post('/spawner/mint', signed('spawner'), (c) => {
    const cards = deps.cards.mint(c.get('object'), c.get('form').integer('count', 1, GAME.maxMintBatch));
    return text(c, okLine(GAME.cardTtlSeconds, ...cards.map((card) => `${card.token}:${card.value}`)));
  });

  // --- Card ------------------------------------------------------------------

  // A card presents its token and the avatar who touched or walked into it.
  // The token is the credential, so the request is not signed. Reply: OK|value|balance
  app.post('/card/collect', async (c) => {
    if (deps.config.requireSlHeaders && slHeaders(c).shard !== 'Production') {
      throw new ApiError(403, 'NOT_SECOND_LIFE', 'Request did not come from a Second Life object');
    }
    const form = new Form(await c.req.text());
    const result = deps.cards.collect(form.string('token', 64), form.uuid('avatar'));
    return text(c, okLine(result.value, result.balance));
  });

  // --- Hunt card -------------------------------------------------------------

  // A hand-placed card credits the avatar who touched it. Each avatar gets each card once.
  // Reply: OK|value|balance
  app.post('/hunt/collect', signed('huntcard'), (c) => {
    const result = deps.extras.collectHuntCard(c.get('object'), c.get('form').uuid('avatar'));
    return text(c, okLine(result.value, result.balance));
  });

  // --- Token pack ------------------------------------------------------------

  // A pack carries a one-time code and no object key, so these two are not signed.
  const requireSecondLife = (c: Context): void => {
    if (deps.config.requireSlHeaders && slHeaders(c).shard !== 'Production') {
      throw new ApiError(403, 'NOT_SECOND_LIFE', 'Request did not come from a Second Life object');
    }
  };

  // Lets a pack confirm a code typed into it. Reply: OK|tokens|claimed (1 or 0)
  app.post('/pack/check', async (c) => {
    requireSecondLife(c);
    const pack = deps.extras.checkPack(new Form(await c.req.text()).string('code', 40));
    return text(c, okLine(pack.tokens, pack.claimed ? 1 : 0));
  });

  // Credits the pack's tokens to its owner. Reply: OK|tokens|token balance
  app.post('/pack/claim', async (c) => {
    requireSecondLife(c);
    const form = new Form(await c.req.text());
    const result = deps.extras.claimPack(form.string('code', 40), form.uuid('avatar'));
    return text(c, okLine(result.tokens, result.balance));
  });

  // --- Token seller ----------------------------------------------------------

  // A seller reports L$ it was paid for frenzy tokens. The amount must be an exact multiple of the
  // token price; otherwise the reply is ERR|BAD_AMOUNT and the seller gives the L$ back.
  // Reply: OK|tokens credited|buyer's token balance
  app.post('/seller/credit', signed('seller'), (c) => {
    const form = c.get('form');
    const result = deps.frenzies.creditLindenSale(
      c.get('object'),
      form.uuid('buyer'),
      form.integer('lindens', 1, 1_000_000),
      form.string('ref', 64),
    );
    return text(c, okLine(result.tokens, result.balance));
  });

  // --- Vendor ----------------------------------------------------------------

  // Sends the vendor's catalog, read from its notecard. Replaces whatever was there.
  // Products are numbered fields p1..pN, each "price|L$ price|weight|object name|display name"
  // (L$ price 0 for none). Reply: OK|merchant status (approved, pending or blocked)
  app.post('/vendor/sync', signed('vendor'), (c) => {
    const form = c.get('form');
    const mode = form.oneOf('mode', VENDOR_MODES);
    const count = form.integer('count', 1, SHOP.maxGachaPrizes);
    const products: ProductInput[] = [];
    for (let i = 1; i <= count; i++) {
      const parts = form.string(`p${i}`, 255).split('|');
      if (parts.length !== 5) throw new ApiError(400, 'BAD_REQUEST', `Product ${i} is malformed`);
      const [price, lindenPrice, weight, objectName, displayName] = parts as [string, string, string, string, string];
      products.push({
        price: Number(price),
        lindenPrice: Number(lindenPrice) > 0 ? Number(lindenPrice) : undefined,
        weight: Number(weight) > 0 ? Number(weight) : 1,
        objectName,
        displayName,
      });
    }
    const status = deps.shop.sync(c.get('object'), {
      name: form.string('name', 63),
      mode,
      gachaPrice: mode === 'gacha' ? form.integer('price', 0, SHOP.maxPrice) : undefined,
      products,
    });
    return text(c, okLine(status));
  });

  // Charges the buyer the catalog price. `ref` is a fresh key per attempt, so a retry is safe.
  // `slot` is ignored by a gacha, where the server picks the prize.
  // Reply: OK|purchase id|buyer balance|slot|object name|display name|price charged
  app.post('/vendor/purchase', signed('vendor'), (c) => {
    const form = c.get('form');
    const slot = form.optional('slot', 4);
    const result = deps.shop.purchase(
      c.get('object'),
      form.uuid('buyer'),
      slot === undefined ? undefined : form.integer('slot', 1, SHOP.maxGachaPrizes),
      form.string('ref', 64),
    );
    return text(
      c,
      okLine(result.purchaseId, result.balance, result.slot, result.objectName, result.displayName, result.price),
    );
  });

  // Undoes a sale the vendor could not deliver. Reply: OK|buyer balance
  app.post('/vendor/refund', signed('vendor'), (c) => {
    const balance = deps.shop.refund(c.get('object'), c.get('form').integer('purchase', 1, Number.MAX_SAFE_INTEGER));
    return text(c, okLine(balance));
  });

  // Records a sale the buyer paid for in L$. Reply: OK
  app.post('/vendor/linden-sale', signed('vendor'), (c) => {
    const form = c.get('form');
    deps.shop.lindenSale(c.get('object'), form.uuid('buyer'), form.integer('amount', 1, SHOP.maxPrice), form.string('ref', 64));
    return text(c, okLine());
  });

  return app;
}
