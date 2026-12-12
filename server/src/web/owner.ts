import { Hono } from 'hono';
import { html } from 'hono/html';
import type { Deps } from '../deps.ts';
import type { FrenzyRow } from '../frenzy/frenzies.ts';
import { FRENZY, frenzyCost, VALUE_MODES, type ValueMode } from '../game/rules.ts';
import { ApiError } from '../protocol/wire.ts';
import { parseUuid } from '../util/ids.ts';
import { formatSlt, sltToUnix } from '../util/slt.ts';
import { notice, page, type Html } from './layout.ts';
import { field, sessionGuards, type WebEnv } from './session.ts';

export const MODE_LABELS: Record<ValueMode, string> = {
  normal: 'Normal cards',
  extra: 'Extra',
  max: 'Max',
  obama: 'Obama',
};

/** Messages shown after a redirect, keyed by a code. Text from the URL is never rendered. */
const MESSAGES: Record<string, [text: string, tone: 'ok' | 'error']> = {
  booked: ['Frenzy booked.', 'ok'],
  cancelled_refunded: ['Frenzy cancelled. Your tokens were returned.', 'ok'],
  cancelled: ['Frenzy stopped. A frenzy that has started is not refunded.', 'ok'],
  converted: ['Tokens added.', 'ok'],
  slurl: ['Map link saved.', 'ok'],
  insufficient_funds: ['You do not have enough for that.', 'error'],
  not_registered: ['Register at an FFAP terminal first.', 'error'],
  overlap: ['That parcel already has a frenzy in that time.', 'error'],
  too_soon: ['A booked frenzy must start at least five minutes from now. Choose "Start now" to begin at once.', 'error'],
  too_far: ['A frenzy can be booked up to 30 days ahead.', 'error'],
  nothing_to_book: ['Choose a higher rate or better card values.', 'error'],
  not_your_parcel: ['You need a working spawner on that parcel to manage it.', 'error'],
  bad_slurl: ['Use a map link that starts with https://maps.secondlife.com/secondlife/', 'error'],
  already_over: ['That frenzy has already finished.', 'error'],
  already_cancelled: ['That frenzy was already cancelled.', 'error'],
  bad_request: ['That did not work. Check the values and try again.', 'error'],
};

/** Turns a failed action into a message code. Anything unexpected is rethrown. */
function failure(error: unknown): string {
  if (!(error instanceof ApiError)) throw error;
  const code = error.code.toLowerCase();
  return code in MESSAGES ? code : 'bad_request';
}

export function frenzyState(f: FrenzyRow, now: number): 'cancelled' | 'finished' | 'running' | 'booked' {
  if (f.status === 'cancelled') return 'cancelled';
  if (f.ends_at <= now) return 'finished';
  return f.starts_at <= now ? 'running' : 'booked';
}

const range = (from: number, to: number, step = 1): number[] =>
  Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

/** The parcel owner portal, mounted at /owner: tokens, map links and frenzies for parcels you run spawners on. */
export function ownerRoutes(deps: Deps): Hono<WebEnv> {
  const app = new Hono<WebEnv>();
  const { requireSession, requireCsrf } = sessionGuards(deps);
  app.use(requireSession);

  app.get('/', (c) => {
    const session = c.get('session');
    const me = session.avatarKey;
    const now = deps.now();
    const parcels = deps.frenzies.parcelsOf(me);
    const frenzies = deps.frenzies.listFor(parcels.map((p) => p.parcel_id));
    const parcelName = (id: string) => parcels.find((p) => p.parcel_id === id)?.name ?? '(unnamed parcel)';
    const message = MESSAGES[c.req.query('m') ?? ''];
    const csrf = html`<input type="hidden" name="_csrf" value="${session.csrf}" />`;

    const bookingForm = (parcelId: string): Html => html`<form method="post" action="/owner/frenzy" class="row" data-frenzy
        data-tiers="${JSON.stringify(FRENZY.tierCost)}">
      ${csrf}<input type="hidden" name="parcel" value="${parcelId}" />
      <label>Rate <select name="mult">${range(FRENZY.minMult, FRENZY.maxMult).map(
        (m) => html`<option value="${m}" ${m === 2 ? 'selected' : ''}>${m}x${m === 1 ? ' (normal)' : ''}</option>`,
      )}</select></label>
      <label>Length <select name="duration">${range(FRENZY.minDuration, FRENZY.maxDuration, FRENZY.durationStep).map(
        (d) => html`<option value="${d}" ${d === 20 ? 'selected' : ''}>${d} minutes</option>`,
      )}</select></label>
      <label>Card values <select name="mode">${VALUE_MODES.map(
        (mode) => html`<option value="${mode}">${MODE_LABELS[mode]}${FRENZY.tierCost[mode] > 0 ? ` (+${FRENZY.tierCost[mode]})` : ''}</option>`,
      )}</select></label>
      <label>Start (SLT), or leave empty to start now <input type="datetime-local" name="start" /></label>
      <button type="submit">Book</button>
      <span class="muted">Cost: <strong data-cost>${frenzyCost(2, 20, 'normal')} token</strong></span>
    </form>`;

    return c.html(
      page(
        'My parcels',
        html`<h1>My parcels</h1>
          ${message ? notice(message[0], message[1]) : ''}
          <div class="tiles">
            <div class="card"><div class="muted">Frenzy tokens</div><div class="amount">${deps.ledger.balance(me, 'TOKEN')}</div></div>
            <div class="card"><div class="muted">Balance</div><div class="amount">${deps.ledger.balance(me, 'FS')} F$</div></div>
          </div>

          <h2>Get tokens</h2>
          <p class="muted">Buy tokens for L$${FRENZY.lindenPerToken} each at an FFAP token seller in world, or trade
            ${FRENZY.fsPerToken} F$ for one here.</p>
          <form method="post" action="/owner/convert" class="row">
            ${csrf}
            <label>Tokens to get for F$ <input type="number" name="tokens" min="1" max="1000" step="1" value="1" required /></label>
            <button type="submit" class="secondary">Trade F$ for tokens</button>
          </form>

          ${parcels.length === 0
            ? html`<div class="card"><p>You have no parcels here yet. Get a Spawner Code from an FFAP terminal, set up an
                FFAP spawner on your land, and it will appear on this page.</p></div>`
            : html`<p class="muted">A frenzy multiplies how fast cards appear and how many your parcel can hold, and can improve
                their values. It costs one token per extra multiple of the rate for every 20 minutes, plus the card value tier.</p>`}

          ${parcels.map((p) => {
            const running = deps.frenzies.activeFor(p.parcel_id);
            return html`<h2>${p.name ?? '(unnamed parcel)'}</h2>
              <p class="muted">${p.region ?? 'unknown region'} · ${p.area} m²
                ${running ? html` · <strong>Frenzy running: ${running.mult}x, ${MODE_LABELS[running.valueMode]}, until ${formatSlt(running.endsAt)}</strong>` : ''}</p>
              <form method="post" action="/owner/parcels/${p.parcel_id}/slurl" class="row">
                ${csrf}
                <label>Map link for the public directory
                  <input type="url" name="slurl" size="48" maxlength="255" value="${p.public_slurl ?? ''}"
                    placeholder="https://maps.secondlife.com/secondlife/Region/128/128/25" /></label>
                <button type="submit" class="secondary">Save</button>
              </form>
              ${bookingForm(p.parcel_id)}`;
          })}

          ${frenzies.length > 0
            ? html`<h2>Frenzies</h2>
                <div class="table-wrap"><table>
                  <thead><tr><th>Parcel</th><th>Starts</th><th>Ends</th><th>Rate</th><th>Cards</th><th class="num">Tokens</th><th>Status</th><th></th></tr></thead>
                  <tbody>${frenzies.map((f) => {
                    const state = frenzyState(f, now);
                    return html`<tr><td>${parcelName(f.parcel_id)}</td><td>${formatSlt(f.starts_at)}</td><td>${formatSlt(f.ends_at)}</td>
                      <td>${f.mult}x</td><td>${MODE_LABELS[f.value_mode]}</td><td class="num">${f.tokens}</td><td>${state}</td>
                      <td>${state === 'booked' || state === 'running'
                        ? html`<form method="post" action="/owner/frenzy/${f.id}/cancel" class="inline">${csrf}
                            <button type="submit" class="danger">${state === 'running' ? 'Stop (no refund)' : 'Cancel'}</button></form>`
                        : ''}</td></tr>`;
                  })}</tbody>
                </table></div>`
            : ''}
          <script src="/assets/frenzy.js" defer></script>`,
        'user',
      ),
    );
  });

  app.post('/convert', requireCsrf, async (c) => {
    let code = 'converted';
    try {
      deps.frenzies.convert(c.get('session').avatarKey, Number(field(await c.req.parseBody(), 'tokens')));
    } catch (error) {
      code = failure(error);
    }
    return c.redirect(`/owner?m=${code}`, 303);
  });

  app.post('/parcels/:id/slurl', requireCsrf, async (c) => {
    const id = parseUuid(c.req.param('id'));
    if (!id) return c.notFound();
    let code = 'slurl';
    try {
      deps.frenzies.setSlurl(c.get('session').avatarKey, id, field(await c.req.parseBody(), 'slurl'));
    } catch (error) {
      code = failure(error);
    }
    return c.redirect(`/owner?m=${code}`, 303);
  });

  app.post('/frenzy', requireCsrf, async (c) => {
    const form = await c.req.parseBody();
    const parcelId = parseUuid(field(form, 'parcel'));
    const start = field(form, 'start');
    const startsAt = start === '' ? undefined : sltToUnix(start);
    let code = 'booked';
    try {
      if (!parcelId || (start !== '' && startsAt === undefined)) throw new ApiError(400, 'BAD_REQUEST');
      deps.frenzies.book(c.get('session').avatarKey, {
        parcelId,
        mult: Number(field(form, 'mult')),
        durationMinutes: Number(field(form, 'duration')),
        valueMode: field(form, 'mode') as ValueMode,
        startsAt,
      });
    } catch (error) {
      code = failure(error);
    }
    return c.redirect(`/owner?m=${code}`, 303);
  });

  app.post('/frenzy/:id/cancel', requireCsrf, (c) => {
    let code: string;
    try {
      const refunded = deps.frenzies.cancel(c.get('session').avatarKey, Number(c.req.param('id')));
      code = refunded > 0 ? 'cancelled_refunded' : 'cancelled';
    } catch (error) {
      if (error instanceof ApiError && error.code === 'NO_FRENZY') return c.notFound();
      code = failure(error);
    }
    return c.redirect(`/owner?m=${code}`, 303);
  });

  return app;
}

/** Live cost preview for the booking form. The server works the cost out again when the form is sent. */
export const frenzyJs = `
document.querySelectorAll('form[data-frenzy]').forEach(function (form) {
  var tiers = JSON.parse(form.dataset.tiers);
  var out = form.querySelector('[data-cost]');
  function update() {
    var cost = Math.ceil((Number(form.mult.value) - 1) * (Number(form.duration.value) / 20) + tiers[form.mode.value]);
    out.textContent = cost > 0 ? cost + (cost === 1 ? ' token' : ' tokens') : 'nothing to book';
  }
  form.addEventListener('change', update);
  update();
});
`;
