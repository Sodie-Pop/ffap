import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { GAME } from '../src/game/rules.ts';
import { SHOP } from '../src/shop/shop.ts';
import { ALICE, BASE_URL, BOB, CAROL, createWorld, type TestWorld } from './helpers.ts';
import { enrolledObject, type FakeObject, type Reply } from './lsl-client.ts';

const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL };
const START = GAME.startingBalance;

/** A product field the way the vendor script builds it. */
const product = (price: number, object: string, display = object, lindenPrice = 0, weight = 1) =>
  `${price}|${lindenPrice}|${weight}|${object}|${display}`;

function sync(vendor: FakeObject, mode: string, products: string[], extra: Record<string, string | number> = {}): Promise<Reply> {
  const fields: Record<string, string | number> = { name: 'Bob’s Burgers', mode, count: products.length, ...extra };
  products.forEach((p, i) => (fields[`p${i + 1}`] = p));
  return vendor.post('/v1/vendor/sync', fields);
}

const buy = (vendor: FakeObject, buyer: string, slot?: number, ref: string = randomUUID()) =>
  vendor.post('/v1/vendor/purchase', slot === undefined ? { buyer, ref } : { buyer, slot, ref });

describe('vendors', () => {
  let world: TestWorld;
  let vendor: FakeObject; // owned by BOB, the merchant
  const balance = (who: string) => world.deps.ledger.balance(who, 'FS');
  const approve = () => world.deps.shop.setMerchantStatus(ALICE, BOB, 'approved');

  beforeEach(async () => {
    world = createWorld({ adminAvatars: new Set([ALICE]) });
    vendor = await enrolledObject(world, 'vendor', BOB);
    world.deps.cards.register(CAROL, 'Carol Customer', 'test');
    world.deps.ledger.mint(CAROL, 'FS', 100, { kind: 'test', actor: 'test' });
  });

  describe('catalog', () => {
    it('stores the catalog and leaves a new merchant waiting for approval', async () => {
      const reply = await sync(vendor, 'multi', [product(10, 'Burger Box', 'Burger'), product(4, 'Fries Box', 'Fries')]);
      expect(reply.fields).toEqual(['pending']);
      expect(world.deps.shop.products(vendor.keyId)).toMatchObject([
        { slot: 1, object_name: 'Burger Box', display_name: 'Burger', price: 10 },
        { slot: 2, object_name: 'Fries Box', display_name: 'Fries', price: 4 },
      ]);
    });

    it('approves FFAP admins as merchants automatically', async () => {
      const own = await enrolledObject(world, 'vendor', ALICE);
      expect((await sync(own, 'single', [product(5, 'Thing')])).fields).toEqual(['approved']);
    });

    it('replaces the catalog on every sync', async () => {
      await sync(vendor, 'multi', [product(10, 'A'), product(4, 'B'), product(7, 'C')]);
      await sync(vendor, 'single', [product(25, 'Only')]);
      expect(world.deps.shop.products(vendor.keyId)).toMatchObject([{ slot: 1, object_name: 'Only', price: 25 }]);
      expect(world.deps.shop.vendor(vendor.keyId)!.mode).toBe('single');
    });

    it('rejects catalogs that do not fit the mode', async () => {
      expect((await sync(vendor, 'single', [product(1, 'A'), product(1, 'B')])).status).toBe(400);
      expect((await sync(vendor, 'multi', Array.from({ length: 13 }, (_, i) => product(1, `Item ${i}`)))).status).toBe(400);
      expect((await sync(vendor, 'gacha', [product(0, 'Prize')])).status).toBe(400);
      expect((await sync(vendor, 'multi', [product(-5, 'Refund Machine')])).status).toBe(400);
      expect((await sync(vendor, 'multi', [product(2_000_000, 'Too Dear')])).status).toBe(400);
      expect((await sync(vendor, 'multi', ['10|0|1|Missing a field'])).status).toBe(400);
      expect((await sync(vendor, 'bank', [product(1, 'A')])).status).toBe(400);
      expect(world.deps.shop.vendor(vendor.keyId)).toBeUndefined();
    });

    it('gives a merchant an account without the starting balance, and still pays it when they register', async () => {
      await sync(vendor, 'single', [product(5, 'Thing')]);
      expect(world.deps.accounts.get(BOB)).toBeDefined();
      expect(balance(BOB)).toBe(0);

      const registered = world.deps.cards.register(BOB, 'Bob Merchant', 'test');
      expect(registered).toEqual({ created: true, balance: START });
      expect(world.deps.cards.register(BOB, 'Bob Merchant', 'test')).toEqual({ created: false, balance: START });
    });

    it('is refused to objects that are not vendors', async () => {
      const spawner = await enrolledObject(world, 'spawner', BOB);
      expect((await sync(spawner, 'single', [product(5, 'Thing')])).fields[0]).toBe('WRONG_KIND');
    });
  });

  describe('purchases', () => {
    beforeEach(async () => {
      await sync(vendor, 'multi', [product(10, 'Burger Box', 'Burger'), product(4, 'Fries Box', 'Fries')]);
    });

    it('charges nobody until the merchant is approved', async () => {
      expect((await buy(vendor, CAROL, 1)).fields[0]).toBe('NOT_APPROVED');
      expect(balance(CAROL)).toBe(START + 100);
    });

    it('moves the catalog price from buyer to merchant', async () => {
      approve();
      const reply = await buy(vendor, CAROL, 2);
      expect(reply.fields.slice(1)).toEqual([String(START + 96), '2', 'Fries Box', 'Fries', '4']);
      expect(balance(CAROL)).toBe(START + 96);
      expect(balance(BOB)).toBe(4);
      expect(world.deps.ledger.statement(CAROL, 'FS')[0]).toMatchObject({ kind: 'purchase', delta: -4, memo: 'Fries' });
      expect(world.deps.ledger.integrityProblems()).toEqual([]);
    });

    it('ignores any price the vendor sends', async () => {
      approve();
      const reply = await vendor.post('/v1/vendor/purchase', { buyer: CAROL, slot: 1, ref: randomUUID(), price: 1, amount: 0 });
      expect(reply.fields[5]).toBe('10');
      expect(balance(CAROL)).toBe(START + 90);
    });

    it('refuses a buyer who cannot pay, and charges nothing', async () => {
      approve();
      world.deps.ledger.burn(CAROL, 'FS', START + 95, { kind: 'test', actor: 'test' });
      const reply = await buy(vendor, CAROL, 1);
      expect(reply.status).toBe(409);
      expect(reply.fields[0]).toBe('INSUFFICIENT_FUNDS');
      expect(balance(CAROL)).toBe(5);
      expect(balance(BOB)).toBe(0);
      expect(world.deps.shop.salesOf(BOB)).toHaveLength(0);
    });

    it('never overdraws when many purchases arrive at once', async () => {
      approve();
      world.deps.ledger.burn(CAROL, 'FS', START + 75, { kind: 'test', actor: 'test' }); // leaves 25
      const replies = await Promise.all(Array.from({ length: 8 }, () => buy(vendor, CAROL, 1)));
      expect(replies.filter((r) => r.ok)).toHaveLength(2);
      expect(replies.filter((r) => r.fields[0] === 'INSUFFICIENT_FUNDS')).toHaveLength(6);
      expect(balance(CAROL)).toBe(5);
      expect(balance(BOB)).toBe(20);
      expect(world.deps.ledger.integrityProblems()).toEqual([]);
    });

    it('charges once when the vendor retries the same purchase', async () => {
      approve();
      const ref = randomUUID();
      const first = await buy(vendor, CAROL, 1, ref);
      const retry = await buy(vendor, CAROL, 1, ref);
      expect(retry.fields).toEqual(first.fields);
      expect(balance(CAROL)).toBe(START + 90);
      expect((await buy(vendor, ALICE, 1, ref)).fields[0]).toBe('REF_REUSED');
    });

    it('refuses unknown products, unregistered buyers and disabled buyers', async () => {
      approve();
      expect((await buy(vendor, CAROL, 9)).fields[0]).toBe('NO_PRODUCT');
      expect((await buy(vendor, CAROL)).fields[0]).toBe('NO_PRODUCT');
      expect((await buy(vendor, randomUUID(), 1)).fields[0]).toBe('NOT_REGISTERED');
      world.deps.accounts.setStatus(CAROL, 'disabled');
      expect((await buy(vendor, CAROL, 1)).fields[0]).toBe('DISABLED');
      expect(balance(CAROL)).toBe(START + 100);
    });

    it('limits how fast one buyer can be charged at one vendor', async () => {
      approve();
      for (let i = 0; i < SHOP.purchasesPerMinute; i++) expect((await buy(vendor, CAROL, 2)).ok).toBe(true);
      const blocked = await buy(vendor, CAROL, 2);
      expect(blocked.status).toBe(429);
      expect(blocked.fields[0]).toBe('SLOW_DOWN');
      world.advance(61);
      expect((await buy(vendor, CAROL, 2)).ok).toBe(true);
    });

    it('stops selling when the merchant is blocked, the vendor is switched off, or the vendor is revoked', async () => {
      approve();
      world.deps.shop.setVendorActive(BOB, vendor.keyId, false);
      expect((await buy(vendor, CAROL, 1)).fields[0]).toBe('VENDOR_OFF');
      world.deps.shop.setVendorActive(BOB, vendor.keyId, true);

      world.deps.shop.setMerchantStatus(ALICE, BOB, 'blocked');
      expect((await buy(vendor, CAROL, 1)).fields[0]).toBe('MERCHANT_BLOCKED');
      approve();

      world.deps.objects.revoke(vendor.keyId, 'test');
      expect((await buy(vendor, CAROL, 1)).fields[0]).toBe('REVOKED');
      expect(balance(CAROL)).toBe(START + 100);
    });

    it('treats a merchant buying from their own vendor as a free delivery test', async () => {
      approve();
      world.deps.cards.register(BOB, 'Bob', 'test');
      const reply = await buy(vendor, BOB, 1);
      expect(reply.ok).toBe(true);
      expect(reply.fields[5]).toBe('0');
      expect(balance(BOB)).toBe(START);
      expect(world.deps.shop.salesOf(BOB)[0]).toMatchObject({ status: 'test', amount: 0 });
    });

    it('refuses to sell before the catalog is synced', async () => {
      const fresh = await enrolledObject(world, 'vendor', BOB);
      expect((await buy(fresh, CAROL, 1)).fields[0]).toBe('NOT_SYNCED');
    });
  });

  describe('refunds', () => {
    let purchaseId: number;
    beforeEach(async () => {
      await sync(vendor, 'single', [product(30, 'Hat Box', 'Hat')]);
      approve();
      purchaseId = Number((await buy(vendor, CAROL, 1)).fields[0]);
    });

    it('returns the F$ when the vendor could not deliver', async () => {
      const reply = await vendor.post('/v1/vendor/refund', { purchase: purchaseId });
      expect(reply.fields).toEqual([String(START + 100)]);
      expect(balance(BOB)).toBe(0);
      expect(world.deps.shop.salesOf(BOB)[0]!.status).toBe('refunded');
      expect(world.deps.ledger.statement(CAROL, 'FS')[0]).toMatchObject({ kind: 'refund', delta: 30 });
      expect(world.deps.ledger.integrityProblems()).toEqual([]);
    });

    it('refunds a purchase only once', async () => {
      await vendor.post('/v1/vendor/refund', { purchase: purchaseId });
      const again = await vendor.post('/v1/vendor/refund', { purchase: purchaseId });
      expect(again.fields[0]).toBe('NOT_REFUNDABLE');
      expect(balance(CAROL)).toBe(START + 100);
    });

    it('refuses a refund after the window', async () => {
      world.advance(SHOP.refundWindowSeconds + 1);
      expect((await vendor.post('/v1/vendor/refund', { purchase: purchaseId })).fields[0]).toBe('TOO_LATE');
      expect(balance(CAROL)).toBe(START + 70);
    });

    it('does not let one vendor refund another vendor’s sale', async () => {
      const other = await enrolledObject(world, 'vendor', ALICE);
      expect((await other.post('/v1/vendor/refund', { purchase: purchaseId })).fields[0]).toBe('NO_PURCHASE');
      expect(balance(CAROL)).toBe(START + 70);
    });

    it('leaves the total sales figure without the refunded sale', async () => {
      expect(world.deps.shop.totalsOf(BOB)).toEqual({ sales: 1, fs: 30, lindens: 0 });
      await vendor.post('/v1/vendor/refund', { purchase: purchaseId });
      expect(world.deps.shop.totalsOf(BOB)).toEqual({ sales: 0, fs: 0, lindens: 0 });
    });
  });

  describe('gacha', () => {
    beforeEach(async () => {
      await sync(vendor, 'gacha', [product(0, 'Common Hat', 'Common', 0, 98), product(0, 'Rare Hat', 'Rare', 0, 2)], { price: 3 });
      approve();
      world.deps.ledger.mint(CAROL, 'FS', 10_000, { kind: 'test', actor: 'test' });
    });

    it('charges the pull price and lets the server pick the prize by weight', async () => {
      const counts: Record<string, number> = {};
      for (let i = 0; i < 300; i++) {
        if (i % SHOP.purchasesPerMinute === 0) world.advance(61);
        const reply = await vendor.post('/v1/vendor/purchase', { buyer: CAROL, ref: randomUUID(), slot: 2 });
        expect(reply.fields[5]).toBe('3');
        counts[reply.fields[3]!] = (counts[reply.fields[3]!] ?? 0) + 1;
      }
      expect(Object.keys(counts).sort()).toEqual(expect.arrayContaining(['Common Hat']));
      expect(counts['Common Hat']).toBeGreaterThan(250);
      expect(balance(BOB)).toBe(900);
    });
  });

  describe('L$ sales', () => {
    beforeEach(async () => {
      await sync(vendor, 'single', [product(30, 'Hat Box', 'Hat', 150)]);
    });

    it('records an L$ sale without moving any F$', async () => {
      const reply = await vendor.post('/v1/vendor/linden-sale', { buyer: CAROL, amount: 150, ref: randomUUID() });
      expect(reply.ok).toBe(true);
      expect(world.deps.shop.salesOf(BOB)[0]).toMatchObject({ currency: 'L$', amount: 150, status: 'logged' });
      expect(balance(CAROL)).toBe(START + 100);
      expect(balance(BOB)).toBe(0);
    });

    it('refuses an amount that is not the L$ price', async () => {
      expect((await vendor.post('/v1/vendor/linden-sale', { buyer: CAROL, amount: 1, ref: randomUUID() })).fields[0]).toBe('NO_PRODUCT');
    });

    it('offers L$ prices only on single-item vendors', async () => {
      await sync(vendor, 'multi', [product(30, 'Hat Box', 'Hat', 150), product(5, 'Sock Box', 'Sock', 20)]);
      expect(world.deps.shop.products(vendor.keyId).map((p) => p.linden_price)).toEqual([null, null]);
    });
  });

  describe('merchant portal and approval', () => {
    async function signIn(avatar: string): Promise<{ cookie: string; csrf: string }> {
      const terminal = await enrolledObject(world, 'terminal', ALICE);
      const link = (await terminal.post('/v1/login-link', { avatar })).fields[0]!;
      const login = await world.app.request(link.slice(BASE_URL.length), { method: 'POST', headers: FORM });
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
      const me = await (await world.app.request('/me', { headers: { Cookie: cookie } })).text();
      return { cookie, csrf: /name="_csrf" value="([^"]+)"/.exec(me)![1]! };
    }

    it('shows a merchant their vendors, catalog and sales, with names escaped', async () => {
      await sync(vendor, 'multi', [product(10, 'Burger Box', '<b>Burger</b>')]);
      approve();
      await buy(vendor, CAROL, 1);
      const bob = await signIn(BOB);
      const body = await (await world.app.request('/merchant', { headers: { Cookie: bob.cookie } })).text();
      expect(body).toContain('Bob’s Burgers');
      expect(body).toContain('Carol Customer');
      expect(body).toContain('&lt;b&gt;Burger&lt;/b&gt;');
      expect(body).not.toContain('<b>Burger</b>');
    });

    it('tells a pending merchant why nothing sells yet', async () => {
      await sync(vendor, 'single', [product(5, 'Thing')]);
      const bob = await signIn(BOB);
      expect(await (await world.app.request('/merchant', { headers: { Cookie: bob.cookie } })).text()).toContain('waiting for approval');
    });

    it('lets a merchant switch off only their own vendors', async () => {
      await sync(vendor, 'single', [product(5, 'Thing')]);
      const post = (who: { cookie: string; csrf: string }) =>
        world.app.request(`/merchant/vendors/${vendor.keyId}/active`, {
          method: 'POST',
          headers: { ...FORM, Cookie: who.cookie },
          body: `active=0&_csrf=${encodeURIComponent(who.csrf)}`,
        });

      expect((await post(await signIn(CAROL))).status).toBe(404);
      expect(world.deps.shop.vendor(vendor.keyId)!.active).toBe(1);
      expect((await post(await signIn(BOB))).status).toBe(303);
      expect(world.deps.shop.vendor(vendor.keyId)!.active).toBe(0);
    });

    it('lets an admin approve and block a merchant from the panel', async () => {
      world.deps.adminAuth.setPassword('correct horse battery staple');
      await sync(vendor, 'single', [product(5, 'Thing')]);
      const admin = await signIn(ALICE);
      const post = (path: string, body: string) =>
        world.app.request(path, { method: 'POST', headers: { ...FORM, Cookie: admin.cookie }, body: `${body}&_csrf=${encodeURIComponent(admin.csrf)}` });
      await post('/admin/unlock', 'password=correct+horse+battery+staple');

      expect(await (await world.app.request('/admin/merchants', { headers: { Cookie: admin.cookie } })).text()).toContain(BOB);
      expect((await post(`/admin/merchants/${BOB}/status`, 'status=approved')).status).toBe(303);
      expect((await buy(vendor, CAROL, 1)).ok).toBe(true);

      await post(`/admin/merchants/${BOB}/status`, 'status=blocked');
      expect((await buy(vendor, CAROL, 1)).fields[0]).toBe('MERCHANT_BLOCKED');
      expect((await post(`/admin/merchants/${BOB}/status`, 'status=owner')).status).toBe(404);
      expect(world.deps.admin.recentAudit().map((a) => a.action)).toEqual(expect.arrayContaining(['merchant_approved', 'merchant_blocked']));
    });
  });
});
