import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import { html } from 'hono/html';
import { secureHeaders } from 'hono/secure-headers';
import type { Deps } from '../deps.ts';
import { adminRoutes } from './admin.ts';
import { homePage } from './home.ts';
import { formatSlt } from '../util/slt.ts';
import { getOfficeUrl, page, siteCss, type Html } from './layout.ts';
import { merchantRoutes } from './merchant.ts';
import { frenzyJs, MODE_LABELS, ownerRoutes } from './owner.ts';
import { formatTime, SESSION_COOKIE, sessionGuards, type WebEnv } from './session.ts';

/** What each kind of ledger transaction is called on a player's statement. */
const KIND_LABELS: Record<string, string> = {
  register_bonus: 'Welcome bonus',
  card_collect: 'Card collected',
  admin_adjust: 'Adjustment by FFAP staff',
  opening_balance: 'Balance carried over',
  purchase: 'Purchase',
  refund: 'Refund',
  allotment: 'Weekly benefits',
  hunt_card: 'Hunt card collected',
  token_convert: 'Traded for frenzy tokens',
};

/** A purchase is one ledger kind seen from two sides: money out for the buyer, in for the merchant. */
function describe(kind: string, delta: number, memo: string | null): string {
  const label = kind === 'purchase' && delta > 0 ? 'Sale' : (KIND_LABELS[kind] ?? kind);
  return (kind === 'purchase' || kind === 'refund') && memo ? `${label}: ${memo}` : label;
}

const STATEMENT_PAGE = 25;

/** Pages for people: sign-in by one-time link, the account page, and the admin panel. */
export function webRoutes(deps: Deps): Hono<WebEnv> {
  const app = new Hono<WebEnv>();
  const secureCookies = deps.config.env === 'production';
  const { requireSession, requireCsrf } = sessionGuards(deps);

  app.use(
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        baseUri: ["'none'"],
      },
      referrerPolicy: 'no-referrer',
    }),
  );

  // Form posts must come from our own pages. This also stops another site from
  // signing a visitor in with someone else's login link.
  app.use(csrf({ origin: deps.config.baseUrl }));

  const linkExpired = (c: Context) =>
    c.html(page('Link expired', html`<h1>This link has expired</h1>
      <p>Login links work once and last five minutes. Touch an FFAP terminal in world to get a new one.</p>`), 404);

  app.get('/assets/site.css', (c) =>
    c.body(siteCss, 200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }),
  );

  app.get('/assets/frenzy.js', (c) =>
    c.body(frenzyJs, 200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }),
  );

  app.get('/healthz', (c) => c.text('ok'));

  /** The public list of places to collect cards. `limit` shortens it for the homepage. */
  const directoryList = (limit?: number): Html => {
    const entries = deps.frenzies.directory();
    const shown = limit === undefined ? entries : entries.slice(0, limit);
    if (shown.length === 0) return html`<p class="muted">No parcels are spawning cards right now. Check back soon.</p>`;
    return html`<div class="table-wrap"><table>
      <thead><tr><th>Place</th><th>Region</th><th class="num">Cards</th><th>Frenzy</th></tr></thead>
      <tbody>${shown.map(
        (e) => html`<tr>
          <td>${e.public_slurl ? html`<a href="${e.public_slurl}" rel="noopener">${e.name ?? 'Unnamed parcel'}</a>` : (e.name ?? 'Unnamed parcel')}</td>
          <td>${(e.region ?? '').replace(/\s*\(.*$/, '')}</td>
          <td class="num">up to ${e.cap}</td>
          <td>${e.active
            ? html`<span class="frenzy-on">${e.active.mult}x ${MODE_LABELS[e.active.value_mode]}</span> until ${formatSlt(e.active.ends_at)}`
            : e.next
              ? html`${e.next.mult}x ${MODE_LABELS[e.next.value_mode]} at ${formatSlt(e.next.starts_at)}`
              : ''}</td></tr>`,
      )}</tbody>
    </table></div>`;
  };

  // The few images the site uses, read once at start-up. The service runs from the repo root.
  const images = new Map<string, Buffer>();
  for (const name of ['logo.png', 'card-front.png']) {
    const file = join(process.cwd(), 'server', 'assets', 'img', name);
    if (existsSync(file)) images.set(name, readFileSync(file));
  }
  app.get('/assets/img/:name', (c) => {
    const image = images.get(c.req.param('name'));
    if (!image) return c.notFound();
    return c.body(new Uint8Array(image), 200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
  });

  app.get('/', (c) => c.html(homePage(directoryList(5))));

  app.get('/directory', (c) => {
    c.header('Refresh', '60');
    return c.html(page('Parcel Directory', html`<p class="section-label">Live Data Feed — Parcel Status</p>
      <h1>Participating Parcels</h1>
      <p class="muted">Parcels distributing FFAP cards right now. Times are in SLT. This page refreshes every minute.</p>
      ${directoryList()}`));
  });

  app.get('/signed-out', (c) =>
    c.html(page('Sign in from in world', html`<p class="section-label">Identity Verification — Form FFAP-2</p>
      <h1>Sign in from in world</h1>
      <div class="card">
        <p>The portals have no passwords. The Office verifies who you are where it can see you: in Second Life.</p>
        <p><strong>Beneficiaries:</strong> touch any FFAP terminal and choose <em>My Account</em>.<br />
          <strong>Parcel owners:</strong> touch your spawner and choose <em>My Account</em>.<br />
          <strong>Vendors:</strong> touch your vendor and choose <em>My Account</em>.</p>
        <p class="muted">You are handed a link that works once and lasts five minutes. Open it and you are signed in for a day.</p>
      </div>
      <p><a href="${getOfficeUrl()}" class="btn" rel="noopener">Visit the Fenfarg FFAP Office</a></p>`)),
  );

  // Opening the link only shows a confirmation; the token is used up by the POST below.
  // This keeps link previews and scanners from burning the login.
  app.get('/login/:token', (c) => {
    const token = c.req.param('token');
    const avatarKey = deps.sessions.peekLoginToken(token);
    if (!avatarKey) return linkExpired(c);
    const name = deps.accounts.get(avatarKey)?.display_name;
    c.header('Cache-Control', 'no-store');
    return c.html(page('Sign in', html`<h1>Sign in to FFAP</h1>
      <div class="card">
        <p>Continue as ${name ? html`<strong>${name}</strong>` : 'this avatar'}:</p>
        <p class="key">${avatarKey}</p>
        <form method="post" action="/login/${token}"><button type="submit">Continue</button></form>
      </div>
      <p class="muted">If you did not ask for this link in world, close this page.</p>`));
  });

  app.post('/login/:token', (c) => {
    const avatarKey = deps.sessions.consumeLoginToken(c.req.param('token'));
    if (!avatarKey) return linkExpired(c);
    const { id, session } = deps.sessions.create(avatarKey);
    setCookie(c, SESSION_COOKIE, id, {
      httpOnly: true,
      secure: secureCookies,
      sameSite: 'Lax',
      path: '/',
      expires: new Date(session.expiresAt * 1000),
    });
    return c.redirect('/me', 303);
  });

  app.get('/me', requireSession, (c) => {
    const session = c.get('session');
    const account = deps.accounts.get(session.avatarKey);
    const isAdmin = deps.adminAuth.isAdminAvatar(session.avatarKey);

    const before = Number(c.req.query('before')) || undefined;
    const lines = account ? deps.ledger.statement(session.avatarKey, 'FS', STATEMENT_PAGE + 1, before) : [];
    const shown = lines.slice(0, STATEMENT_PAGE);
    const older = lines.length > STATEMENT_PAGE ? shown[shown.length - 1]!.txId : undefined;

    return c.html(page('My account', html`<h1>${account?.display_name ?? 'My account'}</h1>
      <p class="key">${session.avatarKey}</p>
      ${account?.status === 'disabled'
        ? html`<p class="notice error">This account is disabled. Contact FFAP staff in world.</p>`
        : ''}
      ${account
        ? html`<div class="tiles">
              <div class="card"><div class="muted">Balance</div><div class="amount">${deps.ledger.balance(session.avatarKey, 'FS')} F$</div></div>
              <div class="card"><div class="muted">Frenzy tokens</div><div class="amount">${deps.ledger.balance(session.avatarKey, 'TOKEN')}</div></div>
            </div>
            <h2>History</h2>
            ${shown.length === 0
              ? html`<p class="muted">Nothing yet. Go find some cards.</p>`
              : html`<div class="table-wrap"><table>
                  <thead><tr><th>When</th><th>What</th><th class="num">F$</th></tr></thead>
                  <tbody>${shown.map(
                    (l) => html`<tr><td>${formatTime(l.ts)}</td><td>${describe(l.kind, l.delta, l.memo)}</td>
                      <td class="num ${l.delta < 0 ? 'neg' : ''}">${l.delta > 0 ? '+' : ''}${l.delta}</td></tr>`,
                  )}</tbody>
                </table></div>`}
            ${older ? html`<p><a href="/me?before=${older}">Older</a></p>` : ''}`
        : html`<div class="card"><p>You are not registered yet. Touch an FFAP terminal in world to apply.</p></div>`}
      ${deps.frenzies.parcelsOf(session.avatarKey).length > 0 ? html`<p><a href="/owner">My parcels</a></p>` : ''}
      ${deps.shop.merchantStatus(session.avatarKey) ? html`<p><a href="/merchant">My vendors</a></p>` : ''}
      ${isAdmin ? html`<p><a href="/admin">Admin panel</a></p>` : ''}
      <form method="post" action="/logout">
        <input type="hidden" name="_csrf" value="${session.csrf}" />
        <button type="submit" class="secondary">Sign out</button>
      </form>`, 'user'));
  });

  app.post('/logout', requireSession, requireCsrf, (c) => {
    deps.sessions.destroy(c.get('sessionId'));
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.redirect('/signed-out', 303);
  });

  app.route('/admin', adminRoutes(deps));
  app.route('/merchant', merchantRoutes(deps));
  app.route('/owner', ownerRoutes(deps));

  return app;
}
