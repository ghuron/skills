#!/usr/bin/env node
/**
 * Anthropic billing CLI — reads the billing of the Anthropic organizations a person belongs to:
 * Claude Console (API) organizations and claude.ai organizations (Team, Enterprise, personal plans).
 * Their invoices with number, type, status and amount, invoice PDFs, credit balances with
 * auto-reload, and a subscription's next invoice. Reads the sessions from
 * ANTHROPIC_BILLING_CONSOLE_SESSION and ANTHROPIC_BILLING_CLAUDE_SESSION, set by `login`, which
 * opens a browser window to log in.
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
// Login: a real browser window (own profile in ANTHROPIC_BILLING_STATE) where the person logs in
// as on the website, with Google or an emailed code. `login` waits until the site has set a new
// sessionKey cookie that the API accepts, then saves it. A session the profile already holds and
// the API still accepts is taken without asking.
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
      for (const sub of ['chrome-linux64', 'chrome-linux']) {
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

/**
 * Opens the sites' login pages in a browser window and waits until the person has logged in to
 * each (or closed the window). `say` gets progress for the person. Returns {site: {session,
 * expires}} for the sites logged in to.
 */
export async function login({ sites = Object.keys(SITES), say = () => {}, timeout = LOGIN_TIMEOUT } = {}) {
  for (const s of sites) if (!SITES[s]) throw new Error(`login takes console or claude, not ${s}`);
  const other = runningLogin();
  if (other) throw new Error(`A login is already running (pid ${other}); finish it in its browser window or stop it first.`);
  const executable = findBrowser();
  mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
  writeFileSync(PID_FILE, String(process.pid), { mode: 0o600 });

  const browser = new Browser(executable, [
    `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
    '--window-size=1200,900', 'about:blank',
  ]);
  const stop = () => { browser.proc.kill(); rmSync(PID_FILE, { force: true }); process.exit(130); };
  process.once('SIGINT', stop).once('SIGTERM', stop);
  const found = {};
  try {
    const sessionCookie = async site => {
      const { cookies } = await browser.send('Storage.getCookies');
      return cookies.find(c => c.name === 'sessionKey' && c.domain === SITES[site].cookie) ?? null;
    };
    const pages = async () => (await browser.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
    let blank = [];
    for (let i = 0; i < 50 && !blank.length; i++) {
      await sleep(200);
      blank = await pages();
    }

    // A session the profile still holds counts; one Anthropic no longer accepts doesn't.
    const stale = {};
    for (const site of sites) {
      const c = await sessionCookie(site);
      if (c && await accepted(site, c.value)) {
        found[site] = { session: c.value, expires: day(c.expires) };
        say(`Still logged in to ${SITES[site].name}: no login needed there.`);
      } else stale[site] = c?.value ?? null;
    }
    const todo = sites.filter(s => !found[s]);
    if (!todo.length) return found;
    for (const site of todo) await browser.send('Target.createTarget', { url: SITES[site].login });
    for (const b of blank) await browser.send('Target.closeTarget', { targetId: b.targetId }).catch(() => {});
    say(`Opened ${todo.map(s => SITES[s].name).join(' and ')} in a browser window (${executable}). `
      + `Log in there${todo.length > 1 ? ' to each, in its own tab' : ''}, as on the website. Waiting up to ${timeout / 60_000} minutes.`);

    for (const end = Date.now() + timeout; todo.some(s => !found[s]);) {
      if (Date.now() > end) break;
      await sleep(1000);
      if (browser.closed) break;
      for (const site of todo.filter(s => !found[s])) {
        const c = await sessionCookie(site).catch(() => null);
        if (!c || c.value === stale[site]) continue;
        if (await accepted(site, c.value)) {
          found[site] = { session: c.value, expires: day(c.expires) };
          say(`Logged in to ${SITES[site].name}.`);
        } else stale[site] = c.value;
      }
    }
  } finally {
    await browser.close();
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
                             saves an invoice's PDF (default <number>.pdf)`;

async function main(argv) {
  const usage = () => { console.error(USAGE); process.exit(1); };
  let org, args;
  try {
    ({ values: { org }, positionals: args } = parseArgs({ args: argv, allowPositionals: true, options: { org: { type: 'string' } } }));
  } catch { usage(); }
  const [cmd, ...rest] = args;
  const print = o => console.log(JSON.stringify(o, null, 2));
  if (org && cmd !== 'invoices') usage();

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
  usage();
}

// Through a symlink (a linked skill folder), argv[1] is the link and import.meta.url the file it points to.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}
