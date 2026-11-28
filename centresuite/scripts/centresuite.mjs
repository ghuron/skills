#!/usr/bin/env node
/**
 * CentreSuite CLI — reads the commercial card accounts a CentreSuite user can see on
 * centresuite.com (the card portal PNC uses for its corporate cards): the accounts with balance,
 * limit and last statement, and every account's transactions, merged, by statement cycle or date
 * window. Logs in over HTTPS with CENTRESUITE_USERNAME and CENTRESUITE_PASSWORD; CentreSuite then
 * emails a one-time passcode, which `code` hands over. The session (CENTRESUITE_SESSION) ends 15
 * minutes after its last use.
 *
 * Usage: node scripts/centresuite.mjs <command> [args]   (commands: see USAGE below)
 */

import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { setTimeout as sleep } from 'timers/promises';

// Credentials may also sit in a .env in the skill folder; variables already set win.
const ENV_FILE = new URL('../.env', import.meta.url);
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const BASE = 'https://www.centresuite.com';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

// The device id the login sends and a login waiting for its passcode. Outside the skill folder, so
// updating the skill keeps them.
const STATE = process.env.CENTRESUITE_STATE || join(homedir(), '.centresuite');
const DEVICE_FILE = join(STATE, 'device.json');
const PENDING_FILE = join(STATE, 'login.json');
const CODE_MINUTES = 15;
const LOGIN_HINT = 'run `node scripts/centresuite.mjs login`';

class SessionError extends Error {}

// ---------------------------------------------------------------------------
// HTTP. CentreSuite is an ASP.NET MVC site: a session is a set of cookies, and every POST also needs
// the anti-forgery token from a page's frmPageBase form, sent as the __RequestVerificationToken
// header. An AJAX call that fails still answers 200, with a TSYS_ERROR header and a JSON body
// {message, value: {result, message}}. A request outside a live session is redirected to the
// logon pages.
// ---------------------------------------------------------------------------

class Jar {
  constructor(cookies = {}) { this.cookies = { ...cookies }; }
  header() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  take(res) {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim(), value = pair.slice(i + 1).trim();
      const expires = attrs.map(a => a.trim()).find(a => /^expires=/i.test(a));
      if (!value || (expires && new Date(expires.slice(8)) < new Date())) delete this.cookies[name];
      else this.cookies[name] = value;
    }
  }
}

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

/**
 * One request with the session's cookies, following redirects. Outside a login, a redirect to the
 * logon pages means the session has ended.
 */
async function request(s, path, { method = 'GET', body, headers = {}, login = false } = {}) {
  let url = new URL(path, BASE);
  for (let hop = 0; hop < 10; hop++) {
    const r = await http(url, {
      method, body, redirect: 'manual',
      headers: { 'User-Agent': UA, Accept: 'text/html,application/json,*/*', Cookie: s.jar.header(), ...headers },
    });
    s.jar.take(r);
    const location = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && location) {
      url = new URL(location, url);
      if (!login && /\/Public\/Logon/i.test(url.pathname)) throw new SessionError(`The CentreSuite session has expired: ${LOGIN_HINT}.`);
      method = 'GET'; body = undefined; headers = {};
      continue;
    }
    const text = await r.text();
    if (!login && /id="frmLogon"/.test(text)) throw new SessionError(`The CentreSuite session has expired: ${LOGIN_HINT}.`);
    const tsys = r.headers.get('tsys_error');
    if (tsys) {
      let err = {};
      try { err = JSON.parse(text); } catch {}
      const e = new Error(err.value?.message || err.message || `${url.pathname} -> ${tsys}`);
      e.result = err.value?.result ?? null;
      throw e;
    }
    if (!r.ok) throw new Error(`${url.pathname} -> HTTP ${r.status}`);
    return { url, text, type: r.headers.get('content-type') || '' };
  }
  throw new Error(`${path}: too many redirects`);
}

const ajax = (s, path, data, extra = {}) => request(s, path, {
  method: 'POST', body: JSON.stringify(data), login: extra.login,
  headers: {
    'Content-Type': 'application/json; charset=utf-8', 'X-Requested-With': 'XMLHttpRequest', Origin: BASE,
    __RequestVerificationToken: s.token, ...extra.headers,
  },
});

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const decode = s => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const plain = html => decode(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const tokenOf = html => html.match(/<input[^>]*name="__RequestVerificationToken"[^>]*value="([^"]+)"/)?.[1] ?? null;

/** "$1,677.21" -> 1677.21, "($40.00)" -> -40 */
export function money(s) {
  const m = String(s ?? '').match(/^(\()?(-)?\$?(-)?([\d,]+\.\d{2})\)?$/);
  if (!m) return null;
  const v = Number(m[4].replace(/,/g, ''));
  return m[1] || m[2] || m[3] ? -v : v;
}

/** "11/2/2026" -> "2026-11-02" */
export function isoDate(s) {
  const m = String(s ?? '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}

/** RFC 4180 CSV into objects keyed by the header row. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows.filter(r => r.some(f => f.trim() !== ''));
  if (!head) return [];
  return body.map(r => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

// ---------------------------------------------------------------------------
// Session: the cookies and the anti-forgery token, base64url JSON in CENTRESUITE_SESSION.
// ---------------------------------------------------------------------------

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}
function writeJson(file, value) {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

/** Writes variables into the skill folder's .env, keeping its other lines. */
function saveEnv(vars) {
  const file = fileURLToPath(ENV_FILE);
  const names = Object.keys(vars);
  const lines = (existsSync(file) ? readFileSync(file, 'utf8') : '').split('\n').filter(l => !names.some(n => l.startsWith(`${n}=`)));
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  for (const [k, v] of Object.entries(vars)) { lines.push(`${k}=${v}`); process.env[k] = v; }
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  return file;
}

export function sessionFromEnv(env = process.env) {
  const raw = env.CENTRESUITE_SESSION;
  if (!raw) throw new SessionError(`No session: ${LOGIN_HINT}.`);
  try {
    const { c, t } = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return { jar: new Jar(c), token: t };
  } catch {
    throw new SessionError(`CENTRESUITE_SESSION isn't a session this skill saved: ${LOGIN_HINT}.`);
  }
}
const saveSession = s => saveEnv({ CENTRESUITE_SESSION: Buffer.from(JSON.stringify({ c: s.jar.cookies, t: s.token })).toString('base64url') });

// ---------------------------------------------------------------------------
// Login. The logon form posts the user ID and password with Signature, the FingerprintJS visitor id
// the page computes in a browser (a fixed random one here, kept in STATE with the Centre_MachineID
// cookie), and lands on the program's own site. That page ("Idaas" view) lists where a one-time
// passcode can go; SendOtp sends it (an 8-digit code, valid 15 minutes), ValidateOtp checks it, and
// LogonNextStep opens the app. Right after a passcode, a login from the same device id goes straight
// in. Wrong passwords or passcodes lock the user after a few tries, so nothing here retries them.
// ---------------------------------------------------------------------------

function device() {
  const d = readJson(DEVICE_FILE) ?? {};
  if (!/^[0-9a-f]{32}$/.test(d.signature ?? '')) d.signature = randomBytes(16).toString('hex');
  return d;
}

function pickContact(contacts, by) {
  if (!contacts?.length) return null;
  const type = { email: 'email', text: 'sms', sms: 'sms' }[String(by ?? '').toLowerCase()];
  return (type && contacts.find(c => c.Type?.toLowerCase() === type)) || contacts[0];
}

/** Sends the password and has CentreSuite email (or text) a passcode. Returns where it went. */
export async function login({ username = process.env.CENTRESUITE_USERNAME, password = process.env.CENTRESUITE_PASSWORD, by = process.env.CENTRESUITE_CODE_BY } = {}) {
  if (!username || !password) throw new Error("Set CENTRESUITE_USERNAME and CENTRESUITE_PASSWORD, in the environment or the skill folder's .env");
  const dev = device();
  const s = { jar: new Jar(dev.machine ? { Centre_MachineID: dev.machine } : {}), token: null };
  // The logon page itself: the old Logon.aspx address redirects through Logoff, and a login posted
  // after that was refused.
  const page = await request(s, '/Centre/Public/Logon/Index?ReturnUrl=%2FCentre%3Fsite%3D1', { login: true });
  const form = page.text.match(/<form action="([^"]+)"[^>]*id="frmLogon"[\s\S]*?<\/form>/);
  if (!form) throw new Error(`No logon form at ${page.url.pathname}: CentreSuite changed its login page`);
  const fields = new URLSearchParams({
    __RequestVerificationToken: tokenOf(form[0]), LogonId: username, Password: password,
    Cultures: 'en-us', SiteId: form[0].match(/name="SiteId"[^>]*value="(\d+)"/)?.[1] ?? '1',
    Signature: dev.signature, DeviceSignature: '',
  });
  const next = await request(s, decode(form[1]), {
    method: 'POST', body: fields.toString(), login: true,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE, Referer: page.url.href },
  });
  writeJson(DEVICE_FILE, { signature: dev.signature, machine: s.jar.cookies.Centre_MachineID ?? dev.machine ?? null });

  const view = next.text.match(/var currentView = '([^']*)'/)?.[1] ?? null;
  if (!/\/Public\//i.test(next.url.pathname) && tokenOf(next.text)) {
    s.token = tokenOf(next.text);
    rmSync(PENDING_FILE, { force: true });
    return { loggedIn: true, savedTo: saveSession(s) };
  }
  if (view === 'Authenticate' || /id="frmLogon"/.test(next.text)) {
    const msg = plain(next.text.match(/validation-summary-errors[\s\S]*?<\/ul>/)?.[0]?.replace(/^[^>]*>/, '') ?? '')
      || plain(next.text.match(/id="dvErrorMsg"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '') || 'it showed the logon page again without saying why';
    throw new Error(`CentreSuite refused the login: ${msg.replace(/\.$/, '')}. Check CENTRESUITE_USERNAME and CENTRESUITE_PASSWORD before trying again: repeated failures lock the user.`);
  }
  if (view !== 'Idaas') {
    throw new Error(`After the password CentreSuite asks for something this skill can't answer (${view ?? next.url.pathname}): log in once at ${BASE}/Centre in a browser, then run login again.`);
  }
  s.token = tokenOf(next.text);
  const rid = next.text.match(/otpRid: '([^']+)'/)?.[1];
  const contacts = JSON.parse(next.text.match(/otpContacts: (\[[\s\S]*?\])\s*\n/)?.[1] ?? '[]');
  const contact = pickContact(contacts, by);
  if (!rid || !contact) throw new Error('CentreSuite asks for a one-time passcode but lists nowhere to send it: ask the program administrator to add an email or phone');
  await ajax(s, '/Centre/Public/Idaas/SendOtp', { contactId: contact.Id }, { login: true, headers: { rid } });
  writeJson(PENDING_FILE, { cookies: s.jar.cookies, token: s.token, rid, sentAt: Date.now() });
  return { codeSent: true, by: contact.Type?.toLowerCase() ?? null, to: contact.Label, expiresInMinutes: CODE_MINUTES, next: 'node scripts/centresuite.mjs code <passcode>' };
}

/** Finishes the waiting login with the passcode and saves the session. */
export async function code(passcode) {
  if (!/^\d{4,10}$/.test(passcode ?? '')) throw new Error('code takes the passcode from the email, digits only');
  const p = readJson(PENDING_FILE);
  if (!p) throw new Error(`No login is waiting for a passcode: ${LOGIN_HINT} first.`);
  if (Date.now() - p.sentAt > CODE_MINUTES * 60_000) {
    rmSync(PENDING_FILE, { force: true });
    throw new Error(`The passcode has expired (${CODE_MINUTES} minutes): ${LOGIN_HINT} again.`);
  }
  const s = { jar: new Jar(p.cookies), token: p.token };
  try {
    await ajax(s, '/Centre/Public/Idaas/ValidateOtp', { otpValue: passcode }, { login: true, headers: { rid: p.rid } });
  } catch (e) {
    if (e.result === 'LOCKOUT') {
      rmSync(PENDING_FILE, { force: true });
      throw new Error('CentreSuite locked the login after too many wrong passcodes; it emails how to unlock it, or the program administrator can.');
    }
    throw new Error(`CentreSuite refused the passcode: ${e.message} Check it, or run login for a new one.`);
  }
  const home = await request(s, '/Centre/Public/Logon/LogonNextStep', { login: true });
  if (/\/Public\//i.test(home.url.pathname) || !tokenOf(home.text)) throw new Error(`The passcode was accepted, but CentreSuite stopped at ${home.url.pathname}: log in once in a browser to see why`);
  s.token = tokenOf(home.text);
  rmSync(PENDING_FILE, { force: true });
  return { loggedIn: true, savedTo: saveSession(s) };
}

// ---------------------------------------------------------------------------
// Account Activity (Statements/ReviewAccountActivity):
//   SearchAccounts          the accounts the user can see, 20 a page; each row's data-account-key is
//                           the account's id for the other calls, valid in this session only
//   ViewAccountSummary      {accountPk}: balance, limit, available, last statement
//   ViewAccountTransaction  {accountPk, paging, cycleDate}: a cycle's transactions as HTML, with the
//                           statement cycles to pick from ("Current" and the last 12 statement dates)
//   AccountTransactionDownload + GetDownloadFile
//                           a cycle's transactions as CSV, prepared in the session, then fetched
// A program with a central bill has a billing account whose rows are every card's transactions,
// each with its card as "Originating Account", plus the payments; each card's own account has the
// same rows again, with the same Reference Number.
// ---------------------------------------------------------------------------

const AAR = '/Centre/Statements/ReviewAccountActivity';

/** Opens Account Activity, which takes a fresh anti-forgery token; throws SessionError once the session has ended. */
export async function open(s) {
  const page = await request(s, AAR);
  if (!/_reviewAccountActivitySettings/.test(page.text)) throw new Error('This CentreSuite user has no Account Activity page');
  s.token = tokenOf(page.text) ?? s.token;
}

/** Every account the user can see: {key, number, last4, name, accountId, unit, unitNumber, inactive}. */
async function searchAccounts(s, { inactive = false } = {}) {
  const out = [];
  for (let page = 1; page <= 200; page++) {
    const { text } = await ajax(s, `${AAR}/SearchAccounts`, {
      UserKey: 0, SearchValue: '*', SearchField: 'NameOnAccount', PageSize: '20', CurrentPage: page,
      ShowActiveAccounts: true, ShowInactiveWithin45Days: true, ShowInactiveLongerThan45Days: inactive, ShowPurged: false,
      SortBy: 'NameOnAccount', SortDirection: 'ASC', BankNumber: '',
    });
    const rows = [...text.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(m => m[1]).filter(r => /data-account-key=/.test(r));
    for (const r of rows) {
      const cell = label => plain(r.match(new RegExp(`data-th="${label}:"[^>]*>([\\s\\S]*?)</td>`))?.[1] ?? '') || null;
      const number = cell('Account Number');
      out.push({
        key: r.match(/data-account-key="([^"]+)"/)[1], number, last4: number?.slice(-4) ?? null, name: cell('Name on Account'),
        accountId: cell('Account ID'), unit: cell('Unit Name'), unitNumber: cell('Unit Number'), inactive: cell('Inactive') === 'Yes',
      });
    }
    const total = Number(plain(text).match(/Items \d+ to \d+ of (\d+)/)?.[1] ?? out.length);
    if (rows.length < 20 || out.length >= total) break;
  }
  return out;
}

/** The figures on an account's Summary tab. */
export function parseSummary(html) {
  const t = plain(html);
  const [now, last = ''] = t.split(/Summary of Last Statement/);
  const get = (src, label) => src.match(new RegExp(`${label}(?: \\(([\\d/]+)\\))?: (\\(?-?\\$[\\d,]+\\.\\d{2}\\)?|N/A|[\\d/]+)`)) ?? [];
  const amt = (src, label) => money(get(src, label)[2]);
  const paid = get(now, 'Payment received');
  return {
    balance: amt(now, 'Current balance'),
    pastDue: amt(now, 'Current amount past due'),
    available: amt(now, 'Available to spend'),
    limit: amt(now, 'Credit limit'),
    lastPayment: paid[1] ? { date: isoDate(paid[1]), amount: money(paid[2]) } : null,
    lastStatement: last ? {
      date: isoDate(last.match(/Statement Date: ([\d/]+)/)?.[1]),
      balance: amt(last, 'Statement balance'),
      minimumDue: amt(last, 'Minimum payment due'),
      dueDate: isoDate(get(last, 'Payment due date')[2]),
    } : null,
  };
}

const cardFilter = wanted => {
  if (!wanted) return () => true;
  const parts = wanted.split(',').map(w => w.trim().toLowerCase()).filter(Boolean);
  return a => parts.some(w => (/^\d+$/.test(w) ? a.number?.endsWith(w) : a.name?.toLowerCase().includes(w)));
};

/** The accounts with their balances. */
export async function accounts(s, { all = false, card } = {}) {
  await open(s);
  const list = (await searchAccounts(s, { inactive: all })).filter(cardFilter(card));
  if (card && !list.length) throw new Error(`No account matches ${card}`);
  const out = [];
  for (const { key, ...a } of list) {
    const { text } = await ajax(s, `${AAR}/ViewAccountSummary`, { accountPk: key });
    out.push({ ...a, ...parseSummary(text) });
  }
  return { count: out.length, accounts: out };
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

/**
 * The statement cycles that can hold transactions posted in [from, to]. `statements` are the
 * statement dates, ISO; the cycle of a statement runs from the day after the one before it, and
 * "Current" from the day after the latest. Edges are taken generously: rows are filtered by date.
 */
export function cyclesFor(statements, from, to) {
  const dates = [...statements].sort().reverse();
  if (!from && !to) return ['Current'];
  const out = [];
  if (!to || !dates.length || to >= dates[0]) out.push('Current');
  dates.forEach((d, i) => {
    const before = dates[i + 1] ?? null;
    if ((!from || d >= from) && (!to || !before || before <= to)) out.push(d);
  });
  return out;
}

/** A CSV row as output. `account` is the account it was read from. */
export function normalize(r, account) {
  const num = v => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v));
  const credit = r['Debit Credit'] === 'C';
  const merchant = r['Merchant Name'] || null;
  return {
    posted: r.Posted || null,
    occurred: r.Occurred || null,
    merchant,
    city: r['Merchant City'] || null,
    state: r['Merchant State'] || null,
    zip: r['Merchant Zip Code'] || null,
    country: r['Merchant Country'] || null,
    cardholder: r['Originating Account Name'] || account.name,
    card: (r['Originating Account Number'] || account.number || '').slice(-4) || null,
    kind: !credit ? 'charge' : /PAYMENT/i.test(merchant ?? '') ? 'payment' : 'credit',
    amount: num(r['Billed Amount']),
    originalAmount: num(r['Original Amount']),
    originalCurrency: r['Original Currency Code'] || null,
    conversionRate: num(r['Conversion Rate']),
    mcc: r['MCC/SIC Code'] || null,
    mccDescription: r['MCC Description'] || null,
    memo: /^(true|false)?$/i.test(r.Memo ?? '') ? null : r.Memo,
    reference: r['Reference Number'] || null,
    statement: DATE.test(r['Statement Cycle'] ?? '') ? r['Statement Cycle'] : null,
    account: account.last4,
  };
}

/**
 * Rows from several accounts, each transaction once. The same transaction on a billing account
 * and on its card's account has the same reference; the billing account's copy names the card.
 */
export function merge(batches) {
  const byKey = new Map();
  for (const { rows, billing } of batches) {
    for (const r of rows) {
      const key = r.reference ? `${r.reference}|${r.amount}` : `${r.account}|${r.posted}|${r.amount}|${r.merchant}`;
      const had = byKey.get(key);
      if (!had || (billing && !had.billing)) byKey.set(key, { row: r, billing });
    }
  }
  return [...byKey.values()].map(v => v.row)
    .sort((a, b) => (b.posted ?? '').localeCompare(a.posted ?? '') || (b.occurred ?? '').localeCompare(a.occurred ?? ''));
}

const round = n => Math.round(n * 100) / 100;

/** One account's transactions in one cycle ("Current" or an ISO statement date), from the CSV download. */
async function cycleRows(s, account, cycle) {
  const label = cycle === 'Current' ? 'Current' : `${Number(cycle.slice(5, 7))}/${Number(cycle.slice(8))}/${cycle.slice(0, 4)}`;
  await ajax(s, `${AAR}/AccountTransactionDownload`, { accountPk: account.key, fileFormat: 'comma_Delimited', statementCycle: label, accountName: account.name ?? '' });
  const { text, type } = await request(s, `${AAR}/GetDownloadFile`, {
    method: 'POST', body: new URLSearchParams({ __RequestVerificationToken: s.token }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE },
  });
  if (!/^﻿?Posted,/.test(text)) throw new Error(`The transactions of ${account.last4} (${label}) didn't download as CSV (${type.split(';')[0]})`);
  const raw = parseCsv(text);
  return { rows: raw.map(r => normalize(r, account)), billing: /Originating Account Number/.test(text.split(/\r?\n/)[0]) };
}

/** The statement dates (ISO, newest first) an account's Transactions tab offers. */
async function statementDates(s, account) {
  const { text } = await ajax(s, `${AAR}/ViewAccountTransaction`, {
    accountPk: account.key, paging: { PageIndex: 1, PagingDirection: 0, PageToken: null, PageSize: 90 }, cycleDate: 'Current', accountCycleList: [],
  });
  const select = text.match(/<select[^>]*id="ddlstatement"[\s\S]*?<\/select>/)?.[0] ?? '';
  return [...select.matchAll(/<option[^>]*value="([\d/]+)"/g)].map(m => isoDate(m[1])).filter(Boolean);
}

/**
 * Transactions of every account (or those --card names), each once, newest first. Without a window
 * the current cycle (since the last statement); with one, every row posted in [from, to].
 */
export async function transactions(s, { from, to, card } = {}) {
  dateWindow(from, to);
  await open(s);
  const list = (await searchAccounts(s, { inactive: true })).filter(cardFilter(card));
  if (!list.length) throw new Error(card ? `No account matches ${card}` : 'No accounts');
  let statements = [];
  if (from || to) for (const a of list) if ((statements = await statementDates(s, a)).length) break;
  const cycles = cyclesFor(statements, from, to);
  const batches = [];
  for (const a of list) for (const c of cycles) batches.push(await cycleRows(s, a, c));
  const rows = merge(batches).filter(r => (!from || (r.posted && r.posted >= from)) && (!to || (r.posted && r.posted <= to)));
  const total = kind => round(rows.filter(r => r.kind === kind).reduce((t, r) => t + (r.amount ?? 0), 0));
  const oldest = statements.at(-1);
  return {
    from: from ?? null, to: to ?? null,
    cycles: cycles.map(c => (c === 'Current' ? 'current' : c)),
    accountsRead: list.length,
    count: rows.length,
    totals: { charges: total('charge'), credits: total('credit'), payments: total('payment') },
    transactions: rows,
    ...(from && oldest && from < oldest && { note: `CentreSuite keeps the last ${statements.length} statements; the oldest is dated ${oldest}, so rows posted much before it aren't there` }),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/centresuite.mjs <command> [args]
  login                      sends the user ID and password; CentreSuite then emails a passcode
  code <passcode>            finishes the login with that passcode; saves the session
  accounts [--all] [--card <last4|name>[,...]]
                             accounts with balance, limit, available and last statement
                             (--all: inactive for longer than 45 days too)
  transactions [from [to]] [--card <last4|name>[,...]]
                             every account's transactions, each once, newest first; dates
                             YYYY-MM-DD by posting date, both included (default: since the last statement)`;

async function main(argv) {
  const usage = () => { console.error(USAGE); process.exit(1); };
  let card = null, all = false;
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--card') {
      card = argv[++i];
      if (!card || card.startsWith('--')) usage();
    } else if (a === '--all') all = true;
    else if (a.startsWith('--')) usage();
    else args.push(a);
  }
  const [cmd, ...rest] = args;
  const print = o => console.log(JSON.stringify(o, null, 2));
  if ((card && !['accounts', 'transactions'].includes(cmd)) || (all && cmd !== 'accounts')) usage();

  if (cmd === 'login' && !rest.length) return print(await login());
  if (cmd === 'code' && rest.length === 1) return print(await code(rest[0]));
  const withSession = async fn => {
    const s = sessionFromEnv();
    let ended = false;
    try {
      return print(await fn(s));
    } catch (e) {
      ended = e instanceof SessionError;
      throw e;
    } finally {
      if (!ended) saveSession(s); // every request renews the session; keep the cookies it last set
    }
  };
  if (cmd === 'accounts' && !rest.length) return withSession(s => accounts(s, { all, card }));
  if (cmd === 'transactions' && rest.length <= 2) {
    dateWindow(rest[0], rest[1]); // check the dates before logging in to anything
    return withSession(s => transactions(s, { from: rest[0], to: rest[1], card }));
  }
  usage();
}

// Through a symlink (a linked skill folder), argv[1] is the link and import.meta.url the file it points to.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}
