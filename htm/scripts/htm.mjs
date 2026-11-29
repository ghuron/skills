#!/usr/bin/env node
/**
 * HTM (Den Haag public transport, "Mijn HTM") CLI wrapper — reads credentials
 * from environment variables: HTM_LOGIN, HTM_PASSWORD, and optionally
 * HTM_BIRTHDATE_<tokenId> (YYYY-MM-DD) for age-based products on that pass
 *
 * Usage: node scripts/htm.mjs <command> [args]   (commands: see USAGE below)
 */

import { fileURLToPath } from 'url';
import { existsSync, readFileSync, realpathSync } from 'fs';

// Credentials may also sit in a .env in the skill folder; variables already set win.
const ENV_FILE = new URL('../.env', import.meta.url);
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const LOGIN = process.env.HTM_LOGIN;
const PASSWORD = process.env.HTM_PASSWORD;

const TENANT = 'htmnlb2c.onmicrosoft.com';
const POLICY = 'B2C_1_ABT-SFA-SignUpSignIn-001';
const UA = 'Mozilla/5.0';

// ---------------------------------------------------------------------------
// Login (Azure AD B2C custom policy, self-asserted sign-in)
//
// www.htm.nl delegates auth to Azure AD B2C (htmnlb2c.b2clogin.com). The flow
// is OIDC authorization code + PKCE with response_mode=form_post, but the B2C
// sign-in page itself is a plain HTML form (no JS execution needed):
//   1. GET  www.htm.nl/Account/Login            -> 302 to B2C authorize URL
//   2. GET  <authorize URL>                     -> HTML with csrf + transId
//   3. POST <tenant>/<policy>/SelfAsserted       -> {"status":"200"} on success
//   4. GET  <tenant>/<policy>/.../confirmed      -> HTML auto-post form
//      (state, client_info, code) targeting www.htm.nl/signin-oidc
//   5. POST www.htm.nl/signin-oidc with that form -> 302 to /mijn-htm/,
//      sets the .AspNetCore.Cookies session cookie used by every API below.
//
// HTM's policy names the credential field `email`, where every public B2C
// example uses `signInName`. Posting `signInName`, or leaving out
// X-Requested-With, gets a generic "AADB2C90278 Unable to validate the
// information provided" that looks like a CSRF or credentials problem. A wrong
// password gives a different, clearer message.
// ---------------------------------------------------------------------------

function extract(html, re, what, flow = 'Login') {
  const m = html.match(re);
  if (!m) throw new Error(`${flow} flow changed: could not find ${what}`);
  return m[1];
}

/** `name=value` pairs from a response's Set-Cookie headers. */
const setCookiePairs = r => r.headers.getSetCookie().map(sc => sc.split(';', 1)[0]);

export async function login(user = LOGIN, password = PASSWORD) {
  const jar = new Map();
  const saveCookies = r => {
    for (const kv of setCookiePairs(r)) {
      const eq = kv.indexOf('=');
      jar.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
    }
  };
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const request = async (url, init = {}) => {
    const r = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: { 'User-Agent': UA, ...init.headers, Cookie: cookieHeader() },
    });
    saveCookies(r);
    return r;
  };

  // Step 1+2: kick off the OIDC redirect and load the B2C sign-in page.
  let r = await request('https://www.htm.nl/Account/Login?ReturnUrl=%2Fmijn-htm%2F');
  const authorizeUrl = r.headers.get('location');
  if (!authorizeUrl) throw new Error('Login flow changed: expected redirect to B2C authorize endpoint');
  const signinPage = await (await request(authorizeUrl)).text();

  const transId = extract(signinPage, /"transId":"([^"]+)"/, 'transId');
  const csrf = extract(signinPage, /"csrf":"([^"]+)"/, 'csrf token');

  // Step 3: submit credentials to the self-asserted endpoint.
  const selfAssertedUrl = `https://htmnlb2c.b2clogin.com/${TENANT}/${POLICY}/SelfAsserted` +
    `?tx=${encodeURIComponent(transId)}&p=${POLICY}`;
  const body = new URLSearchParams({ request_type: 'RESPONSE', email: user, password });
  const selfAsserted = await (await request(selfAssertedUrl, {
    method: 'POST',
    headers: {
      'x-csrf-token': csrf,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
    body: body.toString(),
  })).json();
  if (selfAsserted.status !== '200') {
    throw new Error(`Login failed: ${selfAsserted.message || JSON.stringify(selfAsserted)}`);
  }

  // Step 4: confirm the sign-in to get the auto-post form with the auth code.
  const confirmedUrl = `https://htmnlb2c.b2clogin.com/${TENANT}/${POLICY}/api/CombinedSigninAndSignup/confirmed` +
    `?csrf_token=${encodeURIComponent(csrf)}&tx=${encodeURIComponent(transId)}&p=${POLICY}`;
  const confirmedHtml = await (await request(confirmedUrl)).text();

  const state = extract(confirmedHtml, /name='state' id='state' value='([^']*)'/, 'OIDC state');
  const clientInfo = extract(confirmedHtml, /name='client_info' id='client_info' value='([^']*)'/, 'client_info');
  const code = extract(confirmedHtml, /name='code' id='code' value='([^']*)'/, 'auth code');

  // Step 5: complete the OIDC flow on www.htm.nl to obtain the session cookie.
  const finish = await request('https://www.htm.nl/signin-oidc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ state, client_info: clientInfo, code }).toString(),
  });
  if (finish.status !== 302 || !cookieHeader().includes('.AspNetCore.Cookies')) {
    throw new Error('Login flow changed: signin-oidc did not establish a session cookie');
  }

  return cookieHeader();
}

// ---------------------------------------------------------------------------
// Authenticated GET against www.htm.nl's own API (same-origin, cookie auth)
//
// www.htm.nl is its own backend-for-frontend: the frontend's Swagger client
// (PortalCustomer) calls relative paths like /v1/PortalCustomer/Trips. The
// HATEOAS `links` in responses point at services.api.htm.nl instead, which
// doesn't accept the session cookie and which the frontend never calls; ignore them.
// ---------------------------------------------------------------------------

export function apiGet(session, path, query = {}) {
  const qs = new URLSearchParams(query).toString();
  return orderApiCall(session, 'GET', qs ? `${path}?${qs}` : path);
}

// ---------------------------------------------------------------------------
// Order/cart API (www.htm.nl/v3/order/*, /v3/pad/*)
//
// Same session cookie as above, but mutating calls are also protected by
// ASP.NET Core antiforgery: a cookie + RequestVerificationToken header pair
// scraped from a server-rendered page, fetched lazily once per session.
// Without it they answer a bare 400 (since ~Sep 2026). The cookie comes from
// Set-Cookie, the token from `window.__PERPLEX_DATA__.umbCtx={…,antiForgeryToken:'…'}`
// (a JS object literal, not JSON). The frontend also sends X-UMB-KEY/X-UMB-CULTURE
// from that object; the API doesn't check them.
//
// The JS bundles hardcode X-API-Key values (TEMP_EXPOSED_API_PORTAL_CUSTOMER_KEY,
// TEMP_EXPOSED_API_ORDER_V3_KEY). Until ~Sep 2026 /v3/order/* required the
// latter; no endpoint used here needs either key any more.
// ---------------------------------------------------------------------------

const CART_URL = 'https://www.htm.nl/winkelwagen/';

async function fetchAntiforgery(session) {
  const r = await fetch(CART_URL, { headers: { Cookie: session, 'User-Agent': UA } });
  const cookies = setCookiePairs(r).filter(kv => kv.startsWith('.AspNetCore.Antiforgery.'));
  if (cookies.length === 0) throw new Error(`Order flow changed: no antiforgery cookie from ${CART_URL}`);
  const token = extract(await r.text(), /antiForgeryToken\s*:\s*'([^']+)'/, 'antiforgery token', 'Order');
  return { cookie: [session, ...cookies].join('; '), token };
}

const antiforgeryBySession = new Map();

function antiforgery(session) {
  if (!antiforgeryBySession.has(session)) antiforgeryBySession.set(session, fetchAntiforgery(session));
  return antiforgeryBySession.get(session);
}

export async function orderApiCall(session, method, path, body) {
  const headers = { Cookie: session, 'User-Agent': UA, Accept: 'application/json', 'Content-Type': 'application/json' };
  if (method !== 'GET') {
    const af = await antiforgery(session);
    headers.Cookie = af.cookie;
    headers.RequestVerificationToken = af.token;
  }
  const r = await fetch(`https://www.htm.nl${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    // Errors are problem+json; `detail` names the cause, e.g. "Product niet gevonden".
    const detail = (await r.json().catch(() => null))?.detail;
    throw new Error(`HTTP ${r.status} for ${method} ${path}${detail ? `: ${detail}` : ''}`);
  }
  return r.json();
}

// ---------------------------------------------------------------------------
// passes / products / reizen
// ---------------------------------------------------------------------------

export async function passes(session) {
  const tokens = await apiGet(session, '/v1/PortalCustomer/OvPayToken');
  return tokens.map(t => ({
    id: t.ovPayTokenId,
    type: t.tokenType?.name ?? null,
    alias: t.alias ?? null,
    lastDigits: t.lastDigits ?? null,
    ovPasNumber: t.ovPasNumber ?? null,
    statusId: t.tokenStatusId,
    expirationDate: t.expirationDate,
    balance: t.amount,
  }));
}

export async function products(session, tokenId) {
  const [active, inactive] = await Promise.all([
    apiGet(session, '/v1/PortalCustomer/ActiveProductsForToken', { tokenId }),
    apiGet(session, '/v1/PortalCustomer/InactiveProductsForToken', { tokenId }),
  ]);
  const map = (instances, isActive) => (instances ?? []).map(p => ({
    id: p.productId,
    name: p.name,
    category: p.productCategory?.name ?? null,
    status: p.displayStatus ?? p.status,
    active: isActive,
    from: p.fromInclusive,
    until: p.untilInclusive,
  }));
  return [...map(active.productInstances, true), ...map(inactive.productInstances, false)];
}

const stopName = loc => loc?.stopName?.items?.find(i => i.key === 'nl-NL')?.value ?? null;
const AMSTERDAM_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' });
const amsterdamDate = iso => AMSTERDAM_DATE.format(new Date(iso));

/** Raw trips (untransformed API shape) for a pass, filtered to local calendar dates. */
async function fetchTrips(session, tokenId, from, to) {
  // The API filters by UTC instant, but `from`/`to` are local (Europe/Amsterdam)
  // calendar dates. Request a one-day-padded window, then filter precisely on
  // the trip's local checkin date so we never miss trips near midnight.
  const start = new Date(`${from}T00:00:00.000Z`);
  start.setUTCDate(start.getUTCDate() - 1);
  const end = new Date(`${to}T23:59:59.999Z`);
  end.setUTCDate(end.getUTCDate() + 1);

  const page = pageNumber => apiGet(session, '/v1/PortalCustomer/Trips', {
    ovPayTokenId: tokenId,
    start: start.toISOString(),
    end: end.toISOString(),
    pageSize: 100,
    pageNumber,
  });
  // The first page says how many there are; the rest (at most 50 in all) are independent.
  const first = await page(0);
  const rest = await Promise.all(Array.from({ length: Math.min(first.totalPages, 50) - 1 }, (_, i) => page(i + 1)));
  const trips = [first, ...rest].flatMap(data => data.pages);

  return trips.filter(t => {
    const d = amsterdamDate(t.checkinTransactionTimestamp);
    return d >= from && d <= to;
  });
}

export async function reizen(session, tokenId, from, to) {
  const trips = await fetchTrips(session, tokenId, from, to);
  return trips.map(t => ({
    id: t.tripId,
    status: t.tripStatus,
    transport: t.transportType,
    line: t.lineId,
    fare: t.fare / 100, // eurocents, checked against a bank statement
    currency: t.currency,
    checkin: t.checkinTransactionTimestamp,
    checkout: t.checkoutTransactionTimestamp,
    from: stopName(t.checkinLocation),
    to: stopName(t.checkoutLocation),
  }));
}

// A missed checkout (status CKO_MISSING/CKO_EXPECTED) can't be fixed from here.
// HTM links such a trip to zelfregelen.ovpay.nl/reisoverzicht, which wants the
// bank statement's NLOV… payment reference, so it only works for bank cards.
// That site's bundle has an OV-pas path (getPaymentsByOvPas,
// putTripCorrectionOvPas), but it sits behind a feature flag that's off
// (featureFlagOVPasSearchEnabled), its PUT needs an `xbot` id that HTM's
// TripDetails returns as null, and both paths are reCAPTCHA-gated. For an
// OV-pas only HTM/OVpay customer service can correct it.

// ---------------------------------------------------------------------------
// regioAdvies — is a "Regio Vrij" (Den Haag/Delft/Zoetermeer area flat-rate)
// subscription worth it for one or more passes, based on actual trip history?
//
// Prices and region/stop membership are read from the bundled assets/regio-catalog.json
// rather than fetched live, since the source data — /v1/wipkip/getdata (the
// data behind the webshop's "Reisgebied bepalen" map tool: region polygons
// plus ~1250 stops' coordinates, keyed by the same stopId trips carry in
// checkinLocation/checkoutLocation) and /v3/order/product/regions/<Regio Vrij
// productId> — only changes on HTM's pricing/network revisions. Bundling means
// evaluating several family members' passes costs one trip-history fetch per
// pass and no catalog fetch at all. htm.test.mjs re-fetches live and fails
// loudly if the bundle has drifted; run `node .ci/htm/refresh.mjs` to update it. Only the Den Haag/Delft/Zoetermeer
// areas (DH7x/HL6x), about half of the priced ones, have a polygon in
// wipKipGeoData. The Rotterdam/Voorne-Putten ones (R1x/VP8x/ZH9x/M99)
// presumably live in RET's/EBS's copy of the tool, so the catalog leaves them out.
//
// All that coverage computation ever needs is "is this stopId inside this
// region", so the catalog stores precomputed stop *membership* rather than
// coordinates or polygons (see buildRegioCatalog for its shape). A trip is
// "covered" by a region only if both its checkin and checkout stop are
// members — matching how the area pass actually works (unlimited travel
// *within* the area, not to/from it).
// ---------------------------------------------------------------------------

// HTM renumbered every product in autumn 2026 (Regio Vrij was 6). The current id is the
// productId in the data of www.htm.nl/webshop/regio-vrij/.
export const REGIO_VRIJ_PRODUCT_ID = 133;

const CATALOG_PATH = new URL('../assets/regio-catalog.json', import.meta.url);
const regioCatalog = () => JSON.parse(readFileSync(CATALOG_PATH, 'utf8'));

/** Ray-casting point-in-polygon test. point/ring are [lng, lat] pairs. */
function pointInPolygon([lng, lat], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Builds the regio-catalog.json shape from live wipkip + region-prices
 * responses: resolves each region's stop membership by point-in-polygon,
 * then factors out any region that's a strict subset of another into
 * `includes` so combined regions don't repeat near-identical stop lists.
 * Several of HTM's named regions are combinations of smaller ones (e.g.
 * "DH75 | Den Haag Centrum / Leidschendam / Voorburg / Leidschenveen /
 * Zoetermeer" contains "DH70 | Den Haag Centrum" and "HL60 | Zoetermeer",
 * and "HL64"/"HL65" each contain nearly all the others); listing every
 * region's full membership would be ~3x larger. Each region is stored as the
 * regions it fully contains (`includes`) plus only the stops not already
 * covered by one of those (`extraStopIds`).
 * Since `includes` is computed against *every* other region (not just
 * direct/minimal ones), it's already the full transitive closure — so a
 * region's effective membership is just its own extraStopIds plus the
 * extraStopIds of everything in `includes`, with no recursion needed.
 */
export function buildRegioCatalog(wipkip, regionPrices) {
  const pricesById = new Map(regionPrices.map(r => [r.productId, r.prices]));
  const stops = wipkip.stopsData.map(s => ({
    stopId: String(s.stopId),
    coordinates: [s.coordinates.longitude, s.coordinates.latitude],
  }));

  const bases = wipkip.wipKipGeoData
    .map(r => {
      const polygon = r.coordinates.map(c => [c.longitude, c.latitude]);
      return {
        id: r.productExternalId,
        name: r.productName,
        prices: pricesById.get(r.productExternalId) ?? null,
        stopIds: new Set(stops.filter(s => pointInPolygon(s.coordinates, polygon)).map(s => s.stopId)),
      };
    })
    .filter(r => r.prices != null);
  if (bases.length === 0) {
    throw new Error(`No priced Regio Vrij region: has product ${REGIO_VRIJ_PRODUCT_ID} been renumbered? `
      + 'See REGIO_VRIJ_PRODUCT_ID.');
  }

  return {
    regions: bases.map(b => {
      const included = bases
        .filter(a => a.id !== b.id && a.stopIds.size < b.stopIds.size && [...a.stopIds].every(s => b.stopIds.has(s)));
      const covered = new Set(included.flatMap(a => [...a.stopIds]));
      const extraStopIds = [...b.stopIds].filter(s => !covered.has(s)).sort();
      return { id: b.id, name: b.name, prices: b.prices, includes: included.map(a => a.id), extraStopIds };
    }),
  };
}

/** The number of month steps from `from` that stay within `to`, `from` included. */
function monthsBetween(from, to) {
  let n = 0;
  const end = new Date(`${to}T00:00:00`);
  for (const d = new Date(`${from}T00:00:00`); d <= end; d.setMonth(d.getMonth() + 1)) n++;
  return n;
}

const round2 = n => Math.round(n * 100) / 100;

/** Pure: how well each catalog region's price would have been justified by these raw trips. */
export function coverageForTrips(trips, catalog, ageProfile, months) {
  const byId = new Map(catalog.regions.map(r => [r.id, r]));
  const regions = catalog.regions
    .map(r => {
      const stopIds = new Set(r.extraStopIds);
      for (const includedId of r.includes) for (const s of byId.get(includedId).extraStopIds) stopIds.add(s);
      const tier = r.prices.find(p => p.ageProfiles.includes(ageProfile));
      return { id: r.id, name: r.name, stopIds, price: tier?.price ?? null, productId: tier?.productId ?? null };
    })
    .filter(r => r.price != null);

  const totals = new Map(regions.map(r => [r.id, 0]));
  let totalFare = 0;
  let uncoveredTrips = 0;

  for (const t of trips) {
    const fare = t.fare / 100;
    totalFare += fare;
    const inId = String(t.checkinLocation?.stopId);
    const outId = String(t.checkoutLocation?.stopId);
    const coveringRegions = regions.filter(r => r.stopIds.has(inId) && r.stopIds.has(outId));
    if (coveringRegions.length === 0) uncoveredTrips++;
    for (const r of coveringRegions) totals.set(r.id, totals.get(r.id) + fare);
  }

  const results = regions
    .map(r => {
      const coveredFare = totals.get(r.id);
      const avgMonthlyCoveredFare = coveredFare / months;
      return {
        id: r.id,
        name: r.name,
        productId: r.productId,
        price: r.price,
        coveredFare: round2(coveredFare),
        avgMonthlyCoveredFare: round2(avgMonthlyCoveredFare),
        monthlyMargin: round2(avgMonthlyCoveredFare - r.price),
        worthIt: avgMonthlyCoveredFare > r.price,
      };
    })
    .sort((a, b) => b.monthlyMargin - a.monthlyMargin);

  return { totalTrips: trips.length, totalFare: round2(totalFare), uncoveredTrips, regions: results };
}

export async function regioAdvies(session, tokenIds, from, to, ageProfile = 'Adult') {
  const catalog = regioCatalog();
  const months = monthsBetween(from, to);
  const ids = Array.isArray(tokenIds) ? tokenIds : [tokenIds];

  return Promise.all(ids.map(async tokenId => {
    const trips = await fetchTrips(session, tokenId, from, to);
    return {
      tokenId: Number(tokenId),
      ageProfile,
      periodMonths: months,
      ...coverageForTrips(trips, catalog, ageProfile, months),
    };
  }));
}

// ---------------------------------------------------------------------------
// reorder — configure a product and add it to the cart for a pass. Stops
// short of payment: HTM's checkout hands off to Buckaroo (iDEAL/etc.), which
// requires interactive bank authorization no script can do. Returns a
// checkoutUrl to open in a browser and pay manually. The cart page itself only
// renders its contents through this same API in client-side JS, so a plain GET
// of it shows an empty cart even when the order is there.
//
// HTM caps how far in advance you can set a custom start date: a validFrom
// more than 30 days out gets a validation remark ("The start date is too far
// in the future..."), which surfaces as-is. The PATCH itself succeeds, so only
// checking validationErrors would let it through. validUntil follows
// automatically, one product period later. There is no renew endpoint:
// prolonging is ordering a new instance that starts when the current one ends,
// within that 30-day window.
// ---------------------------------------------------------------------------

export async function reorder(session, tokenId, productId, validFrom, birthdate) {
  tokenId = Number(tokenId);
  productId = Number(productId);
  const isThisPass = t => t.ovPayTokenId === tokenId;

  const tokens = await apiGet(session, '/v1/PortalCustomer/OvPayToken');
  const token = tokens.find(isThisPass);
  if (!token) throw new Error(`No pass found with id ${tokenId}`);
  const tokenTypeId = token.tokenType?.tokenTypeId;

  // Reuse any existing line for this product+pass (or for this product with no
  // pass attached yet) rather than adding a new one each call, so re-running
  // reorder() (e.g. to change the date) is idempotent and never piles up
  // duplicate billable lines on the same draft order. Lines for the same
  // product on another pass (e.g. a sibling's) are left alone.
  const matchLine = order => order.orderLines.find(l =>
    l.productId === productId && (l.customerTokens ?? []).every(isThisPass));

  // A customer has one persistent draft ("concept") order: initialize returns it
  // if it exists and ignores the orderLines passed, so the line is added explicitly.
  let order = await orderApiCall(session, 'POST', '/v3/order/initialize', { orderLines: [{ productId }] });
  let line = matchLine(order);
  if (!line) {
    order = await orderApiCall(session, 'POST', `/v3/order/${order.orderId}/orderline`, { productId });
    line = matchLine(order) ?? order.orderLines.at(-1);
  }

  // Re-attaching a token that's already on the line doesn't replace it — it adds
  // a second, duplicate customerTokens entry, which then makes the next PATCH
  // (date change) fail with an opaque 500 UpdateOrderLineOnOrder. Only attach if
  // it isn't there yet.
  const alreadyAttached = line.customerTokens?.some(isThisPass);
  if (!alreadyAttached) {
    order = await orderApiCall(session, 'POST', `/v3/order/orderline/${line.orderLineId}/token`, {
      tokenTypeId,
      ovPayTokenId: tokenId,
    });
  }

  if (validFrom) {
    order = await orderApiCall(session, 'PATCH', `/v3/order/orderline/${line.orderLineId}`, { validFrom });
  }

  // Age-based products (e.g. Regio Vrij "Reductie", padBirthDate in
  // mandatoryCustomerDataItems) need the pass owner's birthdate on every order.
  // It is registered on the card, but encrypted: HTM can only read it back via an
  // emailed OTP (/v3/pad/generate-otp, then /v3/pad/{xtat}?otp=), so each order
  // asks again and matches the answer against the card.
  const lineIn = o => o.orderLines.find(l => l.orderLineId === line.orderLineId);
  const needsBirthdate = lineIn(order).validations?.some(v => v.code === 'OVPAY_TOKEN_PAD_BIRTHDATE_REQUIRED');
  if (needsBirthdate && birthdate) {
    const customerToken = lineIn(order).customerTokens.find(isThisPass);
    const padId = customerToken.personalAccountData?.personalAccountDataId;
    const [method, id] = padId ? ['PATCH', padId] : ['POST', customerToken.customerTokenId];
    order = await orderApiCall(session, method, `/v3/pad/customertokens/${id}/personalaccountdata`, { birthdate });
  }

  // Some products want the buyer's details on the order: Regio Vrij an email address, the
  // recurring (Doorlopend) ones, paid by direct debit after the first month, also their name, date
  // of birth and a billing address. These are the account holder's, not the pass owner's: the
  // webshop fills them in from the logged-in account, and so does this.
  const missing = new Set((lineIn(order).validations ?? []).map(v => v.code));
  const CUSTOMER_FIELDS = {
    BIRTHNAME_REQUIRED: 'birthname',
    SURNAME_REQUIRED: 'surname',
    DATE_OF_BIRTH_REQUIRED: 'dateOfBirth',
    EMAIL_ADDRESS_REQUIRED: 'emailAddress',
  };
  const ADDRESS_TYPES = { SHIPPING_ADDRESS_REQUIRED: 1, BILLING_ADDRESS_REQUIRED: 2 };
  const fields = Object.entries(CUSTOMER_FIELDS).filter(([code]) => missing.has(code)).map(([, field]) => field);
  const addressTypeIds = Object.entries(ADDRESS_TYPES).filter(([code]) => missing.has(code)).map(([, id]) => id);
  if (fields.length > 0 || addressTypeIds.length > 0) {
    const { person } = await apiGet(session, '/v1/PortalCustomer/GetCustomer');
    if (fields.length > 0) {
      // The surname's prefix (tussenvoegsel) goes along with the surname, as in the webshop.
      if (fields.includes('surname') && person.prefix) fields.push('prefix');
      const customer = Object.fromEntries(fields.map(field => [field, person[field]]));
      order = await orderApiCall(session, 'PATCH', `/v3/order/${order.orderId}/customer`, customer);
    }
    if (addressTypeIds.length > 0) {
      // Like the webshop: the account's address of that type, else its preferred one, else its first.
      const addresses = person.addresses ?? [];
      const pick = typeId => addresses.find(a => a.addressType?.addressTypeId === typeId)
        ?? addresses.find(a => a.isPreferred) ?? addresses[0];
      const body = addressTypeIds.map(addressTypeId => {
        const a = pick(addressTypeId);
        if (!a) throw new Error('The order needs an address, and the HTM account has none: add one in Mijn HTM');
        const { street, houseNumber, houseNumberSuffix, postalCode, city, country } = a;
        return Object.fromEntries(Object.entries({ addressTypeId, street, houseNumber, houseNumberSuffix, postalCode,
          city, country: country ?? 'NL' }).filter(([, v]) => v != null));
      });
      order = await orderApiCall(session, 'PUT', `/v3/order/customer/${order.orderCustomer.orderCustomerId}/addresses`, body);
    }
  }

  // Only this line's own validation matters — the draft order may carry other,
  // unrelated lines (e.g. an abandoned earlier attempt) that shouldn't block us.
  // `validations` (type "Remark") block checkout just like `validationErrors`.
  const finalLine = lineIn(order);
  const errors = [...(finalLine?.validationErrors ?? []), ...(finalLine?.validations ?? [])];
  if (errors.length > 0) {
    const hint = needsBirthdate && !birthdate ? ` (set HTM_BIRTHDATE_${tokenId}=YYYY-MM-DD)` : '';
    throw new Error(errors.map(e => e.detail).join('; ') + hint);
  }

  return {
    orderId: order.orderId,
    orderNumber: order.orderNumber,
    orderLineId: finalLine.orderLineId,
    product: finalLine.productName,
    validFrom: finalLine.validFrom,
    validUntil: finalLine.validUntil,
    totalAmount: order.totalAmount / 100,
    currency: 'EUR',
    checkoutUrl: CART_URL,
  };
}

/** Removes an orderline added by reorder() — used to abandon a draft without paying. */
export async function cancelOrderline(session, orderLineId) {
  return orderApiCall(session, 'DELETE', `/v3/order/orderline/${orderLineId}`);
}

// ---------------------------------------------------------------------------
// CLI (only when run directly)
// ---------------------------------------------------------------------------

const USAGE = 'Commands: passes | products <tokenId> | reizen <tokenId> <from> <to> | ' +
  'regio-advies <tokenId>[,<tokenId>...] <from> <to> [ageProfile] | reorder <tokenId> <productId> [validFrom]';

const commands = {
  passes: s => passes(s),
  products: (s, tokenId) => products(s, tokenId),
  reizen: (s, tokenId, from, to) => reizen(s, tokenId, from, to),
  'regio-advies': (s, tokenIds, from, to, ageProfile) => regioAdvies(s, tokenIds.split(','), from, to, ageProfile),
  reorder: (s, tokenId, productId, validFrom) =>
    reorder(s, tokenId, productId, validFrom, process.env[`HTM_BIRTHDATE_${tokenId}`]),
};

// Through a symlink (a linked skill folder), argv[1] is the link and import.meta.url the file it points to.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const fail = msg => { console.error(msg); process.exit(1); };
  if (!LOGIN || !PASSWORD) fail('Set HTM_LOGIN, HTM_PASSWORD before running.');
  if (!Object.hasOwn(commands, cmd)) fail(USAGE);
  login().then(session => commands[cmd](session, ...rest))
    .then(out => console.log(JSON.stringify(out)), e => fail(e.message));
}
