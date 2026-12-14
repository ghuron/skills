#!/usr/bin/env node
/**
 * Anthropic billing CLI — reads the billing of the Anthropic organizations a person belongs to:
 * Claude Console (API) organizations and claude.ai organizations (Team, Enterprise, personal plans).
 * Their invoices with number, type, status and amount, invoice PDFs, credit balances with
 * auto-reload, a subscription's next invoice, and a claude.ai organization's members with their
 * seat tiers. Reads the sessions from ANTHROPIC_BILLING_CONSOLE_SESSION and
 * ANTHROPIC_BILLING_CLAUDE_SESSION, set by `login`, which opens a browser window to log in.
 *
 * Usage: node scripts/anthropic-billing.mjs <command> [args]   (commands: see USAGE below)
 */

import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { delimiter, join, resolve } from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { parseArgs } from 'util';

// Credentials may also sit in a .env in the skill folder; variables already set win.
const ENV_FILE = new URL('../.env', import.meta.url);
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

// The browser profile and the running login's pid. Outside the skill folder, so updating the
// skill keeps them, and a login the profile still holds needs no new one.
const STATE = process.env.ANTHROPIC_BILLING_STATE || join(homedir(), '.anthropic-billing');
const PROFILE = join(STATE, 'chrome');
const PID_FILE = join(STATE, 'login.pid');
const LOGIN_TIMEOUT = 15 * 60_000;

// ---------------------------------------------------------------------------
// The two sites. Both serve the same API under /api, and either host answers for any
// organization, but a session only reaches the organizations of its own product: a Console
// session the API organizations, a claude.ai session the claude.ai ones (403 permission_error
// otherwise). So each site has its own session. A session is the `sessionKey` cookie
// (sk-ant-sid…); Anthropic set a Console one for 7 days and a claude.ai one for 28, and API calls
// don't extend it. An invalid or expired one gets 403 with error_code account_session_invalid.
// claude.ai is behind Cloudflare, which turns away requests without a browser User-Agent.
// ---------------------------------------------------------------------------

const SITES = {
  console: { name: 'Claude Console', host: 'platform.claude.com', login: 'https://platform.claude.com/login', cookie: '.platform.claude.com', env: 'ANTHROPIC_BILLING_CONSOLE_SESSION' },
  claude: { name: 'claude.ai', host: 'claude.ai', login: 'https://claude.ai/login', cookie: '.claude.ai', env: 'ANTHROPIC_BILLING_CLAUDE_SESSION' },
};
const loginHint = site => `run \`node scripts/anthropic-billing.mjs login${site ? ` ${site}` : ''}\` (opens a browser window to log in)`;

class SessionError extends Error {}

// ---------------------------------------------------------------------------
// Login: an ordinary browser window (own profile in ANTHROPIC_BILLING_STATE), not driven by this
// script, where the person logs in as on the website, with Google (2FA included) or an emailed
// code, and then closes it. Only then is the browser started over the DevTools pipe, on a blank
// page, to read the sessionKey cookies the profile now holds; those the API accepts are saved. A
// window the script drives while the person logs in got stuck: after a Google sign-in, claude.ai's
// Cloudflare check looped. A session the profile already holds and the API still accepts is taken
// without opening the login pages.
// ---------------------------------------------------------------------------

/** The browser to log in with: ANTHROPIC_BILLING_CHROME, a Chrome, Chromium or Edge on PATH or in its usual place, or Playwright's Chromium. */
export function findBrowser() {
  const wanted = process.env.ANTHROPIC_BILLING_CHROME;
  if (wanted) {
    if (!existsSync(wanted)) throw new Error(`ANTHROPIC_BILLING_CHROME is ${wanted}, which doesn't exist`);
    return wanted;
  }
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser'];
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    for (const n of names) if (dir && existsSync(join(dir, n))) return join(dir, n);
  }
  const { PROGRAMFILES: pf, 'PROGRAMFILES(X86)': pf86, LOCALAPPDATA: local } = process.env;
  const fixed = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ...[pf, pf86, local].filter(Boolean).flatMap(d => [
      join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ]),
  ];
  for (const p of fixed) if (existsSync(p)) return p;
  const playwright = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(playwright)) {
    const builds = readdirSync(playwright).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => b.split('-')[1] - a.split('-')[1]);
    for (const b of builds) {
      for (const sub of ['chrome-linux64', 'chrome-linux-arm64', 'chrome-linux']) {
        if (existsSync(join(playwright, b, sub, 'chrome'))) return join(playwright, b, sub, 'chrome');
      }
    }
  }
  throw new Error('No Chrome, Chromium or Edge found for the login: install one, or set ANTHROPIC_BILLING_CHROME to its executable.');
}

/** A browser started with --remote-debugging-pipe: Chrome DevTools Protocol messages, NUL-terminated, on fds 3 (in) and 4 (out). */
class Browser {
  constructor(executable, args) {
    this.proc = spawn(executable, [...args, '--remote-debugging-pipe'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
    let buf = Buffer.alloc(0);
    this.proc.stdio[4].on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      for (let i; (i = buf.indexOf(0)) >= 0; buf = buf.subarray(i + 1)) {
        const m = JSON.parse(buf.subarray(0, i).toString('utf8'));
        const p = m.id && this.pending.get(m.id);
        if (!p) continue;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`));
        else p.resolve(m.result);
      }
    });
    const gone = () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('The browser was closed'));
      this.pending.clear();
    };
    this.proc.on('exit', gone);
    this.proc.on('error', gone);
    this.proc.stdio[3].on('error', () => {});
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('The browser was closed'));
    const id = ++this.seq;
    this.proc.stdio[3].write(JSON.stringify({ id, method, params }) + '\0');
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }

  async close() {
    if (this.closed) return;
    const exited = new Promise(r => this.proc.once('exit', r));
    await this.send('Browser.close').catch(() => {});
    await Promise.race([exited, sleep(5000)]);
    if (!this.closed) this.proc.kill();
  }
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** The pid of a `login` that is waiting, or null. */
function runningLogin() {
  const pid = existsSync(PID_FILE) && Number(readFileSync(PID_FILE, 'utf8'));
  return pid && alive(pid) ? pid : null;
}

/** Does the site's API accept this session? */
async function accepted(site, session) {
  try {
    await api(site, session, '/api/account');
    return true;
  } catch (e) {
    if (e instanceof SessionError) return false;
    throw e;
  }
}

const day = seconds => (seconds > 0 ? new Date(seconds * 1000).toISOString().slice(0, 10) : null);

const BROWSER_ARGS = [`--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble', '--window-size=1200,900'];

/**
 * The sessionKey cookie each site has in the profile, or null: read over the DevTools pipe from a
 * blank window that closes again at once. Not headless, so the cookies are decrypted the same way
 * as in the window the person logged in with.
 */
async function profileSessions(executable) {
  const browser = new Browser(executable, [...BROWSER_ARGS, 'about:blank']);
  try {
    for (let i = 0; i < 50; i++) { // until the browser has its first page
      await sleep(200);
      if ((await browser.send('Target.getTargets')).targetInfos.some(t => t.type === 'page')) break;
    }
    const { cookies } = await browser.send('Storage.getCookies');
    return Object.fromEntries(Object.entries(SITES).map(([site, d]) => [site, cookies.find(c => c.name === 'sessionKey' && c.domain === d.cookie) ?? null]));
  } finally {
    await browser.close();
  }
}

/** Opens the URLs in an ordinary window of the profile; `done` settles once the browser has exited (or `timeout` ends it). */
function ordinaryWindow(executable, urls, timeout) {
  const proc = spawn(executable, [...BROWSER_ARGS, ...urls], { stdio: 'ignore' });
  const done = new Promise((resolve, reject) => {
    // SIGTERM lets Chromium shut down cleanly, so the cookies it holds are written to the profile.
    const timer = setTimeout(() => proc.kill('SIGTERM'), timeout);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
    proc.once('error', e => { clearTimeout(timer); reject(e); });
  });
  return { proc, done };
}

/**
 * Opens the sites' login pages in an ordinary browser window and waits until the person has
 * closed it (or `timeout` has passed), then takes the sessions the profile holds. `say` gets
 * progress for the person. Returns {site: {session, expires}} for the sites logged in to.
 */
export async function login({ sites = Object.keys(SITES), say = () => {}, timeout = LOGIN_TIMEOUT } = {}) {
  for (const s of sites) if (!SITES[s]) throw new Error(`login takes console or claude, not ${s}`);
  const other = runningLogin();
  if (other) throw new Error(`A login is already running (pid ${other}); finish it in its browser window or stop it first.`);
  const executable = findBrowser();
  mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
  writeFileSync(PID_FILE, String(process.pid), { mode: 0o600 });

  let window = null;
  const stop = () => { window?.proc.kill(); rmSync(PID_FILE, { force: true }); process.exit(130); };
  process.once('SIGINT', stop).once('SIGTERM', stop);
  const found = {};
  // A session the profile holds counts; one Anthropic no longer accepts doesn't.
  const take = async (held, wanted, message) => {
    for (const site of wanted) {
      const c = held[site];
      if (c && await accepted(site, c.value)) {
        found[site] = { session: c.value, expires: day(c.expires) };
        say(message(SITES[site].name));
      }
    }
  };
  try {
    await take(await profileSessions(executable), sites, name => `Still logged in to ${name}: no login needed there.`);
    const todo = sites.filter(s => !found[s]);
    if (!todo.length) return found;
    // On macOS the browser keeps running when its last window closes.
    const close = process.platform === 'darwin' ? 'quit the browser (Cmd+Q)' : 'close the window';
    window = ordinaryWindow(executable, todo.map(s => SITES[s].login), timeout);
    const opened = Date.now();
    say(`Opened ${todo.map(s => SITES[s].name).join(' and ')} in a browser window (${executable}). `
      + `Log in there${todo.length > 1 ? ' to each, in its own tab' : ''}, as on the website, then ${close}. Waiting up to ${Math.ceil(timeout / 60_000)} minutes.`);
    await window.done;
    window = null;
    if (Date.now() - opened < 5000) say(`The browser closed at once: is another browser running with the profile ${PROFILE}?`);
    await take(await profileSessions(executable), todo, name => `Logged in to ${name}.`);
  } finally {
    process.off('SIGINT', stop).off('SIGTERM', stop);
    rmSync(PID_FILE, { force: true });
  }
  if (!Object.keys(found).length) throw new Error(`Not logged in to ${sites.map(s => SITES[s].name).join(' or ')}; run \`login\` again.`);
  return found;
}

/** Writes the sessions into the skill folder's .env, keeping its other lines. */
function saveSessions(found) {
  const file = fileURLToPath(ENV_FILE);
  const names = Object.keys(found).map(s => SITES[s].env);
  const lines = (existsSync(file) ? readFileSync(file, 'utf8') : '').split('\n')
    .filter(l => !names.some(n => l.startsWith(`${n}=`)));
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  for (const [site, f] of Object.entries(found)) lines.push(`${SITES[site].env}=${f.session}`);
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  return file;
}

// ---------------------------------------------------------------------------
// API: GET https://<host>/api/..., JSON, with the sessionKey cookie.
//
//   /api/account                                  the person and their memberships: organization
//                                                 (uuid, name, capabilities: "api" for a Console
//                                                 organization, "chat" for a claude.ai one) and role
//   /api/organizations/<org>/invoices             Console: invoices, newest first, limit at most 99,
//                                                 {invoices, has_more, next_page}; next page: page=<next_page>
//   /api/stripe/<org>/invoices?limit=&page=       claude.ai: the same shape; without page= it answers
//                                                 a bare array with no paging
//   /api/organizations/<org>/prepaid/credits      credit balance (minor units) and auto-reload, both kinds
//   /api/organizations/<org>/subscription_details claude.ai: subscription status, interval, next charge, seats
//   /api/stripe/<org>/upcoming_invoice            claude.ai: the next invoice with its lines
//
// Console invoice types: usage_invoice ("Monthly invoice" on the page; an auto-reload purchase on a
// prepaid organization), prepaid_credits ("Credit grant": bought credits, with their expiry) and
// free_credits (promotional, no invoice). Amounts are in cents. The PDF and hosted-invoice links
// are Stripe's and open the invoice for anyone who has them, so they aren't printed: `pdf` saves one.
// ---------------------------------------------------------------------------

/** fetch, retrying network-level failures ("fetch failed": resets, DNS hiccups) a couple of times. */
async function http(url, init) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      if (!(e instanceof TypeError) || attempt === 3) throw e;
      await sleep(1000 * attempt);
    }
  }
}

async function api(site, session, path) {
  const r = await http(`https://${SITES[site].host}${path}`, {
    headers: { Cookie: `sessionKey=${session}`, 'User-Agent': UA, Accept: 'application/json' },
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if ((r.status === 401 || r.status === 403) && (!session || /account_session_invalid/.test(text))) {
    throw new SessionError(`The ${SITES[site].name} session has expired: ${loginHint(site)}.`);
  }
  if (!r.ok) {
    const reason = `HTTP ${r.status}${json?.error?.message ? `: ${json.error.message}` : ''}`;
    throw Object.assign(new Error(`${path.split('?')[0]} -> ${reason}`), { status: r.status, reason });
  }
  if (json === null) throw new Error(`${path.split('?')[0]} -> not JSON (${(r.headers.get('content-type') || '?').split(';')[0]})`);
  return json;
}

/** The sessions there are, by site; throws when there is none. */
export function sessions(env = process.env) {
  const s = Object.fromEntries(Object.entries(SITES).map(([site, d]) => [site, env[d.env] || null]).filter(([, v]) => v));
  if (!Object.keys(s).length) throw new Error(`No session: ${loginHint()}.`);
  return s;
}

const KIND = caps => (caps?.includes('api') ? 'console' : caps?.includes('chat') ? 'claude' : null);
const money = minor => (minor == null ? null : Math.round(minor) / 100);

/** The organizations of every session's account, each once: {id, name, kind, role}. */
async function memberships(s) {
  const out = new Map();
  const accounts = await Promise.all(Object.entries(s).map(([site, session]) => api(site, session, '/api/account')));
  for (const account of accounts) {
    for (const m of account.memberships ?? []) {
      const o = m.organization ?? {};
      if (!out.has(o.uuid)) out.set(o.uuid, { id: o.uuid, name: o.name ?? null, kind: KIND(o.capabilities), role: m.role ?? null });
    }
  }
  return [...out.values()];
}

/** Why a role without billing access was refused a read; rethrows any other error. */
function refusal(e) {
  if (e.status !== 403 && e.status !== 404) throw e;
  return e.reason;
}

/** A read that a role without billing access may be refused: null then, and the reason in `notes`. */
async function maybe(read, notes, what) {
  try {
    return await read();
  } catch (e) {
    notes.push(`${what}: ${refusal(e)}`);
    return null;
  }
}

const credits = c => c && {
  balance: money(c.amount),
  currency: c.currency ?? null,
  autoReload: c.auto_reload_settings
    ? { enabled: !!c.auto_reload_settings.enabled, below: money(c.auto_reload_settings.threshold_in_minor_units), topUpTo: money(c.auto_reload_settings.reload_to_in_minor_units) }
    : null,
};

/** The organizations, with their credit balance, and for a claude.ai one its subscription and next invoice. */
export async function orgs(s) {
  const list = await Promise.all((await memberships(s)).map(async o => {
    const session = s[o.kind];
    const row = { ...o, readable: !!session };
    if (!session) {
      row.note = o.kind ? `log in to ${SITES[o.kind].name} to read it: ${loginHint(o.kind)}` : 'neither a Console nor a claude.ai organization';
      return row;
    }
    const notes = [];
    row.credits = credits(await maybe(() => api(o.kind, session, `/api/organizations/${o.id}/prepaid/credits`), notes, 'credits'));
    if (o.kind === 'claude') {
      const sub = await maybe(() => api('claude', session, `/api/organizations/${o.id}/subscription_details`), notes, 'subscription');
      row.subscription = sub && {
        status: sub.status ?? null, interval: sub.billing_interval ?? null, nextCharge: sub.next_charge_date ?? null,
        seats: sub.seat_tier_quantities ?? null, currency: sub.currency?.toUpperCase() ?? null,
      };
      const up = await maybe(() => api('claude', session, `/api/stripe/${o.id}/upcoming_invoice`), notes, 'next invoice');
      const inv = up?.invoice;
      row.nextInvoice = inv ? {
        date: day(inv.next_payment_attempt_ts ?? inv.created_ts), amount: money(inv.total), currency: inv.currency?.toUpperCase() ?? null,
        seats: inv.num_seats ?? null,
        lines: (inv.lines ?? []).map(l => ({ description: l.description ?? null, amount: money(l.total), proration: !!l.proration })),
      } : null;
    }
    if (notes.length) row.notes = notes;
    return row;
  }));
  return { orgs: list };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function checkDate(s) {
  const d = new Date(`${s}T00:00:00Z`);
  if (!DATE.test(s ?? '') || isNaN(d) || d.toISOString().slice(0, 10) !== s) throw new Error(`Dates are YYYY-MM-DD, not ${s}`);
  return s;
}

/** Checks the window: both dates optional, both included. */
export function dateWindow(from, to) {
  if (from) checkDate(from);
  if (to) checkDate(to);
  if (from && to && from > to) throw new Error(`The window is empty: ${from} is after ${to}`);
  return { from: from ?? null, to: to ?? null };
}

/** An invoice row; its Stripe PDF link rides along unprinted. */
function row(o, fields, pdf) {
  const r = { org: o.name, orgId: o.id, ...fields };
  Object.defineProperty(r, 'pdfUrl', { value: pdf ?? null, enumerable: false });
  return r;
}

const consoleRow = (o, i) => row(o, {
  date: i.effective_at?.slice(0, 10) ?? null,
  number: i.invoice_number ?? null,
  type: i.type ?? null,
  status: i.invoice_status ?? null,
  amount: money(i.amount),
  currency: 'USD',
  ...(i.expires_at && { creditsExpire: i.expires_at.slice(0, 10) }),
  ...(i.replaced_by_invoice_number && { replacedBy: i.replaced_by_invoice_number }),
}, i.download_url);

const claudeRow = (o, i) => row(o, {
  date: day(i.created_ts),
  number: i.invoice_number ?? null,
  type: i.subscription_id ? 'subscription' : 'other',
  status: i.status ?? null,
  amount: money(i.total),
  currency: i.currency?.toUpperCase() ?? null,
  seats: i.num_seats ?? null,
  ...(i.replaced_by_invoice_number && { replacedBy: i.replaced_by_invoice_number }),
}, i.invoice_pdf_url);

/** Every invoice of one organization from `from` on (all when null), newest first. */
async function orgInvoices(o, session, from) {
  const rows = [];
  for (let page = '', guard = 0; guard < 100; guard++) {
    const r = o.kind === 'console'
      ? await api('console', session, `/api/organizations/${o.id}/invoices?limit=99${page ? `&page=${encodeURIComponent(page)}` : ''}`)
      : await api('claude', session, `/api/stripe/${o.id}/invoices?limit=100&page=${encodeURIComponent(page)}`);
    const batch = (r.invoices ?? []).map(i => (o.kind === 'console' ? consoleRow : claudeRow)(o, i));
    rows.push(...batch);
    const oldest = batch.map(b => b.date).filter(Boolean).sort()[0];
    if (!r.has_more || !r.next_page || (from && oldest && oldest < from)) break;
    page = r.next_page;
  }
  return rows;
}

/** Does an organization match --org (part of its name, or its id)? */
const orgFilter = wanted => (!wanted ? () => true : o => o.id === wanted || (o.name ?? '').toLowerCase().includes(wanted.toLowerCase()));

/**
 * Invoices of every organization whose billing the sessions can read, newest first, dated in
 * [from, to] (both optional, both included). `org` keeps the organizations whose name contains it
 * (or whose id it is). Organizations whose billing a role can't read are listed in `skipped`.
 */
export async function invoices(s, { from, to, org } = {}) {
  dateWindow(from, to);
  const keep = orgFilter(org);
  const all = (await memberships(s)).filter(keep);
  if (org && !all.length) throw new Error(`No organization matches ${org}`);
  const results = await Promise.all(all.map(async o => {
    const skip = reason => ({ skipped: { org: o.name, orgId: o.id, reason } });
    const session = s[o.kind];
    if (!session) return skip(o.kind ? `no ${SITES[o.kind].name} session: ${loginHint(o.kind)}` : 'neither a Console nor a claude.ai organization');
    try {
      return { rows: await orgInvoices(o, session, from) };
    } catch (e) {
      return skip(`${refusal(e)} (role: ${o.role})`);
    }
  }));
  const rows = results.flatMap(r => r.rows ?? []), skipped = results.flatMap(r => r.skipped ?? []);
  const list = rows.filter(r => (!from || (r.date && r.date >= from)) && (!to || (r.date && r.date <= to)))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  // Per currency: what was paid. Free credits and unpaid invoices aren't in it.
  const totals = {};
  for (const r of list) {
    if (r.status !== 'paid' || r.amount == null) continue;
    totals[r.currency] = Math.round(((totals[r.currency] ?? 0) + r.amount) * 100) / 100;
  }
  return { from: from ?? null, to: to ?? null, count: list.length, paid: totals, invoices: list, ...(skipped.length && { skipped }) };
}

/** Saves the PDF of the invoice with this number to `file` (default <number>.pdf in the working folder). */
export async function pdf(s, number, file) {
  if (!number) throw new Error('pdf needs an invoice number, as `invoices` lists it');
  const { invoices: list } = await invoices(s);
  const inv = list.find(i => i.number === number);
  if (!inv) throw new Error(`No invoice ${number} in the organizations these sessions can read`);
  if (!inv.pdfUrl) throw new Error(`Invoice ${number} has no PDF`);
  const r = await http(inv.pdfUrl, { headers: { 'User-Agent': UA } });
  const data = Buffer.from(await r.arrayBuffer());
  if (!r.ok || data.subarray(0, 5).toString() !== '%PDF-') throw new Error(`The PDF of ${number} didn't download (HTTP ${r.status})`);
  const path = resolve(file || `${number.replace(/[^\w.-]/g, '_')}.pdf`);
  writeFileSync(path, data);
  const { pdfUrl, ...shown } = inv;
  return { ...shown, savedTo: path, bytes: data.length };
}

/**
 * The members of every claude.ai organization whose member list the claude.ai session can read
 * (an owner's or an admin's role can, also without billing access), each with their seat tier and
 * when they joined, oldest first. A Team plan bills a seat bought mid-period at once, prorated to
 * the renewal, so a "seat changes" invoice can be matched to the member who joined or changed seat
 * then. `org` keeps the organizations whose name contains it (or whose id it is).
 */
export async function members(s, { org } = {}) {
  if (!s.claude) throw new Error(`No claude.ai session: ${loginHint('claude')}.`);
  const keep = orgFilter(org);
  const all = (await memberships(s)).filter(o => o.kind === 'claude' && keep(o));
  if (org && !all.length) throw new Error(`No claude.ai organization matches ${org}`);
  const results = await Promise.all(all.map(async o => {
    try {
      const list = await api('claude', s.claude, `/api/organizations/${o.id}/members`);
      // The paged list's total: a check that the unpaged one above is complete.
      const total = (await api('claude', s.claude, `/api/organizations/${o.id}/members_v2?limit=1`).catch(() => null))?.pagination?.total;
      const invites = await api('claude', s.claude, `/api/organizations/${o.id}/invites`).catch(() => null);
      const rows = list.map(m => ({
        id: m.account?.uuid ?? null, name: m.account?.full_name ?? null, email: m.account?.email_address ?? null,
        role: m.role ?? null, seat: m.seat_tier ?? null, joined: m.created_at ?? null, updated: m.updated_at ?? null,
      })).sort((a, b) => (a.joined ?? '').localeCompare(b.joined ?? ''));
      const seats = {};
      for (const m of rows) seats[m.seat] = (seats[m.seat] ?? 0) + 1;
      return {
        org: {
          org: o.name, orgId: o.id, role: o.role, count: rows.length,
          ...(total != null && total !== rows.length && { total }),
          seats, pendingInvites: Array.isArray(invites) ? invites.length : null, members: rows,
        },
      };
    } catch (e) {
      return { skipped: { org: o.name, orgId: o.id, reason: `${refusal(e)} (role: ${o.role})` } };
    }
  }));
  const skipped = results.flatMap(r => r.skipped ?? []);
  return { orgs: results.flatMap(r => r.org ?? []), ...(skipped.length && { skipped }) };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/anthropic-billing.mjs <command> [args]
  login [console|claude]     log in in a browser window (default both sites); saves the session(s)
  orgs                       your organizations: kind, role, plan, credit balance and auto-reload,
                             and for a claude.ai one its subscription and next invoice
  invoices [from [to]] [--org <name|id>]
                             invoices of every organization whose billing you can read, newest first;
                             dates YYYY-MM-DD, both included (default: all)
  pdf <invoice number> [file]
                             saves an invoice's PDF (default <number>.pdf)
  members [--org <name|id>]  members of every claude.ai organization whose members you can read,
                             with their seat tier and when they joined`;

async function main(argv) {
  const usage = () => { console.error(USAGE); process.exit(1); };
  let org, args;
  try {
    ({ values: { org }, positionals: args } = parseArgs({ args: argv, allowPositionals: true, options: { org: { type: 'string' } } }));
  } catch { usage(); }
  const [cmd, ...rest] = args;
  const print = o => console.log(JSON.stringify(o, null, 2));
  if (org && cmd !== 'invoices' && cmd !== 'members') usage();

  if (cmd === 'login' && rest.length <= 1) {
    if (rest[0] && !SITES[rest[0]]) usage();
    const found = await login({ sites: rest.length ? rest : undefined, say: m => console.error(m) });
    const file = saveSessions(found);
    return print({ ok: true, savedTo: file, sessions: Object.fromEntries(Object.entries(found).map(([s, f]) => [s, { expires: f.expires }])) });
  }
  if (cmd === 'orgs' && !rest.length) return print(await orgs(sessions()));
  if (cmd === 'invoices' && rest.length <= 2) {
    dateWindow(rest[0], rest[1]); // check the dates before calling the API
    return print(await invoices(sessions(), { from: rest[0], to: rest[1], org }));
  }
  if (cmd === 'pdf' && rest.length >= 1 && rest.length <= 2) return print(await pdf(sessions(), rest[0], rest[1]));
  if (cmd === 'members' && !rest.length) return print(await members(sessions(), { org }));
  usage();
}

// Through a symlink (a linked skill folder), argv[1] is the link and import.meta.url the file it points to.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}
