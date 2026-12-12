import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';

export type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

export type Nav = 'none' | 'user' | 'admin';

/** Page shell shared by every portal. Interpolated values are escaped by hono/html. */
export function page(title: string, body: Html, nav: Nav = 'none'): Html {
  const links =
    nav === 'admin'
      ? html`<a href="/admin">Dashboard</a><a href="/admin/accounts">Accounts</a><a href="/admin/objects">Objects</a>
          <a href="/admin/merchants">Merchants</a><a href="/admin/hunt">Hunt cards</a><a href="/admin/packs">Token packs</a><a href="/admin/parcels">Parcels</a><a href="/admin/audit">Audit</a><a href="/me">My account</a>`
      : nav === 'user'
        ? html`<a href="/me">My account</a>`
        : '';
  return html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="referrer" content="no-referrer" />
    <title>${title} · FFAP</title>
    <link rel="stylesheet" href="/assets/site.css" />
  </head>
  <body>
    <header class="site-header">
      <a class="brand" href="/">FFAP</a>
      <nav><a href="/directory">Find cards</a>${links}</nav>
    </header>
    <main class="${nav === 'admin' ? 'wide' : ''}">${body}</main>
  </body>
</html>`;
}

/** A one-line notice shown after an action. `tone` picks the colour. */
export function notice(text: string, tone: 'ok' | 'error' = 'ok'): Html {
  return html`<p class="notice ${tone}" role="status">${text}</p>`;
}

export const siteCss = `
:root { color-scheme: light dark; --accent: #1f6f43; --muted: #6b7280; --line: #d1d5db; --bad: #b42318; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; }
.site-header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap;
  gap: 0.5rem; padding: 0.75rem 1.25rem; border-bottom: 1px solid var(--line); }
.site-header nav { display: flex; gap: 1rem; flex-wrap: wrap; }
.brand { font-weight: 700; color: var(--accent); text-decoration: none; }
main { max-width: 44rem; margin: 2rem auto; padding: 0 1.25rem; }
main.wide { max-width: 72rem; }
h1 { font-size: 1.5rem; margin: 0 0 1rem; }
h2 { font-size: 1.125rem; margin: 2rem 0 0.5rem; }
.card { border: 1px solid var(--line); border-radius: 0.5rem; padding: 1rem 1.25rem; margin: 1rem 0; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 1rem; }
.tiles .card { margin: 0; }
.muted { color: var(--muted); font-size: 0.875rem; }
.key { font-family: ui-monospace, monospace; font-size: 0.8125rem; overflow-wrap: anywhere; }
.amount { font-size: 1.75rem; font-weight: 700; }
.notice { padding: 0.5rem 0.75rem; border-radius: 0.375rem; border: 1px solid var(--accent); }
.notice.error { border-color: var(--bad); color: var(--bad); }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.875rem; }
th, td { text-align: left; padding: 0.375rem 0.625rem; border-bottom: 1px solid var(--line); vertical-align: top; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
.neg { color: var(--bad); }
form.inline { display: inline; }
form.row { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: end; margin: 0.75rem 0; }
label { display: grid; gap: 0.125rem; font-size: 0.875rem; }
input, select { font: inherit; padding: 0.375rem 0.5rem; border: 1px solid var(--line); border-radius: 0.375rem;
  background: transparent; color: inherit; }
button { font: inherit; padding: 0.4375rem 0.875rem; border-radius: 0.375rem; border: 1px solid var(--accent);
  background: var(--accent); color: #fff; cursor: pointer; }
button.secondary { background: transparent; color: inherit; border-color: var(--line); }
button.danger { background: transparent; color: var(--bad); border-color: var(--bad); }
`;
