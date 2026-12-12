import { randomInt } from 'node:crypto';
import type { Accounts } from '../accounts/accounts.ts';
import type { ObjectRow } from '../auth/objects.ts';
import { writeAudit, type Db } from '../db/db.ts';
import type { Ledger } from '../ledger/ledger.ts';
import { ApiError } from '../protocol/wire.ts';
import type { Clock } from '../util/ids.ts';

export const VENDOR_MODES = ['single', 'multi', 'gacha'] as const;
export type VendorMode = (typeof VENDOR_MODES)[number];
export type MerchantStatus = 'pending' | 'approved' | 'blocked';

export const SHOP = {
  /** A menu vendor shows at most this many products (the size of an in-world dialog). */
  maxMultiProducts: 12,
  maxGachaPrizes: 24,
  maxPrice: 1_000_000,
  /** A failed delivery may be refunded by the vendor for this long after the sale. */
  refundWindowSeconds: 120,
  /** Most purchases one buyer may make at one vendor per minute. */
  purchasesPerMinute: 10,
} as const;

export interface ProductInput {
  objectName: string;
  displayName: string;
  price: number;
  lindenPrice?: number;
  weight?: number;
}

export interface SyncInput {
  name: string;
  mode: VendorMode;
  gachaPrice?: number;
  products: ProductInput[];
}

export interface Product {
  slot: number;
  object_name: string;
  display_name: string;
  price: number;
  linden_price: number | null;
  weight: number;
}

export interface VendorRow {
  key_id: string;
  merchant_key: string;
  name: string;
  mode: VendorMode;
  gacha_price: number | null;
  active: number;
  synced_at: number;
}

export interface PurchaseResult {
  purchaseId: number;
  balance: number;
  slot: number;
  objectName: string;
  displayName: string;
  price: number;
}

export interface SaleRow {
  id: number;
  ts: number;
  vendor_name: string | null;
  buyer_key: string;
  buyer_name: string | null;
  display_name: string;
  currency: 'FS' | 'L$';
  amount: number;
  status: string;
}

function validPrice(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value >= 0 && value <= SHOP.maxPrice;
}

function cleanName(value: string, what: string): string {
  const name = value.trim();
  if (name.length === 0 || name.length > 63) throw new ApiError(400, 'BAD_REQUEST', `${what} must be 1 to 63 characters`);
  return name;
}

/**
 * Vendors: what they sell, and the sales themselves.
 *
 * The vendor object says who is buying; the server cannot check that. So the server
 * controls everything else: prices come from the catalog the merchant synced, a merchant
 * must be approved by an admin before anyone can be charged, purchases are rate limited
 * per buyer, and a vendor can refund only its own recent sales.
 */
export class Shop {
  private readonly db: Db;
  private readonly ledger: Ledger;
  private readonly accounts: Accounts;
  private readonly now: Clock;
  private readonly autoApprove: (avatarKey: string) => boolean;

  constructor(db: Db, ledger: Ledger, accounts: Accounts, now: Clock, autoApprove: (avatarKey: string) => boolean) {
    this.db = db;
    this.ledger = ledger;
    this.accounts = accounts;
    this.now = now;
    this.autoApprove = autoApprove;
  }

  // --- Catalog -----------------------------------------------------------------

  /** Replaces a vendor's catalog with what its notecard says. Returns the merchant's approval status. */
  sync(vendor: ObjectRow, input: SyncInput): MerchantStatus {
    const name = cleanName(input.name, 'Vendor name');
    const count = input.products.length;
    if (input.mode === 'single' && count !== 1) throw new ApiError(400, 'BAD_REQUEST', 'A single vendor sells exactly one product');
    if (input.mode === 'multi' && (count < 1 || count > SHOP.maxMultiProducts)) {
      throw new ApiError(400, 'BAD_REQUEST', `A menu vendor sells 1 to ${SHOP.maxMultiProducts} products`);
    }
    if (input.mode === 'gacha') {
      if (count < 1 || count > SHOP.maxGachaPrizes) {
        throw new ApiError(400, 'BAD_REQUEST', `A gacha holds 1 to ${SHOP.maxGachaPrizes} prizes`);
      }
      if (!validPrice(input.gachaPrice)) throw new ApiError(400, 'BAD_REQUEST', 'A gacha needs a price per pull');
    }

    const products = input.products.map((p) => {
      const price = input.mode === 'gacha' ? 0 : p.price;
      if (!validPrice(price)) throw new ApiError(400, 'BAD_REQUEST', 'Product price is out of range');
      if (p.lindenPrice !== undefined && (!Number.isInteger(p.lindenPrice) || p.lindenPrice < 1 || p.lindenPrice > SHOP.maxPrice)) {
        throw new ApiError(400, 'BAD_REQUEST', 'L$ price is out of range');
      }
      const weight = p.weight ?? 1;
      if (!Number.isInteger(weight) || weight < 1 || weight > 1_000_000) throw new ApiError(400, 'BAD_REQUEST', 'Prize weight is out of range');
      return {
        objectName: cleanName(p.objectName, 'Object name'),
        displayName: cleanName(p.displayName || p.objectName, 'Display name'),
        price,
        // L$ sales need the buyer to pay an exact amount, which only works for one product.
        lindenPrice: input.mode === 'single' ? (p.lindenPrice ?? null) : null,
        weight,
      };
    });

    const now = this.now();
    const merchant = vendor.owner_key;
    const run = this.db.transaction((): MerchantStatus => {
      // A merchant needs an account to be paid into. No starting balance is granted here.
      this.accounts.ensure(merchant);
      this.db
        .prepare('INSERT OR IGNORE INTO merchants (avatar_key, status, requested_at, decided_at, decided_by) VALUES (?, ?, ?, ?, ?)')
        .run(merchant, this.autoApprove(merchant) ? 'approved' : 'pending', now, this.autoApprove(merchant) ? now : null, this.autoApprove(merchant) ? 'system' : null);

      this.db
        .prepare(
          `INSERT INTO vendors (key_id, merchant_key, name, mode, gacha_price, synced_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (key_id) DO UPDATE SET
             merchant_key = excluded.merchant_key, name = excluded.name, mode = excluded.mode,
             gacha_price = excluded.gacha_price, synced_at = excluded.synced_at`,
        )
        .run(vendor.key_id, merchant, name, input.mode, input.mode === 'gacha' ? input.gachaPrice! : null, now);

      this.db.prepare('DELETE FROM vendor_products WHERE key_id = ?').run(vendor.key_id);
      const insert = this.db.prepare(
        `INSERT INTO vendor_products (key_id, slot, object_name, display_name, price, linden_price, weight)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      products.forEach((p, i) => insert.run(vendor.key_id, i + 1, p.objectName, p.displayName, p.price, p.lindenPrice, p.weight));

      return this.merchantStatus(merchant)!;
    });
    return run.immediate();
  }

  vendor(keyId: string): VendorRow | undefined {
    return this.db.prepare('SELECT * FROM vendors WHERE key_id = ?').get(keyId) as VendorRow | undefined;
  }

  products(keyId: string): Product[] {
    return this.db
      .prepare('SELECT slot, object_name, display_name, price, linden_price, weight FROM vendor_products WHERE key_id = ? ORDER BY slot')
      .all(keyId) as Product[];
  }

  merchantStatus(avatarKey: string): MerchantStatus | undefined {
    const row = this.db.prepare('SELECT status FROM merchants WHERE avatar_key = ?').get(avatarKey) as
      | { status: MerchantStatus }
      | undefined;
    return row?.status;
  }

  // --- Sales -------------------------------------------------------------------

  /**
   * Charges the buyer the catalog price and pays the merchant. For a gacha the server picks
   * the prize. `ref` is chosen by the vendor per purchase attempt: sending the same ref again
   * returns the first result and charges nothing more.
   */
  purchase(vendorObject: ObjectRow, buyerKey: string, slot: number | undefined, ref: string): PurchaseResult {
    const now = this.now();
    const run = this.db.transaction((): PurchaseResult => {
      const vendor = this.vendor(vendorObject.key_id);
      if (!vendor) throw new ApiError(409, 'NOT_SYNCED', 'This vendor has not sent its catalog yet');

      const earlier = this.db
        .prepare('SELECT id, buyer_key, slot, object_name, display_name, amount FROM purchases WHERE vendor_key_id = ? AND ref = ?')
        .get(vendor.key_id, ref) as
        | { id: number; buyer_key: string; slot: number; object_name: string; display_name: string; amount: number }
        | undefined;
      if (earlier) {
        if (earlier.buyer_key !== buyerKey) throw new ApiError(409, 'REF_REUSED', 'Purchase reference was already used');
        return {
          purchaseId: earlier.id,
          balance: this.ledger.balance(buyerKey, 'FS'),
          slot: earlier.slot,
          objectName: earlier.object_name,
          displayName: earlier.display_name,
          price: earlier.amount,
        };
      }

      if (!vendor.active) throw new ApiError(403, 'VENDOR_OFF', 'This vendor is switched off');
      const status = this.merchantStatus(vendor.merchant_key);
      if (status !== 'approved') {
        throw new ApiError(403, status === 'blocked' ? 'MERCHANT_BLOCKED' : 'NOT_APPROVED', 'This merchant is not approved to sell yet');
      }

      const buyer = this.accounts.get(buyerKey);
      if (!buyer) throw new ApiError(404, 'NOT_REGISTERED', 'Register at an FFAP terminal first');
      if (buyer.status === 'disabled') throw new ApiError(403, 'DISABLED', 'This account is disabled');

      const recent = (
        this.db
          .prepare('SELECT COUNT(*) AS n FROM purchases WHERE vendor_key_id = ? AND buyer_key = ? AND ts > ?')
          .get(vendor.key_id, buyerKey, now - 60) as { n: number }
      ).n;
      if (recent >= SHOP.purchasesPerMinute) throw new ApiError(429, 'SLOW_DOWN', 'Too many purchases. Wait a minute.');

      const catalog = this.products(vendor.key_id);
      let product: Product | undefined;
      let price: number;
      if (vendor.mode === 'gacha') {
        let roll = randomInt(catalog.reduce((sum, p) => sum + p.weight, 0));
        product = catalog.find((p) => (roll -= p.weight) < 0);
        price = vendor.gacha_price ?? 0;
      } else {
        product = catalog.find((p) => p.slot === slot);
        price = product?.price ?? 0;
      }
      if (!product) throw new ApiError(404, 'NO_PRODUCT', 'That product is not for sale here');

      // A merchant buying from their own vendor is a delivery test: nothing is charged.
      const isTest = buyerKey === vendor.merchant_key;
      const info = this.db
        .prepare(
          `INSERT INTO purchases (ts, vendor_key_id, merchant_key, buyer_key, ref, slot, object_name, display_name, currency, amount, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'FS', ?, ?)`,
        )
        .run(now, vendor.key_id, vendor.merchant_key, buyerKey, ref, product.slot, product.object_name, product.display_name, isTest ? 0 : price, isTest ? 'test' : 'paid');
      const purchaseId = Number(info.lastInsertRowid);

      if (!isTest && price > 0) {
        this.ledger.transfer(buyerKey, vendor.merchant_key, 'FS', price, {
          kind: 'purchase',
          actor: `object:${vendor.key_id}`,
          refType: 'purchase',
          refId: String(purchaseId),
          memo: product.display_name,
          idemKey: `purchase:${purchaseId}`,
        });
      }
      return {
        purchaseId,
        balance: this.ledger.balance(buyerKey, 'FS'),
        slot: product.slot,
        objectName: product.object_name,
        displayName: product.display_name,
        price: isTest ? 0 : price,
      };
    });
    return run.immediate();
  }

  /**
   * Gives the buyer their F$ back when the vendor could not deliver. Only the vendor that
   * made the sale may refund it, once, and only shortly afterwards. Returns the buyer's balance.
   */
  refund(vendorObject: ObjectRow, purchaseId: number): number {
    const now = this.now();
    const run = this.db.transaction((): number => {
      const sale = this.db
        .prepare("SELECT buyer_key, merchant_key, amount, ts, display_name FROM purchases WHERE id = ? AND vendor_key_id = ? AND currency = 'FS'")
        .get(purchaseId, vendorObject.key_id) as
        | { buyer_key: string; merchant_key: string; amount: number; ts: number; display_name: string }
        | undefined;
      if (!sale) throw new ApiError(404, 'NO_PURCHASE', 'No such purchase at this vendor');
      if (now - sale.ts > SHOP.refundWindowSeconds) throw new ApiError(409, 'TOO_LATE', 'That purchase can no longer be refunded here');

      const claimed = this.db
        .prepare("UPDATE purchases SET status = 'refunded', refunded_at = ? WHERE id = ? AND status = 'paid'")
        .run(now, purchaseId);
      if (claimed.changes !== 1) throw new ApiError(409, 'NOT_REFUNDABLE', 'That purchase was already refunded or was not charged');

      if (sale.amount > 0) {
        this.ledger.transfer(sale.merchant_key, sale.buyer_key, 'FS', sale.amount, {
          kind: 'refund',
          actor: `object:${vendorObject.key_id}`,
          refType: 'purchase',
          refId: String(purchaseId),
          memo: sale.display_name,
          idemKey: `refund:${purchaseId}`,
        });
      }
      return this.ledger.balance(sale.buyer_key, 'FS');
    });
    return run.immediate();
  }

  /** Records a sale paid in L$. No F$ moves: the L$ went from buyer to merchant in world. */
  lindenSale(vendorObject: ObjectRow, buyerKey: string, amount: number, ref: string): void {
    const vendor = this.vendor(vendorObject.key_id);
    const product = vendor ? this.products(vendor.key_id).find((p) => p.linden_price === amount) : undefined;
    if (!vendor || !product) throw new ApiError(404, 'NO_PRODUCT', 'Nothing here sells for that L$ amount');
    this.db
      .prepare(
        `INSERT OR IGNORE INTO purchases (ts, vendor_key_id, merchant_key, buyer_key, ref, slot, object_name, display_name, currency, amount, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'L$', ?, 'logged')`,
      )
      .run(this.now(), vendor.key_id, vendor.merchant_key, buyerKey, ref, product.slot, product.object_name, product.display_name, amount);
  }

  // --- Merchant portal -----------------------------------------------------------

  vendorsOf(merchantKey: string): Array<VendorRow & { status: string; last_seen: number | null; region: string | null }> {
    return this.db
      .prepare(
        `SELECT v.*, o.status, o.last_seen, o.region FROM vendors v JOIN objects o ON o.key_id = v.key_id
          WHERE v.merchant_key = ? ORDER BY v.name`,
      )
      .all(merchantKey) as Array<VendorRow & { status: string; last_seen: number | null; region: string | null }>;
  }

  salesOf(merchantKey: string, limit = 100): SaleRow[] {
    return this.db
      .prepare(
        `SELECT p.id, p.ts, v.name AS vendor_name, p.buyer_key, a.display_name AS buyer_name,
                p.display_name, p.currency, p.amount, p.status
           FROM purchases p LEFT JOIN vendors v ON v.key_id = p.vendor_key_id
                LEFT JOIN accounts a ON a.avatar_key = p.buyer_key
          WHERE p.merchant_key = ? ORDER BY p.id DESC LIMIT ?`,
      )
      .all(merchantKey, limit) as SaleRow[];
  }

  /** Sales in the last 30 days that were paid and not refunded. */
  totalsOf(merchantKey: string): { sales: number; fs: number; lindens: number } {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS sales,
                COALESCE(SUM(CASE WHEN currency = 'FS' THEN amount END), 0) AS fs,
                COALESCE(SUM(CASE WHEN currency = 'L$' THEN amount END), 0) AS lindens
           FROM purchases WHERE merchant_key = ? AND ts > ? AND status IN ('paid', 'logged')`,
      )
      .get(merchantKey, this.now() - 30 * 86400) as { sales: number; fs: number; lindens: number };
  }

  /** Lets a merchant switch one of their own vendors off or back on. */
  setVendorActive(merchantKey: string, keyId: string, active: boolean): boolean {
    return (
      this.db.prepare('UPDATE vendors SET active = ? WHERE key_id = ? AND merchant_key = ?').run(active ? 1 : 0, keyId, merchantKey)
        .changes === 1
    );
  }

  // --- Admin ---------------------------------------------------------------------

  listMerchants(): Array<{ avatar_key: string; display_name: string | null; status: MerchantStatus; requested_at: number; vendors: number }> {
    return this.db
      .prepare(
        `SELECT m.avatar_key, a.display_name, m.status, m.requested_at,
                (SELECT COUNT(*) FROM vendors v WHERE v.merchant_key = m.avatar_key) AS vendors
           FROM merchants m LEFT JOIN accounts a ON a.avatar_key = m.avatar_key
          ORDER BY (m.status = 'pending') DESC, m.requested_at DESC`,
      )
      .all() as Array<{ avatar_key: string; display_name: string | null; status: MerchantStatus; requested_at: number; vendors: number }>;
  }

  setMerchantStatus(adminKey: string, merchantKey: string, status: MerchantStatus): boolean {
    const now = this.now();
    const changed =
      this.db
        .prepare('UPDATE merchants SET status = ?, decided_at = ?, decided_by = ? WHERE avatar_key = ?')
        .run(status, now, adminKey, merchantKey).changes === 1;
    if (changed) writeAudit(this.db, now, `admin:${adminKey}`, `merchant_${status}`, merchantKey);
    return changed;
  }
}
