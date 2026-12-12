import { html } from 'hono/html';
import { FRENZY, GAME } from '../game/rules.ts';
import { getOfficeUrl, page, type Html } from './layout.ts';

/**
 * The public homepage, in the voice of the Office of Nutritional Equity.
 * `directoryPreview` is the short live list of parcels.
 */
export function homePage(directoryPreview: Html): Html {
  const office = getOfficeUrl();
  return page(
    'Official Program Portal',
    html`<section class="hero" aria-labelledby="hero-heading">
        <div>
          <p class="section-label">Official Program Portal</p>
          <h1 class="hero-tagline" id="hero-heading">Your Benefits. Your Responsibility.</h1>
          <p>The Fantastic Food Assistance Program provides eligible Second Life residents with <strong>F$</strong>
            (Food Bucks) through government-issued EBT cards distributed across participating parcels throughout
            Second Life. Apply today and take charge of your nutritional future.</p>
          <div class="hero-actions">
            <a href="${office}" class="btn" rel="noopener">Visit the Fenfarg FFAP Office</a>
            <a href="/directory" class="btn secondary">View Parcel Directory</a>
          </div>
        </div>
        <img src="/assets/img/card-front.png" alt="An FFAP EBT card" class="hero-card" width="340" height="215" />
      </section>

      <section aria-labelledby="dir-heading">
        <p class="section-label">Live Data Feed — Parcel Status</p>
        <h2 id="dir-heading">Participating Parcels — Live Status</h2>
        ${directoryPreview}
        <p class="muted">All times SLT (Pacific). <a href="/directory">View Full Directory →</a></p>
      </section>

      <section class="fraud-section" aria-labelledby="fraud-heading">
        <div class="fraud-banner">⚠ Benefit Fraud Enforcement Notice</div>
        <div class="fraud-body">
          <h2 id="fraud-heading">WARNING: Benefit Fraud Is a Crime</h2>
          <p>Do <strong>NOT</strong> use your FFAP benefits at <strong>Roy's Food Mart</strong> for any
            <strong>unapproved items</strong>. Presenting your EBT card or F$ balance for unauthorized merchandise
            constitutes <strong>FRAUD</strong> under Fenfarg District Code § 14.7 and may result in immediate benefit
            termination, permanent program disqualification, and prosecution to the fullest extent of district law.</p>
        </div>
      </section>

      <section aria-labelledby="how-heading">
        <p class="section-label">Program Bulletin No. 2026-01</p>
        <h2 id="how-heading">How the Program Works</h2>
        <div class="steps-grid">
          <div class="step-card"><span class="step-num">1</span>
            <h3>Apply at an FFAP Terminal</h3>
            <p>Present yourself at any FFAP terminal and touch it to apply. You receive your official beneficiary
              status at once, together with a welcome balance of ${GAME.startingBalance} F$.</p></div>
          <div class="step-card"><span class="step-num">2</span>
            <h3>Receive Your Weekly Allotment</h3>
            <p>Your government-provided ${GAME.weeklyAllotment} F$ is released every <strong>Monday</strong>. Touch a
              terminal and choose Benefits to claim it. Do not miss your distribution window.</p></div>
          <div class="step-card"><span class="step-num">3</span>
            <h3>Locate EBT Cards</h3>
            <p>EBT cards are distributed across participating parcels throughout the world. Walk into a card to add its
              value to your balance. Some parcels also keep permanent cards on their grounds — each beneficiary may
              collect these <strong>once</strong>.</p></div>
          <div class="step-card"><span class="step-num">4</span>
            <h3>Spend at Approved Vendors</h3>
            <p>Use your accumulated F$ balance exclusively at authorized vendors for approved purchases. Your statement
              is available in the <a href="/me">Beneficiary Portal</a>.</p></div>
        </div>
      </section>

      <section aria-labelledby="approved-heading">
        <p class="section-label">Authorized Purchases — Form FFAP-7B</p>
        <h2 id="approved-heading">Approved Expenditures</h2>
        <div class="approved-grid">
          <div class="approved-card"><div class="approved-icon" aria-hidden="true">🍞</div>
            <h3>Approved Food</h3>
            <p>Nutritionally designated food items from authorized merchants using your F$ balance.</p></div>
          <div class="approved-card"><div class="approved-icon" aria-hidden="true">🍺</div>
            <h3>Approved Beer</h3>
            <p>Government-sanctioned fermented beverages available through the approved vendor network.</p></div>
          <div class="approved-card"><div class="approved-icon" aria-hidden="true">🚬</div>
            <h3>Approved Cigarettes</h3>
            <p>Tobacco products cleared for purchase under the FFAP supplemental benefits schedule.</p></div>
        </div>
        <p class="muted">Your F$ balance is the sole authorized currency for FFAP purchases. Merchants enrolled in the
          program accept benefits through approved point-of-sale terminals. For vendor enrollment, request a Vendor Code
          at any FFAP terminal, then see the <a href="/merchant">Vendor Portal</a>.</p>
      </section>

      <section class="frenzy-section" aria-labelledby="frenzy-heading">
        <div class="inner">
          <p class="section-label">Supplemental Distribution Event</p>
          <h2 id="frenzy-heading">Foodstamp Frenzy™</h2>
          <p>From time to time, participating parcels enter a designated <strong>Foodstamp Frenzy</strong> — an
            officially sanctioned period during which EBT card distribution is temporarily <strong>amplified</strong>
            beyond standard baseline levels. Consult the <a href="/directory">parcel directory</a> for active and
            upcoming Frenzy windows in your area.</p>
          <div class="frenzy-stats">
            <div class="frenzy-stat"><h3>Increased Abundance</h3>
              <p>More EBT cards are placed across the parcel simultaneously. The multiplier shown in the directory
                indicates how far above baseline capacity the event operates.</p></div>
            <div class="frenzy-stat"><h3>Accelerated Placement</h3>
              <p>Cards refresh on a compressed schedule during a Frenzy. Beneficiaries who arrive at the right time may
                collect repeatedly as new placements cycle in faster than normal operations allow.</p></div>
            <div class="frenzy-stat"><h3>Elevated Denominations</h3>
              <p>Frenzy events may authorize higher-value card tiers — from standard distributions through enhanced and
                maximum denomination schedules. The directory lists the value tier of each window.</p></div>
          </div>
          <h3>Community Philanthropy &amp; Parcel Sponsorship</h3>
          <p>Foodstamp Frenzy events are made possible when <strong>local philanthropists</strong>, civic-minded
            residents, and participating parcel owners contribute <strong>Frenzy Tokens</strong> to the district's
            supplemental distribution fund. These voluntary contributions — whether tendered at L$${FRENZY.lindenPerToken}
            a token or converted from personal F$ reserves — are routed through official channels and applied to a
            specific parcel's distribution schedule.</p>
          <p>The Office of Nutritional Equity does not question the motives of generous donors. We merely document the
            influx, schedule the window, and encourage beneficiaries to <em>act promptly</em>. What philanthropists do
            with their money is their business. What you do with your benefits is ours.</p>
          <p>Parcel owners may schedule Frenzy windows through the <a href="/owner">Parcel Owner Portal</a>.</p>
        </div>
      </section>`,
  );
}
