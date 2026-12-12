import { Hono } from 'hono';
import { html } from 'hono/html';
import type { Deps } from '../deps.ts';
import { notice, page } from './layout.ts';
import { field, formatTime, sessionGuards, type WebEnv } from './session.ts';

const MODE_LABELS: Record<string, string> = { single: 'Single item', multi: 'Menu', gacha: 'Gacha' };

const STATUS_NOTES: Record<string, [text: string, tone: 'ok' | 'error']> = {
  pending: ['Your vendors are waiting for approval by FFAP staff. Customers cannot buy with F$ until then.', 'error'],
  blocked: ['FFAP staff have blocked sales at your vendors. Contact them in world.', 'error'],
};

/** The merchant portal, mounted at /merchant: a merchant's own vendors, catalogs and sales. */
export function merchantRoutes(deps: Deps): Hono<WebEnv> {
  const app = new Hono<WebEnv>();
  const { requireSession, requireCsrf } = sessionGuards(deps);
  app.use(requireSession);

  app.get('/', (c) => {
    const session = c.get('session');
    const me = session.avatarKey;
    const vendors = deps.shop.vendorsOf(me);
    const status = deps.shop.merchantStatus(me);
    const totals = deps.shop.totalsOf(me);
    const sales = deps.shop.salesOf(me);
    const statusNote = status ? STATUS_NOTES[status] : undefined;

    return c.html(
      page(
        'My vendors',
        html`<h1>My vendors</h1>
          ${statusNote ? notice(statusNote[0], statusNote[1]) : ''}
          ${vendors.length === 0
            ? html`<div class="card"><p>You have no vendors yet. Get a Vendor Code from an FFAP terminal, then touch your
                FFAP vendor and enter it.</p></div>`
            : html`<div class="tiles">
                  <div class="card"><div class="muted">Balance</div><div class="amount">${deps.ledger.balance(me, 'FS')} F$</div></div>
                  <div class="card"><div class="muted">Sales, last 30 days</div><div class="amount">${totals.sales}</div>
                    <div class="muted">${totals.fs} F$${totals.lindens > 0 ? html` and ${totals.lindens} L$` : ''}</div></div>
                </div>`}

          ${vendors.map((v) => {
            const products = deps.shop.products(v.key_id);
            const totalWeight = products.reduce((sum, p) => sum + p.weight, 0);
            return html`<h2>${v.name}</h2>
              <p class="muted">${MODE_LABELS[v.mode] ?? v.mode}${v.mode === 'gacha' ? html`, ${v.gacha_price} F$ per pull` : ''}
                · ${v.region ?? 'unknown region'} · last seen ${formatTime(v.last_seen)}
                · ${v.status === 'revoked' ? 'revoked by FFAP staff' : v.active ? 'on' : 'switched off'}</p>
              <div class="table-wrap"><table>
                <thead><tr><th>#</th><th>Item</th>
                  ${v.mode === 'gacha' ? html`<th class="num">Chance</th>` : html`<th class="num">F$</th><th class="num">L$</th>`}</tr></thead>
                <tbody>${products.map(
                  (p) => html`<tr><td>${p.slot}</td><td>${p.display_name}<div class="muted">${p.object_name}</div></td>
                    ${v.mode === 'gacha'
                      ? html`<td class="num">${((p.weight / totalWeight) * 100).toFixed(1)}%</td>`
                      : html`<td class="num">${p.price}</td><td class="num">${p.linden_price ?? ''}</td>`}</tr>`,
                )}</tbody>
              </table></div>
              ${v.status === 'revoked'
                ? ''
                : html`<form method="post" action="/merchant/vendors/${v.key_id}/active" class="row">
                    <input type="hidden" name="_csrf" value="${session.csrf}" />
                    <input type="hidden" name="active" value="${v.active ? '0' : '1'}" />
                    <button type="submit" class="secondary">${v.active ? 'Switch off' : 'Switch on'}</button>
                  </form>`}`;
          })}

          ${sales.length > 0
            ? html`<h2>Recent sales</h2>
                <div class="table-wrap"><table>
                  <thead><tr><th>When</th><th>Vendor</th><th>Item</th><th>Buyer</th><th class="num">Amount</th><th>Status</th></tr></thead>
                  <tbody>${sales.map(
                    (s) => html`<tr><td>${formatTime(s.ts)}</td><td>${s.vendor_name ?? ''}</td><td>${s.display_name}</td>
                      <td>${s.buyer_name ?? html`<span class="key">${s.buyer_key}</span>`}</td>
                      <td class="num">${s.amount} ${s.currency === 'FS' ? 'F$' : 'L$'}</td><td>${s.status}</td></tr>`,
                  )}</tbody>
                </table></div>`
            : ''}`,
        'user',
      ),
    );
  });

  app.post('/vendors/:keyId/active', requireCsrf, async (c) => {
    const active = field(await c.req.parseBody(), 'active') === '1';
    // Scoped to the signed-in merchant inside the query, so one merchant cannot touch another's vendor.
    const changed = deps.shop.setVendorActive(c.get('session').avatarKey, c.req.param('keyId'), active);
    return changed ? c.redirect('/merchant', 303) : c.notFound();
  });

  return app;
}
