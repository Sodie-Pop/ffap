import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';

export type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

export type Nav = 'none' | 'user' | 'admin';

/** Where the "FFAP Office" link in the header and footer goes. Set once at start-up. */
let officeUrl = 'https://maps.secondlife.com/secondlife/Fenfarg/146/27/64';

export function setOfficeUrl(url: string): void {
  officeUrl = url;
}

export function getOfficeUrl(): string {
  return officeUrl;
}

/**
 * Page shell shared by every page: the Office of Nutritional Equity letterhead, the
 * navigation, and the footer. Interpolated values are escaped by hono/html.
 */
export function page(title: string, body: Html, nav: Nav = 'none'): Html {
  const adminBar =
    nav === 'admin'
      ? html`<nav class="admin-nav" aria-label="Admin">
          <a href="/admin">Dashboard</a><a href="/admin/accounts">Accounts</a><a href="/admin/objects">Objects</a>
          <a href="/admin/merchants">Merchants</a><a href="/admin/hunt">Hunt cards</a><a href="/admin/packs">Token packs</a>
          <a href="/admin/parcels">Parcels</a><a href="/admin/audit">Audit</a>
        </nav>`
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
      <div class="header-inner">
        <a class="header-brand" href="/">
          <img src="/assets/img/logo.png" alt="" width="56" height="56" />
          <span class="header-titles">
            <span class="header-name">Fantastic Food Assistance Program</span>
            <span class="header-office">Office of Nutritional Equity — Fenfarg District</span>
          </span>
        </a>
        <nav class="site-nav" aria-label="Main">
          <a href="/directory">Parcel Directory</a>
          <a href="/owner">Owner Portal</a>
          <a href="/merchant">Vendor Portal</a>
          <a href="/me">Beneficiary Portal</a>
          <a href="${officeUrl}" class="nav-cta" rel="noopener">FFAP Office</a>
        </nav>
      </div>
      ${adminBar}
    </header>
    <main>${body}</main>
    <footer class="site-footer">
      <div class="footer-inner">
        <nav class="footer-nav" aria-label="Footer">
          <a href="/directory">Parcel Directory</a>
          <a href="/owner">Parcel Owner Portal</a>
          <a href="/merchant">Vendor Portal</a>
          <a href="/me">Beneficiary Portal</a>
          <a href="${officeUrl}" rel="noopener">FFAP Office</a>
        </nav>
        <p class="footer-boilerplate">An equal opportunity assistance program of the Fenfarg District.</p>
        <p class="footer-disclaimer">The Fantastic Food Assistance Program is a work of satirical fiction within the Second Life
          virtual environment. It is not affiliated with, endorsed by, or connected to any real-world government agency or food
          assistance program.</p>
      </div>
    </footer>
  </body>
</html>`;
}

/** A one-line notice shown after an action. `tone` picks the colour. */
export function notice(text: string, tone: 'ok' | 'error' = 'ok'): Html {
  return html`<p class="notice ${tone}" role="status">${text}</p>`;
}

/**
 * The site's stylesheet: navy letterhead, cream graph paper, red rule.
 * Fonts are named with system fallbacks and not loaded from a third party.
 */
export const siteCss = `
:root {
  --navy: #1c2d4a; --navy-deep: #111d33; --cream: #f4efe4; --cream-dark: #e8e0d0; --paper-line: #c9bfb0;
  --teal: #8ecbd6; --teal-deep: #3f7f8c; --red: #d63b3b; --fraud: #b91c1c; --ink: #2a2a2a; --ink-muted: #5c5c5c;
  --white: #ffffff; --shadow: rgba(28, 45, 74, 0.12); --success: #166534; --warn: #b45309;
  --font-display: 'Libre Baskerville', Georgia, 'Times New Roman', serif;
  --font-body: 'IBM Plex Sans', system-ui, -apple-system, 'Segoe UI', sans-serif;
  --font-cond: 'Barlow Condensed', 'Arial Narrow', 'Roboto Condensed', system-ui, sans-serif;
}
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; font-family: var(--font-body); font-size: 1rem; line-height: 1.6; color: var(--ink);
  background: var(--cream);
  background-image: linear-gradient(var(--paper-line) 1px, transparent 1px), linear-gradient(90deg, var(--paper-line) 1px, transparent 1px);
  background-size: 24px 24px; background-position: -1px -1px; }
a { color: var(--teal-deep); text-decoration: underline; text-underline-offset: 2px; }
a:hover { color: var(--navy); }
img { max-width: 100%; height: auto; }

.site-header { background: var(--navy); color: var(--white); border-bottom: 4px solid var(--red);
  position: sticky; top: 0; z-index: 10; box-shadow: 0 4px 20px var(--shadow); }
.header-inner { max-width: 1200px; margin: 0 auto; padding: 0.75rem 1.5rem; display: flex; align-items: center;
  gap: 1.25rem; flex-wrap: wrap; }
.header-brand { display: flex; align-items: center; gap: 1rem; flex: 1; min-width: 16rem; text-decoration: none; color: inherit; }
.header-brand:hover { color: inherit; }
.header-brand img { height: 56px; width: 56px; background: var(--cream); border-radius: 50%; }
.header-titles { display: grid; }
.header-name { font-family: var(--font-display); font-size: 1.05rem; font-weight: 700; letter-spacing: 0.02em; line-height: 1.3; }
.header-office { font-family: var(--font-cond); font-size: 0.72rem; font-weight: 500; letter-spacing: 0.06em;
  text-transform: uppercase; color: rgba(255,255,255,0.7); margin-top: 0.15rem; }
.site-nav, .admin-nav { display: flex; flex-wrap: wrap; gap: 0.35rem 0.5rem; align-items: center; }
.site-nav a, .admin-nav a { font-family: var(--font-cond); font-size: 0.82rem; font-weight: 600; letter-spacing: 0.08em;
  text-transform: uppercase; text-decoration: none; color: rgba(255,255,255,0.88); padding: 0.45rem 0.75rem;
  border: 1px solid rgba(255,255,255,0.2); }
.site-nav a:hover, .admin-nav a:hover { background: rgba(255,255,255,0.12); color: var(--white); border-color: rgba(255,255,255,0.4); }
.site-nav a.nav-cta { background: var(--red); border-color: var(--red); color: var(--white); }
.site-nav a.nav-cta:hover { background: #e84a4a; border-color: #e84a4a; }
.admin-nav { max-width: 1200px; margin: 0 auto; padding: 0 1.5rem 0.75rem; }
.admin-nav a { border-color: rgba(142,203,214,0.5); }

main { max-width: 1200px; margin: 0 auto; padding: 1.5rem 1.5rem 3rem; }
h1 { font-family: var(--font-display); font-size: 1.75rem; font-weight: 700; color: var(--navy); margin: 0 0 0.75rem;
  padding-bottom: 0.5rem; border-bottom: 2px solid var(--navy); }
h2 { font-family: var(--font-display); font-size: 1.25rem; font-weight: 700; color: var(--navy); margin: 2rem 0 1rem;
  padding-bottom: 0.35rem; border-bottom: 1px solid var(--paper-line); }
h3 { font-family: var(--font-display); font-size: 1.05rem; color: var(--navy); margin: 0 0 0.5rem; }
p { margin: 0 0 0.85rem; }
.section-label { font-family: var(--font-cond); font-size: 0.75rem; font-weight: 600; letter-spacing: 0.14em;
  text-transform: uppercase; color: var(--ink-muted); margin: 2rem 0 0.4rem; }
.section-label + h1, .section-label + h2 { margin-top: 0; }

.card { background: var(--white); border: 1px solid var(--paper-line); padding: 1.25rem 1.5rem; margin: 1rem 0;
  box-shadow: 2px 2px 0 var(--navy); }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: 1.25rem; margin: 1rem 0; }
.tiles .card { margin: 0; background: var(--cream); border-top: 4px solid var(--teal); box-shadow: none; }
.muted { color: var(--ink-muted); font-size: 0.9rem; }
.tiles .muted:first-child { font-family: var(--font-cond); font-size: 0.82rem; font-weight: 700; letter-spacing: 0.1em;
  text-transform: uppercase; color: var(--navy); }
.key { font-family: ui-monospace, 'Cascadia Mono', Consolas, monospace; font-size: 0.8125rem; overflow-wrap: anywhere; }
pre.key { background: var(--cream); border: 1px solid var(--paper-line); padding: 0.75rem; white-space: pre-wrap; }
.amount { font-family: var(--font-display); font-size: 1.75rem; font-weight: 700; color: var(--navy); }
.notice { padding: 0.6rem 0.9rem; background: #dcfce7; border: 1px solid #86efac; color: var(--success); font-weight: 500; }
.notice.error { background: #fee2e2; border-color: #fca5a5; color: var(--fraud); }
.notice ul { margin: 0.5rem 0 0; }

.table-wrap { background: var(--white); border: 1px solid var(--paper-line); overflow-x: auto; margin: 0 0 1.5rem; }
table { border-collapse: collapse; width: 100%; font-size: 0.92rem; }
th { font-family: var(--font-cond); font-size: 0.78rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase;
  text-align: left; padding: 0.7rem 1rem; background: var(--navy); color: var(--white); white-space: nowrap; }
td { padding: 0.6rem 1rem; border-bottom: 1px solid var(--cream-dark); vertical-align: top; }
tr:last-child td { border-bottom: none; }
tbody tr:hover td { background: var(--cream); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
.neg { color: var(--fraud); }
.frenzy-on { color: var(--success); font-weight: 600; }

form.inline { display: inline; }
form.row { display: flex; gap: 0.75rem; flex-wrap: wrap; align-items: end; margin: 0.75rem 0 1.25rem; }
label { display: grid; gap: 0.25rem; font-family: var(--font-cond); font-size: 0.82rem; font-weight: 600; letter-spacing: 0.06em;
  text-transform: uppercase; color: var(--navy); }
input, select { font-family: var(--font-body); font-size: 0.95rem; text-transform: none; letter-spacing: 0; padding: 0.5rem 0.7rem;
  color: var(--ink); background: var(--white); border: 1px solid var(--paper-line); border-radius: 0; }
input:focus, select:focus, button:focus-visible, a:focus-visible { outline: 2px solid var(--teal-deep); outline-offset: 2px; }
button, .btn { display: inline-block; font-family: var(--font-cond); font-size: 0.88rem; font-weight: 700; letter-spacing: 0.08em;
  text-transform: uppercase; text-decoration: none; padding: 0.55rem 1.1rem; cursor: pointer; background: var(--navy);
  color: var(--white); border: 2px solid var(--navy); border-radius: 0; box-shadow: 2px 2px 0 var(--red); }
button:hover, .btn:hover { color: var(--white); box-shadow: 3px 3px 0 var(--red); }
button.secondary, .btn.secondary { background: transparent; color: var(--navy); box-shadow: none; }
button.secondary:hover, .btn.secondary:hover { background: var(--cream-dark); color: var(--navy); box-shadow: none; }
button.danger { background: transparent; color: var(--fraud); border-color: var(--fraud); box-shadow: none; }

.hero { display: grid; grid-template-columns: 1.2fr 1fr; gap: 2rem; align-items: center; background: var(--white);
  border: 1px solid var(--paper-line); box-shadow: 4px 4px 0 var(--navy); padding: 2rem; margin-bottom: 1rem; }
.hero .section-label { margin-top: 0; }
.hero-tagline { font-size: 2.1rem; line-height: 1.2; border: none; padding: 0; margin: 0 0 1rem; }
.hero-actions { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 1.25rem; }
.hero-card { display: block; width: 100%; max-width: 340px; margin: 0 auto; border-radius: 14px;
  box-shadow: 0 14px 30px var(--shadow); transform: rotate(-3deg); }
.steps-grid, .approved-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: 1.25rem; }
.step-card, .approved-card { background: var(--white); border: 1px solid var(--paper-line); padding: 1.25rem; }
.step-num { display: inline-grid; place-items: center; width: 2.2rem; height: 2.2rem; margin-bottom: 0.75rem;
  background: var(--navy); color: var(--white); font-family: var(--font-display); font-weight: 700; }
.approved-card { border-top: 4px solid var(--teal); text-align: center; }
.approved-icon { font-size: 2rem; }
.fraud-section { margin-top: 2rem; background: var(--white); border: 2px solid var(--fraud); }
.fraud-banner { background: var(--fraud); color: var(--white); font-family: var(--font-cond); font-weight: 700;
  letter-spacing: 0.12em; text-transform: uppercase; padding: 0.5rem 1.25rem; }
.fraud-body { padding: 1.25rem 1.5rem; }
.fraud-body h2 { color: var(--fraud); border: none; margin: 0 0 0.5rem; padding: 0; }
.frenzy-section { margin-top: 2rem; background: var(--navy); color: rgba(255,255,255,0.9); border-bottom: 4px solid var(--red); }
.frenzy-section .inner { padding: 1.75rem 2rem; }
.frenzy-section h2, .frenzy-section h3 { color: var(--white); border: none; }
.frenzy-section h2 { font-size: 1.6rem; margin: 0 0 1rem; padding: 0; }
.frenzy-section .section-label { color: rgba(255,255,255,0.6); margin-top: 0; }
.frenzy-section a { color: var(--teal); }
.frenzy-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: 1.25rem; margin: 1.25rem 0; }
.frenzy-stat { border: 1px solid rgba(255,255,255,0.25); padding: 1rem 1.25rem; }

.site-footer { background: var(--navy-deep); color: rgba(255,255,255,0.75); margin-top: 2rem; padding: 2rem 1.5rem 1.5rem;
  border-top: 4px solid var(--red); }
.footer-inner { max-width: 1200px; margin: 0 auto; }
.footer-nav { display: flex; flex-wrap: wrap; gap: 0.5rem 1.25rem; margin-bottom: 1rem; }
.footer-nav a { font-family: var(--font-cond); font-size: 0.82rem; font-weight: 600; letter-spacing: 0.06em;
  text-transform: uppercase; color: rgba(255,255,255,0.75); text-decoration: none; }
.footer-nav a:hover { color: var(--white); }
.footer-boilerplate { font-family: var(--font-display); font-size: 0.85rem; font-style: italic; color: rgba(255,255,255,0.6); }
.footer-disclaimer { font-size: 0.78rem; color: rgba(255,255,255,0.5); max-width: 75ch; margin: 0; }

@media (max-width: 800px) {
  .hero { grid-template-columns: 1fr; padding: 1.25rem; }
  .hero-tagline { font-size: 1.6rem; }
  .header-inner { flex-direction: column; align-items: flex-start; }
  .site-nav a { flex: 1; text-align: center; min-width: calc(50% - 0.25rem); }
  h1 { font-size: 1.4rem; }
}
`;
