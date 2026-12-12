import { Hono, type MiddlewareHandler } from 'hono';
import { html } from 'hono/html';
import { ADMIN_UNLOCK_SECONDS } from '../auth/admin.ts';
import { OBJECT_KINDS, type ObjectKind } from '../auth/objects.ts';
import type { Deps } from '../deps.ts';
import type { Currency } from '../ledger/ledger.ts';
import { ApiError } from '../protocol/wire.ts';
import { parseUuid } from '../util/ids.ts';
import { sltToUnix } from '../util/slt.ts';
import { notice, page, type Html } from './layout.ts';
import { field, formatTime, sessionGuards, type WebEnv } from './session.ts';

/** Messages shown after a redirect. Only these codes are ever rendered, never text from the URL. */
const MESSAGES: Record<string, [text: string, tone: 'ok' | 'error']> = {
  adjusted: ['Balance adjusted.', 'ok'],
  status: ['Account status changed.', 'ok'],
  revoked: ['Object revoked. It can no longer call the server.', 'ok'],
  cap: ['Parcel cap saved.', 'ok'],
  merchant: ['Merchant status changed.', 'ok'],
  merge: ['Directory listing saved.', 'ok'],
  hunt: ['Hunt card saved.', 'ok'],
  invalid: ['That did not work. Check the values and try again.', 'error'],
  funds: ['The account does not hold that much.', 'error'],
  reason: ['A reason is required.', 'error'],
};

function flash(code: string | undefined): Html | '' {
  const message = code ? MESSAGES[code] : undefined;
  return message ? notice(message[0], message[1]) : '';
}

/** Maps a failed action to a message code for the redirect. */
function failureCode(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'INSUFFICIENT_FUNDS') return 'funds';
    if (error.message.includes('reason')) return 'reason';
    return 'invalid';
  }
  throw error;
}

/**
 * The admin panel, mounted at /admin. A visitor needs a session for an allowlisted avatar
 * (anyone else gets a plain 404) and must have entered the admin password within the hour.
 */
export function adminRoutes(deps: Deps): Hono<WebEnv> {
  const app = new Hono<WebEnv>();
  const { requireSession, requireCsrf } = sessionGuards(deps);

  const requireAdminAvatar: MiddlewareHandler<WebEnv> = async (c, next) => {
    if (!deps.adminAuth.isAdminAvatar(c.get('session').avatarKey)) return c.notFound();
    await next();
  };
  const requireUnlocked: MiddlewareHandler<WebEnv> = async (c, next) => {
    if (c.get('session').adminUntil <= deps.now()) return c.redirect('/admin/unlock', 303);
    await next();
  };

  app.use(requireSession, requireAdminAvatar);

  // --- Password gate ---------------------------------------------------------

  const unlockPage = (csrf: string, error?: string): Html =>
    page(
      'Admin',
      html`<h1>Admin</h1>
        ${error ? notice(error, 'error') : ''}
        ${deps.adminAuth.hasPassword()
          ? html`<form method="post" action="/admin/unlock" class="card">
              <input type="hidden" name="_csrf" value="${csrf}" />
              <label>Admin password <input type="password" name="password" autocomplete="current-password" required autofocus /></label>
              <p><button type="submit">Unlock</button></p>
            </form>`
          : html`<p>No admin password is set. Run <code>npm run cli -- set-admin-password</code> on the server.</p>`}`,
      'user',
    );

  app.get('/unlock', (c) => c.html(unlockPage(c.get('session').csrf)));

  app.post('/unlock', requireCsrf, async (c) => {
    const session = c.get('session');
    const result = deps.adminAuth.checkPassword(session.avatarKey, field(await c.req.parseBody(), 'password'));
    if (result === 'ok') {
      deps.sessions.unlockAdmin(c.get('sessionId'), deps.now() + ADMIN_UNLOCK_SECONDS);
      return c.redirect('/admin', 303);
    }
    const message = result === 'locked' ? 'Too many attempts. Try again in 15 minutes.' : 'Wrong password.';
    return c.html(unlockPage(session.csrf, message), result === 'locked' ? 429 : 403);
  });

  app.use(requireUnlocked);

  // --- Dashboard -------------------------------------------------------------

  app.get('/', (c) => {
    const d = deps.admin.dashboard();
    const tile = (label: string, value: string | number, note = '') =>
      html`<div class="card"><div class="muted">${label}</div><div class="amount">${value}</div>
        <div class="muted">${note}</div></div>`;
    return c.html(
      page(
        'Admin',
        html`<h1>Dashboard</h1>
          ${d.integrityProblems.length > 0
            ? html`<div class="notice error"><strong>The ledger and balances disagree.</strong>
                <ul>${d.integrityProblems.slice(0, 20).map((p) => html`<li>${p}</li>`)}</ul></div>`
            : html`<p class="muted">Ledger and balances agree.</p>`}
          <div class="tiles">
            ${tile('Accounts', d.accounts, `${d.disabledAccounts} disabled`)}
            ${tile('F$ in circulation', d.fsInCirculation)}
            ${tile('Frenzy tokens held', d.tokensInCirculation)}
            ${tile('Live cards', d.liveCards)}
            ${tile('Collected, last 24 h', d.collectedLastDay.cards, `${d.collectedLastDay.value} F$`)}
          </div>
          <h2>Objects</h2>
          <div class="table-wrap"><table>
            <thead><tr><th>Kind</th><th class="num">Active</th><th class="num">Revoked</th></tr></thead>
            <tbody>${d.objectsByKind.map(
              (o) => html`<tr><td>${o.kind}</td><td class="num">${o.active}</td><td class="num">${o.revoked}</td></tr>`,
            )}</tbody>
          </table></div>`,
        'admin',
      ),
    );
  });

  // --- Accounts --------------------------------------------------------------

  app.get('/accounts', (c) => {
    const query = c.req.query('q') ?? '';
    const rows = deps.admin.searchAccounts(query);
    return c.html(
      page(
        'Accounts',
        html`<h1>Accounts</h1>
          <form method="get" action="/admin/accounts" class="row">
            <label>Name or avatar key <input type="search" name="q" value="${query}" /></label>
            <button type="submit">Search</button>
          </form>
          <div class="table-wrap"><table>
            <thead><tr><th>Name</th><th>Avatar key</th><th>Status</th><th class="num">F$</th><th>Registered</th></tr></thead>
            <tbody>${rows.map(
              (a) => html`<tr>
                <td><a href="/admin/accounts/${a.avatar_key}">${a.display_name ?? '(no name)'}</a></td>
                <td class="key">${a.avatar_key}</td><td>${a.status}</td>
                <td class="num">${a.balance}</td><td>${formatTime(a.created_at)}</td></tr>`,
            )}</tbody>
          </table></div>
          ${rows.length === 0 ? html`<p class="muted">No accounts match.</p>` : ''}`,
        'admin',
      ),
    );
  });

  app.get('/accounts/:key', (c) => {
    const key = parseUuid(c.req.param('key'));
    const account = key ? deps.accounts.get(key) : undefined;
    if (!key || !account) return c.notFound();
    const csrf = c.get('session').csrf;
    const lines = deps.ledger.statement(key, 'FS', 100);
    const disabled = account.status === 'disabled';
    return c.html(
      page(
        account.display_name ?? 'Account',
        html`<h1>${account.display_name ?? '(no name)'}</h1>
          <p class="key">${key}</p>
          ${flash(c.req.query('m'))}
          <div class="tiles">
            <div class="card"><div class="muted">Balance</div><div class="amount">${deps.ledger.balance(key, 'FS')} F$</div></div>
            <div class="card"><div class="muted">Frenzy tokens</div><div class="amount">${deps.ledger.balance(key, 'TOKEN')}</div></div>
            <div class="card"><div class="muted">Status</div><div class="amount">${account.status}</div></div>
          </div>

          <h2>Adjust balance</h2>
          <form method="post" action="/admin/accounts/${key}/adjust" class="row">
            <input type="hidden" name="_csrf" value="${csrf}" />
            <label>Currency <select name="currency"><option value="FS">F$</option><option value="TOKEN">Frenzy tokens</option></select></label>
            <label>Amount (negative removes) <input type="number" name="delta" step="1" required /></label>
            <label>Reason <input type="text" name="reason" maxlength="200" required /></label>
            <button type="submit">Apply</button>
          </form>

          <form method="post" action="/admin/accounts/${key}/status" class="row">
            <input type="hidden" name="_csrf" value="${csrf}" />
            <input type="hidden" name="status" value="${disabled ? 'active' : 'disabled'}" />
            <button type="submit" class="${disabled ? 'secondary' : 'danger'}">${disabled ? 'Enable account' : 'Disable account'}</button>
          </form>

          <h2>F$ history</h2>
          <div class="table-wrap"><table>
            <thead><tr><th>When</th><th>What</th><th class="num">Change</th><th>Note</th></tr></thead>
            <tbody>${lines.map(
              (l) => html`<tr><td>${formatTime(l.ts)}</td><td>${l.kind}</td>
                <td class="num ${l.delta < 0 ? 'neg' : ''}">${l.delta > 0 ? '+' : ''}${l.delta}</td><td>${l.memo ?? ''}</td></tr>`,
            )}</tbody>
          </table></div>`,
        'admin',
      ),
    );
  });

  app.post('/accounts/:key/adjust', requireCsrf, async (c) => {
    const key = parseUuid(c.req.param('key'));
    if (!key || !deps.accounts.get(key)) return c.notFound();
    const form = await c.req.parseBody();
    const currency: Currency = field(form, 'currency') === 'TOKEN' ? 'TOKEN' : 'FS';
    let code = 'adjusted';
    try {
      deps.admin.adjust(c.get('session').avatarKey, key, currency, Number(field(form, 'delta')), field(form, 'reason'));
    } catch (error) {
      code = failureCode(error);
    }
    return c.redirect(`/admin/accounts/${key}?m=${code}`, 303);
  });

  app.post('/accounts/:key/status', requireCsrf, async (c) => {
    const key = parseUuid(c.req.param('key'));
    if (!key) return c.notFound();
    const status = field(await c.req.parseBody(), 'status') === 'disabled' ? 'disabled' : 'active';
    const changed = deps.admin.setAccountStatus(c.get('session').avatarKey, key, status);
    return changed ? c.redirect(`/admin/accounts/${key}?m=status`, 303) : c.notFound();
  });

  // --- Objects and enrollment codes ------------------------------------------

  const objectsPage = (csrf: string, extra: Html | '' = ''): Html => {
    const rows = deps.admin.listObjects();
    return page(
      'Objects',
      html`<h1>Objects</h1>
        ${extra}
        <h2>Issue an enrollment code</h2>
        <p class="muted">The owner types the code into their object within 15 minutes. It works once.</p>
        <form method="post" action="/admin/codes" class="row">
          <input type="hidden" name="_csrf" value="${csrf}" />
          <label>Kind <select name="kind">${OBJECT_KINDS.map((k) => html`<option value="${k}">${k}</option>`)}</select></label>
          <label>Owner's avatar key <input type="text" name="avatar" size="38" required /></label>
          <button type="submit">Issue code</button>
        </form>
        <h2>Enrolled objects</h2>
        <div class="table-wrap"><table>
          <thead><tr><th>Kind</th><th>Name</th><th>Owner</th><th>Region</th><th>Last seen</th><th>Status</th><th></th></tr></thead>
          <tbody>${rows.map(
            (o) => html`<tr>
              <td>${o.kind}</td><td>${o.object_name ?? ''}<div class="key muted">${o.key_id}</div></td>
              <td class="key">${o.owner_key}</td><td>${o.region ?? ''}</td>
              <td>${formatTime(o.last_seen)}</td><td>${o.status}</td>
              <td>${o.status === 'revoked'
                ? ''
                : html`<form method="post" action="/admin/objects/${o.key_id}/revoke" class="inline">
                    <input type="hidden" name="_csrf" value="${csrf}" />
                    <button type="submit" class="danger">Revoke</button></form>`}</td></tr>`,
          )}</tbody>
        </table></div>
        ${rows.length === 0 ? html`<p class="muted">Nothing is enrolled yet.</p>` : ''}`,
      'admin',
    );
  };

  app.get('/objects', (c) => c.html(objectsPage(c.get('session').csrf, flash(c.req.query('m')))));

  app.post('/codes', requireCsrf, async (c) => {
    const session = c.get('session');
    const form = await c.req.parseBody();
    const kind = field(form, 'kind') as ObjectKind;
    const avatar = parseUuid(field(form, 'avatar'));
    if (!OBJECT_KINDS.includes(kind) || !avatar) {
      return c.html(objectsPage(session.csrf, notice('Choose a kind and enter a valid avatar key.', 'error')), 400);
    }
    const issued = deps.objects.issueCode(kind, avatar, `admin:${session.avatarKey}`);
    // Shown once, in the response to the POST, so it is never in a URL or the browser history.
    return c.html(
      objectsPage(
        session.csrf,
        html`<div class="card"><div class="muted">Enrollment code for a ${kind}, valid until ${formatTime(issued.expiresAt)}</div>
          <div class="amount key">${issued.code}</div></div>`,
      ),
    );
  });

  app.post('/objects/:keyId/revoke', requireCsrf, (c) => {
    const revoked = deps.admin.revokeObject(c.get('session').avatarKey, c.req.param('keyId'));
    return revoked ? c.redirect('/admin/objects?m=revoked', 303) : c.notFound();
  });

  // --- Parcels ---------------------------------------------------------------

  app.get('/parcels', (c) => {
    const csrf = c.get('session').csrf;
    const rows = deps.admin.listParcels();
    return c.html(
      page(
        'Parcels',
        html`<h1>Parcels</h1>
          ${flash(c.req.query('m'))}
          <p class="muted">A fixed cap replaces the area-based cap. Set it to 0 to go back to the area-based cap.</p>
          <div class="table-wrap"><table>
            <thead><tr><th>Parcel</th><th>Region</th><th class="num">Area</th><th class="num">Spawners now</th><th>Last seen</th><th>Fixed cap</th><th>List in directory under</th></tr></thead>
            <tbody>${rows.map(
              (p) => html`<tr>
                <td>${p.name ?? '(unnamed)'}<div class="key muted">${p.parcel_id}</div></td><td>${p.region ?? ''}</td>
                <td class="num">${p.area}</td><td class="num">${p.spawners}</td><td>${formatTime(p.last_seen)}</td>
                <td><form method="post" action="/admin/parcels/${p.parcel_id}/cap" class="inline">
                  <input type="hidden" name="_csrf" value="${csrf}" />
                  <input type="number" name="cap" min="0" max="100" step="1" value="${p.manual_cap}" aria-label="Fixed cap" />
                  <button type="submit" class="secondary">Save</button></form></td>
                <td><form method="post" action="/admin/parcels/${p.parcel_id}/merge" class="inline">
                  <input type="hidden" name="_csrf" value="${csrf}" />
                  <input type="text" name="into" size="36" value="${p.merged_into ?? ''}" placeholder="parcel id, or empty" aria-label="List under parcel" />
                  <button type="submit" class="secondary">Save</button></form></td></tr>`,
            )}</tbody>
          </table></div>
          ${rows.length === 0 ? html`<p class="muted">No spawner has reported yet.</p>` : ''}`,
        'admin',
      ),
    );
  });

  app.post('/parcels/:id/merge', requireCsrf, async (c) => {
    const id = parseUuid(c.req.param('id'));
    if (!id) return c.notFound();
    const into = field(await c.req.parseBody(), 'into');
    let code = 'merge';
    try {
      const target = into === '' ? null : parseUuid(into);
      if (target === null && into !== '') throw new ApiError(400, 'BAD_REQUEST');
      if (!deps.admin.setParcelMerge(c.get('session').avatarKey, id, target)) return c.notFound();
    } catch (error) {
      code = failureCode(error);
    }
    return c.redirect(`/admin/parcels?m=${code}`, 303);
  });

  app.post('/parcels/:id/cap', requireCsrf, async (c) => {
    const id = parseUuid(c.req.param('id'));
    if (!id) return c.notFound();
    let code = 'cap';
    try {
      const saved = deps.admin.setParcelCap(c.get('session').avatarKey, id, Number(field(await c.req.parseBody(), 'cap')));
      if (!saved) return c.notFound();
    } catch (error) {
      code = failureCode(error);
    }
    return c.redirect(`/admin/parcels?m=${code}`, 303);
  });

  // --- Merchants ---------------------------------------------------------------

  app.get('/merchants', (c) => {
    const csrf = c.get('session').csrf;
    const rows = deps.shop.listMerchants();
    const action = (key: string, status: string, label: string, style: string) =>
      html`<form method="post" action="/admin/merchants/${key}/status" class="inline">
        <input type="hidden" name="_csrf" value="${csrf}" /><input type="hidden" name="status" value="${status}" />
        <button type="submit" class="${style}">${label}</button></form>`;
    return c.html(
      page(
        'Merchants',
        html`<h1>Merchants</h1>
          ${flash(c.req.query('m'))}
          <p class="muted">A vendor names the buyer it charges, and the server cannot check that. Approve only merchants you trust.
            Customers cannot be charged at a merchant's vendors until the merchant is approved.</p>
          <div class="table-wrap"><table>
            <thead><tr><th>Merchant</th><th>Status</th><th class="num">Vendors</th><th>Asked</th><th></th></tr></thead>
            <tbody>${rows.map(
              (m) => html`<tr>
                <td>${m.display_name ?? '(no name)'}<div class="key muted">${m.avatar_key}</div></td>
                <td>${m.status}</td><td class="num">${m.vendors}</td><td>${formatTime(m.requested_at)}</td>
                <td>${m.status === 'approved' ? '' : action(m.avatar_key, 'approved', 'Approve', '')}
                  ${m.status === 'blocked' ? '' : action(m.avatar_key, 'blocked', 'Block', 'danger')}</td></tr>`,
            )}</tbody>
          </table></div>
          ${rows.length === 0 ? html`<p class="muted">No vendor has been set up yet.</p>` : ''}`,
        'admin',
      ),
    );
  });

  app.post('/merchants/:key/status', requireCsrf, async (c) => {
    const key = parseUuid(c.req.param('key'));
    const status = field(await c.req.parseBody(), 'status');
    if (!key || (status !== 'approved' && status !== 'blocked')) return c.notFound();
    const changed = deps.shop.setMerchantStatus(c.get('session').avatarKey, key, status);
    return changed ? c.redirect('/admin/merchants?m=merchant', 303) : c.notFound();
  });

  // --- Hunt cards ------------------------------------------------------------

  app.get('/hunt', (c) => {
    const csrf = c.get('session').csrf;
    const rows = deps.extras.listHuntCards();
    const localSlt = (ts: number | null) =>
      ts === null
        ? ''
        : new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles', dateStyle: 'short', timeStyle: 'short' })
            .format(new Date(ts * 1000))
            .replace(' ', 'T');
    return c.html(
      page(
        'Hunt cards',
        html`<h1>Hunt cards</h1>
          ${flash(c.req.query('m'))}
          <p class="muted">Hand-placed cards that stay in world and pay each avatar once. Issue a <code>huntcard</code> code on the
            Objects page, set the card up in world, then give it a value here. A card with value 0 pays nothing.</p>
          <div class="table-wrap"><table>
            <thead><tr><th>Card</th><th>Owner</th><th class="num">Collected</th><th>Settings</th></tr></thead>
            <tbody>${rows.map(
              (h) => html`<tr>
                <td>${h.object_name ?? ''}<div class="muted">${h.region ?? ''} · ${h.status} · seen ${formatTime(h.last_seen)}</div></td>
                <td class="key">${h.owner_key}</td><td class="num">${h.claims}</td>
                <td><form method="post" action="/admin/hunt/${h.key_id}" class="row">
                  <input type="hidden" name="_csrf" value="${csrf}" />
                  <label>Label <input type="text" name="label" maxlength="63" value="${h.label ?? ''}" /></label>
                  <label>F$ <input type="number" name="value" min="0" max="100" step="1" value="${h.value}" required /></label>
                  <label>Ends (SLT, optional) <input type="datetime-local" name="expires" value="${localSlt(h.expires_at)}" /></label>
                  <label>On <select name="active"><option value="1" ${h.active ? 'selected' : ''}>Yes</option>
                    <option value="0" ${h.active ? '' : 'selected'}>No</option></select></label>
                  <button type="submit" class="secondary">Save</button></form></td></tr>`,
            )}</tbody>
          </table></div>
          ${rows.length === 0 ? html`<p class="muted">No hunt card has been set up yet.</p>` : ''}`,
        'admin',
      ),
    );
  });

  app.post('/hunt/:keyId', requireCsrf, async (c) => {
    const form = await c.req.parseBody();
    const expires = field(form, 'expires');
    let code = 'hunt';
    try {
      const expiresAt = expires === '' ? null : sltToUnix(expires);
      if (expiresAt === undefined) throw new ApiError(400, 'BAD_REQUEST');
      const saved = deps.extras.configureHuntCard(c.get('session').avatarKey, c.req.param('keyId'), {
        label: field(form, 'label'),
        value: Number(field(form, 'value')),
        active: field(form, 'active') !== '0',
        expiresAt,
      });
      if (!saved) return c.notFound();
    } catch (error) {
      code = failureCode(error);
    }
    return c.redirect(`/admin/hunt?m=${code}`, 303);
  });

  // --- Token packs -----------------------------------------------------------

  const packsPage = (csrf: string, extra: Html | '' = ''): Html => {
    const batches = deps.extras.packBatches();
    return page(
      'Token packs',
      html`<h1>Token packs</h1>
        ${extra}
        <p class="muted">Frenzy token packs to sell as objects. Each unit needs its own code: rez the pack, touch it, and enter one.
          A code works once.</p>
        <form method="post" action="/admin/packs" class="row">
          <input type="hidden" name="_csrf" value="${csrf}" />
          <label>Batch name <input type="text" name="batch" maxlength="40" required /></label>
          <label>Packs <input type="number" name="count" min="1" max="200" step="1" value="10" required /></label>
          <label>Tokens in each <input type="number" name="tokens" min="1" max="100" step="1" value="1" required /></label>
          <button type="submit">Create codes</button>
        </form>
        <div class="table-wrap"><table>
          <thead><tr><th>Batch</th><th class="num">Tokens each</th><th class="num">Packs</th><th class="num">Claimed</th><th>Created</th></tr></thead>
          <tbody>${batches.map(
            (b) => html`<tr><td>${b.batch}</td><td class="num">${b.tokens}</td><td class="num">${b.total}</td>
              <td class="num">${b.claimed}</td><td>${formatTime(b.created_at)}</td></tr>`,
          )}</tbody>
        </table></div>`,
      'admin',
    );
  };

  app.get('/packs', (c) => c.html(packsPage(c.get('session').csrf)));

  app.post('/packs', requireCsrf, async (c) => {
    const session = c.get('session');
    const form = await c.req.parseBody();
    try {
      const codes = deps.extras.generatePacks(
        session.avatarKey,
        Number(field(form, 'count')),
        Number(field(form, 'tokens')),
        field(form, 'batch'),
      );
      // Shown once, in the response to the POST. Only hashes are kept.
      return c.html(
        packsPage(
          session.csrf,
          html`<div class="card"><p><strong>${codes.length} code(s) created.</strong> Copy them now: they are not stored and cannot be shown again.</p>
            <pre class="key">${codes.join('\n')}</pre></div>`,
        ),
      );
    } catch (error) {
      failureCode(error);
      return c.html(packsPage(session.csrf, notice('Check the batch name and the numbers, then try again.', 'error')), 400);
    }
  });

  // --- Audit -----------------------------------------------------------------

  app.get('/audit', (c) =>
    c.html(
      page(
        'Audit',
        html`<h1>Audit log</h1>
          <p class="muted">Admin and security events, newest first. Money movements are in each account's history.</p>
          <div class="table-wrap"><table>
            <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead>
            <tbody>${deps.admin.recentAudit().map(
              (a) => html`<tr><td>${formatTime(a.ts)}</td><td class="key">${a.actor}</td><td>${a.action}</td>
                <td class="key">${a.target ?? ''}</td><td class="key">${a.detail ?? ''}</td></tr>`,
            )}</tbody>
          </table></div>`,
        'admin',
      ),
    ),
  );

  return app;
}
