import { Hono, type Context } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import { html } from 'hono/html';
import { secureHeaders } from 'hono/secure-headers';
import type { Deps } from '../deps.ts';
import { adminRoutes } from './admin.ts';
import { page, siteCss } from './layout.ts';
import { merchantRoutes } from './merchant.ts';
import { formatTime, SESSION_COOKIE, sessionGuards, type WebEnv } from './session.ts';

/** What each kind of ledger transaction is called on a player's statement. */
const KIND_LABELS: Record<string, string> = {
  register_bonus: 'Welcome bonus',
  card_collect: 'Card collected',
  admin_adjust: 'Adjustment by FFAP staff',
  opening_balance: 'Balance carried over',
  purchase: 'Purchase',
  refund: 'Refund',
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

  app.get('/healthz', (c) => c.text('ok'));

  app.get('/', (c) =>
    c.html(page('Fantastic Food Assistance Program', html`<h1>Fantastic Food Assistance Program</h1>
      <p>Collect F$ cards in Second Life and spend them at participating vendors.</p>
      <p class="muted">To sign in, touch an FFAP terminal in world and open the link it gives you.</p>`)),
  );

  app.get('/signed-out', (c) =>
    c.html(page('Signed out', html`<h1>You are signed out</h1>
      <p>Touch an FFAP terminal in world and open the link it gives you to sign in.</p>`)),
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

  return app;
}
