// IllumiTrade® — on-site checkout (Vercel serverless function)
// ---------------------------------------------------------------------------
// GET  /api/checkout          → { ready: true|false }   (is checkout configured?)
// POST /api/checkout          → { clientSecret, publishableKey, mode }
//      body: { plan, email, username }
//
// Prices, trial length and promo-code setting are read LIVE from your existing
// Stripe Payment Links (below), so the site always follows what you set in Stripe.
// Nothing to edit here — you only add two Environment Variables in Vercel:
//   STRIPE_SECRET_KEY       sk_live_…   (secret, never put it in the code)
//   STRIPE_PUBLISHABLE_KEY  pk_live_…
// Optional override per plan, if ever needed:  PRICE_MONTHLY, PRICE_M3, PRICE_M6,
// PRICE_Y1, PRICE_LIFETIME  (= a price_… ID; trial for MONTHLY then = TRIAL_DAYS_MONTHLY or 7)
// ---------------------------------------------------------------------------

const STRIPE_VERSION = '2026-08-26.dahlia';

const PLANS = {
  monthly:  'https://buy.stripe.com/bJe7sK0Jnd4t4uEfxK0Ba0b',
  m3:       'https://buy.stripe.com/5kQdR8dw9e8x8KU2KY0Ba01',
  m6:       'https://buy.stripe.com/cNi28qeAd9She5e0CQ0Ba02',
  y1:       'https://buy.stripe.com/8x214m63H5C1e5egBO0Ba03',
  lifetime: 'https://buy.stripe.com/dRm4gyeAd7K95yIcly0Ba04',
};

// --- Black Friday 2026: the 1-year plan includes 3 extra months (15 for the price of 12) ---
// The server decides (never the browser): outside these dates the offer simply does not exist.
// Early access for past customers = same offer from `earlyFrom`, through the link  /lp?bf=early
const BF = {
  promo: 'bf2026',
  earlyFrom: Date.parse('2026-11-22T09:00:00+01:00'),
  from:      Date.parse('2026-11-24T00:00:00+01:00'),
  until:     Date.parse('2026-12-01T23:59:59+01:00'),
};
function bfOn(early, now) {
  now = now || Date.now();
  if (now > BF.until) return false;
  return now >= BF.from || (!!early && now >= BF.earlyFrom);
}

// Promo codes can be typed in the checkout or carried by /lp?promo=CODE. Only these plans accept one (the Stripe coupon is also limited to them).
const PROMO_PLANS = new Set(['m6']);
const PROMO_RE = /^[A-Za-z0-9-]{3,40}$/;
// Known promotion codes (id of the promotion code + its coupon), used if the live lookup is not allowed for this API key.
const PROMO_KNOWN = { DIAMOND20: { promotion_code: 'promo_1Ui7f0Bt72v6u5uxSBLnyEvk', coupon: 'diamond20-6m' } };

const ALLOWED_HOSTS = /(^|\.)illumitrade\.com$|\.vercel\.app$|^localhost(:\d+)?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_RE = /^[A-Za-z0-9_.\-]{2,40}$/;

// --- tiny Stripe REST client (no dependency needed) -------------------------
function formEncode(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(v)));
  }
  return out.join('&');
}

async function stripe(method, path, params) {
  const url = 'https://api.stripe.com/v1' + path +
    (method === 'GET' && params ? '?' + formEncode(params) : '');
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY,
      'Stripe-Version': STRIPE_VERSION,
      ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: method === 'POST' ? formEncode(params || {}) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (json.error && json.error.message) || ('Stripe HTTP ' + res.status);
    throw new Error(msg);
  }
  return json;
}

// --- resolve a plan from its Payment Link (cached per warm instance) ---------
let linkCache = null, linkCacheAt = 0;
const planCache = {};

async function allPaymentLinks() {
  if (linkCache && Date.now() - linkCacheAt < 10 * 60 * 1000) return linkCache;
  const links = [];
  let starting_after;
  for (let page = 0; page < 10; page++) {
    const r = await stripe('GET', '/payment_links', { limit: 100, starting_after });
    links.push(...r.data);
    if (!r.has_more || !r.data.length) break;
    starting_after = r.data[r.data.length - 1].id;
  }
  linkCache = links; linkCacheAt = Date.now();
  return links;
}

async function resolvePlan(plan) {
  if (planCache[plan] && Date.now() - planCache[plan].at < 10 * 60 * 1000) return planCache[plan];

  const override = process.env['PRICE_' + plan.toUpperCase()];
  let priceId, quantity = 1, trialDays = null, promo = false, recurring;

  if (override) {
    priceId = override;
    const price = await stripe('GET', '/prices/' + priceId);
    recurring = price.type === 'recurring';
    if (recurring && plan === 'monthly') trialDays = Number(process.env.TRIAL_DAYS_MONTHLY || 7);
  } else {
    const url = PLANS[plan];
    const link = (await allPaymentLinks()).find((l) => l.url === url);
    if (!link) throw new Error('Payment Link not found for plan ' + plan);
    const items = await stripe('GET', `/payment_links/${link.id}/line_items`, { limit: 10 });
    const item = items.data && items.data[0];
    if (!item || !item.price) throw new Error('No line item on Payment Link for plan ' + plan);
    priceId = item.price.id;
    quantity = item.quantity || 1;
    recurring = item.price.type === 'recurring';
    trialDays = (link.subscription_data && link.subscription_data.trial_period_days) || null;
    promo = !!link.allow_promotion_codes;
  }

  const resolved = { priceId, quantity, trialDays, promo, mode: recurring ? 'subscription' : 'payment', at: Date.now() };
  planCache[plan] = resolved;
  return resolved;
}

// --- where the customer came from (cookie written by /ilt-track.js) ----------
function attribution(req) {
  const out = {};
  const cookie = String(req.headers.cookie || '');
  try {
    const m = /(?:^|;\s*)ilt_src=([^;]+)/.exec(cookie);
    if (m) {
      const j = JSON.parse(decodeURIComponent(m[1]));
      const clean = (v) => String(v == null ? '' : v).replace(/[^\w .\-\/:]/g, '').slice(0, 60);
      const map = { s: 'utm_source', m: 'utm_medium', c: 'utm_campaign', n: 'utm_content', p: 'landing', f: 'first_source', d: 'first_visit' };
      for (const k of Object.keys(map)) { const v = clean(j[k]); if (v) out[map[k]] = v; }
    }
  } catch (e) {}
  // Google Analytics 4 visitor id (cookie written by /ilt-track.js once GA4 is on and consented):
  // lets the webhook report "paid after trial" / "cancelled" to the same visitor, hence the same source.
  try {
    const g = /(?:^|;\s*)ilt_ga=([^;]+)/.exec(cookie);
    if (g) {
      const [cid, sid] = decodeURIComponent(g[1]).split('~');
      if (/^[\w.\-]{3,60}$/.test(cid || '')) out.ga_cid = cid;
      if (/^\d{5,15}$/.test(sid || '')) out.ga_sid = sid;
    }
  } catch (e) {}
  // X Ads: click id (cookie written by /ilt-track.js from ?twclid=…, else the X pixel's own _twclid cookie),
  // plus IP and browser. The webhook sends them with the trial / sale to X (Conversion API) so X can match the ad click.
  try {
    const t = /(?:^|;\s*)ilt_tw=([^;]+)/.exec(cookie) || /(?:^|;\s*)_twclid=([^;]+)/.exec(cookie);
    if (t) {
      let v = decodeURIComponent(t[1]);
      try { const j = JSON.parse(v); if (j && j.twclid) v = String(j.twclid); } catch (e) {}
      if (/^[\w\-]{5,120}$/.test(v)) out.x_twclid = v;
    }
  } catch (e) {}
  const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '').split(',')[0].trim();
  if (/^[0-9a-fA-F:.]{3,45}$/.test(ip)) out.x_ip = ip;
  const ua = String(req.headers['user-agent'] || '').replace(/[\r\n]/g, ' ').slice(0, 400);
  if (ua) out.x_ua = ua;
  return out;
}

// --- handler ----------------------------------------------------------------
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const configured = !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PUBLISHABLE_KEY);

  if (req.method === 'GET') {
    let early = false;
    try { early = new URL(req.url, 'http://x').searchParams.get('early') === '1'; } catch (e) {}
    return res.status(200).json({ ready: configured, bf: bfOn(early) ? { on: true, until: new Date(BF.until).toISOString() } : { on: false } });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!configured) return res.status(503).json({ error: 'Checkout not configured', fallback: true });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const plan = String(body.plan || '');
  const email = String(body.email || '').trim().slice(0, 200);
  const username = String(body.username || '').trim().replace(/^@/, '').slice(0, 40);
  const earlyFlag = body.early === true || body.early === '1' || body.early === 1;
  const bf = plan === 'y1' && body.bf === true && bfOn(earlyFlag);
  const promoIn = String(body.promo || '').trim();
  const promoCode = PROMO_PLANS.has(plan) && PROMO_RE.test(promoIn) ? promoIn : '';

  if (!PLANS[plan]) return res.status(400).json({ error: 'Unknown plan' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email.', field: 'email' });
  // The TradingView username is optional: when it is empty, the welcome message asks the customer for it.
  if (username && !USERNAME_RE.test(username)) return res.status(400).json({ error: 'This TradingView username looks wrong (letters, numbers, _ . - only). You can also leave it empty.', field: 'username' });

  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  const origin = ALLOWED_HOSTS.test(host)
    ? (host.startsWith('localhost') ? 'http://' : 'https://') + host
    : 'https://www.illumitrade.com';

  try {
    const p = await resolvePlan(plan);
    const meta = { ...(username ? { tradingview_username: username } : {}), plan, source: 'site_checkout', ...attribution(req) };
    // Visitor's country (Vercel header): the abandoned-checkout reminder is never sent to the EU / UK / Switzerland (see the webhook).
    const country = String(req.headers['x-vercel-ip-country'] || '').toUpperCase();
    if (/^[A-Z]{2}$/.test(country)) meta.country = country;
    if (bf) { meta.promo = BF.promo; meta.bonus_months = '3'; }
    const label = 'TradingView: ' + (username || '(username not given yet)') + (bf ? ' · 15 months (Black Friday)' : '');

    const params = {
      ui_mode: 'elements',
      mode: p.mode,
      line_items: { 0: { price: p.priceId, quantity: p.quantity } },
      customer_email: email,
      return_url: origin + '/thankyou?session_id={CHECKOUT_SESSION_ID}',
      metadata: meta,
      allow_promotion_codes: p.promo ? 'true' : undefined,
      // The session closes after 1 hour: Stripe then sends checkout.session.expired, which triggers the single reminder e-mail.
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    };
    if (p.mode === 'subscription') {
      params.subscription_data = { metadata: meta, description: label };
      if (p.trialDays) params.subscription_data.trial_period_days = p.trialDays;
    } else {
      params.customer_creation = 'always';
      params.payment_intent_data = { metadata: meta, description: label };
    }

    // promo code from the link (/lp?promo=CODE): applied only if it exists and is active; otherwise ignored.
    // Order: (1) look the code up live, (2) known promotion-code id, (3) the coupon itself. Each step is tried if the previous one is refused
    // (e.g. a restricted Stripe key that cannot list promotion codes). Stripe enforces the expiry on the code and on the coupon.
    let appliedPromo = null;
    const promoDebug = [];
    let session;
    if (promoCode) {
      const candidates = [];
      try {
        const r = await stripe('GET', '/promotion_codes', { code: promoCode, active: 'true', limit: 1 });
        const pc = r.data && r.data[0];
        if (pc && pc.id) candidates.push({ key: 'promotion_code', val: pc.id, code: pc.code });
        else promoDebug.push('lookup: no active code');
      } catch (e) { console.error('[checkout] promo lookup', e.message); promoDebug.push('lookup: ' + e.message.slice(0, 160)); }
      const known = PROMO_KNOWN[promoCode.toUpperCase()];
      if (known && !candidates.some(c => c.val === known.promotion_code)) {
        candidates.push({ key: 'promotion_code', val: known.promotion_code, code: promoCode.toUpperCase() });
        candidates.push({ key: 'coupon', val: known.coupon, code: promoCode.toUpperCase() });
      }
      for (const c of candidates) {
        try {
          session = await stripe('POST', '/checkout/sessions', {
            ...params,
            allow_promotion_codes: undefined,            // Stripe refuses both at once
            discounts: { 0: { [c.key]: c.val } },
            metadata: { ...meta, promo_code: c.code },
          });
          appliedPromo = { id: c.val, code: c.code };
          break;
        } catch (e) { console.error('[checkout] promo session (' + c.key + ')', e.message); promoDebug.push(c.key + ': ' + e.message.slice(0, 160)); }
      }
    }
    if (!session) session = await stripe('POST', '/checkout/sessions', params);
    return res.status(200).json({
      clientSecret: session.client_secret,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
      mode: p.mode,
      trialDays: p.trialDays,
      bf,
      promo: appliedPromo ? appliedPromo.code : null,
      ...(promoCode && !appliedPromo ? { promo_debug: promoDebug } : {}),
    });
  } catch (err) {
    console.error('[checkout]', plan, err.message);
    return res.status(502).json({ error: 'Checkout temporarily unavailable', fallback: true });
  }
};
