#!/usr/bin/env node
/**
 * American Express @ Work CLI wrapper — reads a US corporate card program as its Program
 * Administrator: the program's balance, its cards, and their posted and pending transactions.
 * Reads the session from AMEX_ATWORK_SESSION, set by `login`, which opens a browser window to log
 * in (AmEx asks for a CAPTCHA and a verification code there).
 *
 * Usage: node scripts/amex-atwork.mjs <command> [args]   (commands: see USAGE below)
 */

import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { delimiter, join } from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { parseArgs } from 'util';

// Credentials may also sit in a .env in the skill folder; variables already set win.
const ENV_FILE = new URL('../.env', import.meta.url);
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const SITE = 'https://www.americanexpress.com';
const FUNCTIONS = 'https://functions.americanexpress.com';
const HOME = `${SITE}/en-us/business/corporate/at-work/home`;
const LOGIN_URL = `${SITE}/en-us/account/at-work/login/?TARGET=${encodeURIComponent(HOME)}`;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

// The browser profile (it keeps the "trusted device" AmEx sets after a verification code) and
// the hand-off file for `code`. Outside the skill folder, so updating the skill keeps them.
const STATE = process.env.AMEX_ATWORK_STATE || join(homedir(), '.amex-atwork');
const PROFILE = join(STATE, 'chrome');
const CODE_FILE = join(STATE, 'code');
const PID_FILE = join(STATE, 'login.pid');
const LOGIN_TIMEOUT = 15 * 60_000;

const EXPIRED = 'The @ Work session has expired: run `node scripts/amex-atwork.mjs login` (opens a browser window to log in).';

// ---------------------------------------------------------------------------
// Login (www.americanexpress.com/en-us/account/at-work/login, a React app)
//
// The password goes to global.americanexpress.com/myca/logon/us/action/login, signed and with
// device data the page's scripts compute, behind Akamai's bot protection, which turns away
// headless browsers and scripted clicks. So `login` opens a real browser window, types the user ID
// and password, and leaves Log In to the user, who also solves the reCAPTCHA AmEx shows
// (errorCode LGON018). AmEx then asks for a 6-digit code (LGON013, "two-step verification"): it
// either texts it or shows a choice of "Text Message" and "Email" buttons, and "Verify Another Way"
// goes back to that choice; AMEX_ATWORK_CODE_BY picks the route. The code goes into six inputs
// named otp-input-0..5; the user types it, or `code` hands it over and `login` types it and
// presses Continue. An idle verification page is logged out after 5 minutes. Afterwards AmEx
// offers to add the browser as a trusted device; `login` accepts, so later logins from the same
// profile need codes less often. LGON010 is AmEx's "system temporarily unavailable", which it also
// answers when it distrusts the browser.
//
// The session is the `aat` cookie on .americanexpress.com: a JWT that expires 5 minutes after it
// was issued. POST functions.americanexpress.com/UpdateUserSession.v1 with it returns a fresh one
// (Set-Cookie) and {tokenStatus: VALID, tokenExpiry}; every command does that first and saves the
// new token to .env. A token stays valid until its own expiry even after a newer one is issued;
// an expired one gets 401 expired_user_auth_token ("cannot be refreshed due to inactivity").
// ---------------------------------------------------------------------------

/** The browser to log in with: AMEX_ATWORK_CHROME, a Chrome, Chromium or Edge on PATH or in its usual place, or Playwright's Chromium. */
export function findBrowser() {
  const wanted = process.env.AMEX_ATWORK_CHROME;
  if (wanted) {
    if (!existsSync(wanted)) throw new Error(`AMEX_ATWORK_CHROME is ${wanted}, which doesn't exist`);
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
  throw new Error('No Chrome, Chromium or Edge found for the login: install one, or set AMEX_ATWORK_CHROME to its executable.');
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

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('The browser was closed'));
    const id = ++this.seq;
    this.proc.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + '\0');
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

/** A tab of the browser: evaluate JS, type, click. */
class Tab {
  constructor(browser) { this.browser = browser; }

  async attach(targetId) {
    this.targetId = targetId;
    this.sessionId = (await this.browser.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  }

  send(method, params) { return this.browser.send(method, params, this.sessionId); }

  /** The value of a JS expression, or undefined while the page is between documents. */
  async eval(expression) {
    try {
      const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      return r.exceptionDetails ? undefined : r.result.value;
    } catch (e) {
      if (this.browser.closed) throw new Error('The browser window was closed before the login finished');
      return undefined;
    }
  }

  async type(selector, text) {
    await this.eval(`document.querySelector(${JSON.stringify(selector)})?.focus()`);
    await this.send('Input.insertText', { text });
  }

  /** Clicks the visible, enabled button whose label is (or, with `prefix`, starts with) `label`, as a mouse would. False if there is none. */
  async click(label, { prefix = false } = {}) {
    const at = await this.eval(`(() => {
      const want = ${JSON.stringify(label)};
      const b = [...document.querySelectorAll('button')].find(b => {
        const l = (b.innerText || b.textContent || '').trim();
        return b.offsetParent && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && (${prefix} ? l.startsWith(want) : l === want);
      });
      if (!b) return null;
      b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!at) return false;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
      await sleep(60);
    }
    return true;
  }
}

// What `login` watches for on the login pages.
const PAGE_STATE = `(() => {
  const DEBUG = ${!!process.env.AMEX_ATWORK_DEBUG};
  const text = (document.body && document.body.innerText) || '';
  const label = e => (e.innerText || e.textContent || '').trim();
  const visible = name => [...document.querySelectorAll('button')].some(b => b.offsetParent && label(b) === name);
  const user = document.getElementById('eliloUserID');
  return {
    loginForm: !!user,
    userIdEmpty: !!user && !user.value,
    codeForm: !!document.querySelector('input[name="otp-input-0"]'),
    sentTo: (text.match(/This is the \\d-digit code we [^\\n]*/) || [])[0] || null,
    addDevice: visible('Add This Device'),
    choices: [...document.querySelectorAll('button')].filter(b => b.offsetParent).map(b => label(b).split('\\n')[0].trim())
      .filter(l => l === 'Email' || l === 'Text Message'),
    entered: [...document.querySelectorAll('input[name^="otp-input-"]')].map(i => i.value).join(''),
    alert: [...document.querySelectorAll('[role=alert]')].map(label).filter(Boolean).join(' ') || null,
    ...(DEBUG && {
      buttons: [...document.querySelectorAll('button, [role=radio], input[type=radio], label')]
        .filter(b => b.offsetParent).map(b => label(b).replace(/\\d+/g, '#')).filter(Boolean).slice(0, 15),
    }),
  };
})()`;

/** Is this a page past the login: on americanexpress.com, outside the /account/ login pages? */
function pastLogin(url) {
  try {
    const u = new URL(url);
    return /(^|\.)americanexpress\.com$/.test(u.hostname) && !u.pathname.includes('/account/');
  } catch {
    return false;
  }
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** The pid of a `login` that is waiting, or null. */
function runningLogin() {
  const pid = existsSync(PID_FILE) && Number(readFileSync(PID_FILE, 'utf8'));
  return pid && alive(pid) ? pid : null;
}

/**
 * Opens the @ Work login in a browser window and waits until the user has logged in there (with a
 * CAPTCHA and a verification code, which `code` can hand over). Types AMEX_ATWORK_USERNAME and
 * AMEX_ATWORK_PASSWORD if set. `say` gets progress for the user. Returns the session token.
 */
export async function login({
  username = process.env.AMEX_ATWORK_USERNAME,
  password = process.env.AMEX_ATWORK_PASSWORD,
  codeBy = process.env.AMEX_ATWORK_CODE_BY,
  say = () => {},
  timeout = LOGIN_TIMEOUT,
} = {}) {
  const ROUTES = { email: 'Email', text: 'Text Message' };
  if (codeBy && !ROUTES[codeBy]) throw new Error(`AMEX_ATWORK_CODE_BY is email or text, not ${codeBy}`);
  const other = runningLogin();
  if (other) throw new Error(`A login is already running (pid ${other}); finish it in its browser window or stop it first.`);
  const executable = findBrowser();
  mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
  rmSync(CODE_FILE, { force: true });
  writeFileSync(PID_FILE, String(process.pid), { mode: 0o600 });

  // AmEx's bot check refuses the login request (Log In seems to do nothing: the POST to
  // global.americanexpress.com/myca/logon fails as a CORS error) from a browser that says it is automated
  // (the DevTools pipe sets navigator.webdriver) and has no WebGL (no GPU, e.g. a Chromebook's Linux
  // container, where Chrome no longer falls back to software WebGL by itself). With a GPU neither switch
  // changes anything.
  const browser = new Browser(executable, [
    `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
    '--disable-blink-features=AutomationControlled', '--enable-unsafe-swiftshader',
    '--window-size=1200,900', 'about:blank',
  ]);
  const stop = () => { browser.proc.kill(); rmSync(PID_FILE, { force: true }); process.exit(130); };
  process.once('SIGINT', stop).once('SIGTERM', stop);
  try {
    // A tab of our own for the login; any other (the start page, tabs Chrome restores) is closed.
    const pages = async () => (await browser.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
    let others = [];
    for (let i = 0; i < 50 && !others.length; i++) {
      await sleep(200);
      others = await pages();
    }
    const tab = new Tab(browser);
    await tab.attach((await browser.send('Target.createTarget', { url: LOGIN_URL })).targetId);
    for (const o of others) await browser.send('Target.closeTarget', { targetId: o.targetId }).catch(() => {});
    const findTab = async () => (await pages()).find(t => t.targetId === tab.targetId);
    const debug = process.env.AMEX_ATWORK_DEBUG ? say : () => {};
    let lastDebug = null;

    say(`Opened the @ Work login in a browser window (${executable}). `
      + (username && password ? 'Click Log In there' : 'Log in there with the @ Work user ID and password')
      + `, and solve the CAPTCHA if AmEx shows one. Waiting up to ${timeout / 60_000} minutes.`);
    let lastAlert = null, lastSentTo = null, pressedAt = 0, presses = 0, switched = false, deviceAdded = false;
    for (const end = Date.now() + timeout; ;) {
      if (Date.now() > end) throw new Error(`Not logged in within ${timeout / 60_000} minutes; run \`login\` again.`);
      await sleep(1000);

      // Logged in once the tab has left the login pages and the browser has a session cookie.
      const now = await findTab();
      if (!now) throw new Error('The login tab was closed before the login finished');
      if (pastLogin(now.url)) {
        const { cookies } = await browser.send('Storage.getCookies');
        const aat = cookies.find(c => c.name === 'aat' && c.domain.endsWith('americanexpress.com'));
        if (aat) return aat.value;
      }

      const s = await tab.eval(PAGE_STATE);
      const shown = JSON.stringify({ url: now.url.split('?')[0], ...s });
      if (shown !== lastDebug) debug(`[debug] ${shown}`);
      lastDebug = shown;
      if (!s) continue;

      if (s.alert && s.alert !== lastAlert) say(`AmEx says: ${s.alert}`);
      lastAlert = s.alert;

      if (s.loginForm && s.userIdEmpty && username && password) {
        await tab.eval(`document.getElementById('user-consent-management-granular-banner-decline-all-button')?.click()`);
        await tab.type('#eliloUserID', username);
        await tab.type('#eliloPassword', password);
      }

      // Where the code goes: AmEx either asks (Text Message or Email) or sends it the usual way;
      // with AMEX_ATWORK_CODE_BY, pick that route, and switch to it through "Verify Another Way".
      if (codeBy && s.choices.includes(ROUTES[codeBy])) {
        if (await tab.click(ROUTES[codeBy], { prefix: true })) say(`Asked AmEx to send the code by ${codeBy}.`);
        continue;
      }
      const otherRoute = { email: /texted|called/, text: /emailed/ }[codeBy];
      if (s.codeForm && otherRoute?.test(s.sentTo ?? '') && !switched) {
        switched = await tab.click('Verify Another Way');
        continue;
      }

      if (s.codeForm) {
        if (s.sentTo && s.sentTo !== lastSentTo) {
          say(`AmEx sent a verification code ("${s.sentTo}"). Type it in the browser window, or run: node scripts/amex-atwork.mjs code <code>`);
          pressedAt = 0;
        }
        lastSentTo = s.sentTo;
        if (existsSync(CODE_FILE)) {
          const code = readFileSync(CODE_FILE, 'utf8').trim();
          rmSync(CODE_FILE, { force: true });
          for (const [i, digit] of [...code].entries()) await tab.type(`input[name="otp-input-${i}"]`, digit);
          let entered = '';
          for (let i = 0; i < 10 && entered !== code; i++) {
            await sleep(300);
            entered = (await tab.eval(PAGE_STATE))?.entered ?? '';
          }
          if (entered !== code) {
            say(`Couldn't type the code (the boxes hold ${entered.length} digits); type it in the browser window.`);
            continue;
          }
          await sleep(700); // Continue is enabled once the page has taken in all six digits
          presses = 0;
        } else if (!pressedAt || Date.now() - pressedAt < 10_000 || presses >= 3 || s.alert || s.entered.length < 6) {
          continue; // pressed less than 10 s ago, or already 3 times: leave it to the user
        }
        if (await tab.click('Continue')) {
          if (!presses) say('Entered the verification code.');
          pressedAt = Date.now();
          presses++;
        }
        continue;
      }

      if (s.addDevice && !deviceAdded) {
        deviceAdded = await tab.click('Add This Device');
        if (deviceAdded) say('Added this browser as a trusted device, so later logins ask for a code less often.');
      }
    }
  } finally {
    await browser.close();
    rmSync(PID_FILE, { force: true });
    rmSync(CODE_FILE, { force: true });
  }
}

/** Hands a verification code to the `login` that is waiting for one. */
export function handOverCode(code) {
  if (!/^\d{6}$/.test(code ?? '')) throw new Error(`A verification code is 6 digits, not ${code}`);
  if (!runningLogin()) throw new Error('No login is waiting for a code: run `node scripts/amex-atwork.mjs login` first.');
  writeFileSync(CODE_FILE, code, { mode: 0o600 });
  return { ok: true, note: 'handed to the running login, which types it in the browser window' };
}

/** Writes AMEX_ATWORK_SESSION into the skill folder's .env, keeping its other lines. */
function saveSession(session) {
  const file = fileURLToPath(ENV_FILE);
  const lines = (existsSync(file) ? readFileSync(file, 'utf8') : '').split('\n')
    .filter(l => !l.startsWith('AMEX_ATWORK_SESSION='));
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  writeFileSync(file, [...lines, `AMEX_ATWORK_SESSION=${session}`].join('\n') + '\n', { mode: 0o600 });
  return file;
}

// ---------------------------------------------------------------------------
// API: POST (or GET) functions.americanexpress.com/<Name>.v<n>, JSON, with the aat cookie and the
// Origin of the web app. Some functions refuse a call without a `ce-source` header naming the
// calling page (400 "Expected ce-source in the request headers").
//
//   ReadCorporateIdentityProfileMigrationEligibility.v1   GET; data.userProfile.marketCode (037 = USA)
//   ReadCorporateUserProfileOrchestrator.v1         {marketCode} -> applications[].controlAccounts:
//                                                   the company's control accounts (MCA)
//   ReadCorporateControlAccountBalance.v1           a control account's balance and program limit
//   ReadCorporateNextGenSearch.v1                   card search; searchTerm "3" (every Amex card
//                                                   number starts with 3) lists them all
//   ReadCorporateControlAccountLevelRecentTransactions.v1
//                                                   posted transactions of every card under a control
//                                                   account; pages of up to 500 (startPosition 1-based).
//                                                   dateRange {start, end}, at most 120 days apart (error
//                                                   2008) but as far back as wanted, and end may lie in
//                                                   the future. It returns the rows whose transaction
//                                                   date is on or after start and whose posting date is
//                                                   before end, so a row posted after the window is left
//                                                   out: each window is asked for with LAG_DAYS more and
//                                                   cut to its transaction dates here.
//   ReadCorporateCardPendingTransactions.v1         one card's authorisations not yet posted;
//                                                   startDate and endDate both included
//
// ReadCorporateCardDeclinedTransactions.v1 times out (504 after 20 s), in the web app as well,
// so declines aren't read. Amounts are in the program's billing currency, USD for a US program.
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

/** AmEx's error bodies come in several shapes; this finds the message in any of them. */
function errorText(body) {
  const e = Array.isArray(body) ? body[0] : body;
  if (!e || typeof e !== 'object') return '';
  const d = e.errorDescription;
  return [e.errorCode, d?.errorDetail?.trim() || d?.errorMessage || (typeof d === 'string' && d) || e.errorMessage || e.error]
    .filter(Boolean).join(': ');
}

/**
 * Refreshes the session and returns call(name, body, source) for functions.americanexpress.com;
 * a body of undefined makes it a GET. Saves the refreshed session to .env.
 */
export async function client(session = process.env.AMEX_ATWORK_SESSION, { save = true } = {}) {
  if (!session) throw new Error('No AMEX_ATWORK_SESSION: run `node scripts/amex-atwork.mjs login` (opens a browser window to log in).');
  let token = session;
  async function call(name, body, source) {
    const r = await http(`${FUNCTIONS}/${name}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Origin: SITE,
        Referer: `${SITE}/`,
        Cookie: `aat=${token}`,
        'one-data-correlation-id': randomUUID(),
        ...(source && { 'ce-source': source }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of r.headers.getSetCookie()) if (c.startsWith('aat=')) token = c.slice(4).split(';')[0];
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (r.status === 401 || (r.status === 403 && /token/i.test(text))) throw new Error(EXPIRED);
    if (!r.ok) throw Object.assign(new Error(`${name} -> HTTP ${r.status}${errorText(json) ? `: ${errorText(json)}` : ''}`), { status: r.status });
    return json;
  }
  const s = await call('UpdateUserSession.v1', {}).catch(e => {
    throw e.status === 400 || e.status === 403 ? new Error(EXPIRED) : e;
  });
  if (s?.tokenStatus !== 'VALID') throw new Error(EXPIRED);
  if (save && token !== session) saveSession(token);
  return call;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const PROFILE_SOURCE = 'commercial-ds-at-work';

/** The market and control accounts this user administers. */
export async function program(call) {
  const eligibility = await call('ReadCorporateIdentityProfileMigrationEligibility.v1', undefined, PROFILE_SOURCE);
  const market = eligibility?.data?.userProfile?.marketCode;
  if (!market) throw new Error('@ Work changed: no market in the user profile');
  const profile = await call('ReadCorporateUserProfileOrchestrator.v1', { marketCode: market, hideDemographics: false }, PROFILE_SOURCE);
  const accounts = new Map();
  for (const app of profile?.applications ?? []) {
    for (const a of app.controlAccounts ?? []) if (!accounts.has(a.accountNumber)) accounts.set(a.accountNumber, a);
  }
  if (!accounts.size) throw new Error('This @ Work user administers no control account');
  return {
    market,
    controlAccounts: [...accounts.values()].map(a => ({
      number: a.accountNumber,
      type: a.accountType,
      hierarchy: a.accountType?.[0] ?? 'M',
      company: a.doingBusinessAsName ?? null,
      corporateId: a.corporateIdentifier ?? null,
      product: a.productIdentifier ?? null,
      status: a.accountStatusDescription ?? null,
      since: a.startDate ?? null,
    })),
  };
}

const amount = m => (m?.amount == null || m.amount === '' ? null : Number(String(m.amount).replace(/,/g, '')));
const round = x => Math.round(x * 100) / 100;

/** Balance, limit and what's left to spend, per control account. */
export async function account(call) {
  const p = await program(call);
  const accounts = [];
  for (const a of p.controlAccounts) {
    const [b] = await call('ReadCorporateControlAccountBalance.v1', {
      marketCode: p.market, controlAccountNumber: a.number, corporateId: a.corporateId,
      isProgramLimitEnabled: true, isDualCurrencyEnabledMarket: false,
    }, 'at-work-hp-program-balance');
    const s = b?.corporateBalanceSummary ?? {};
    const limit = amount(s.programLimit), exposure = amount(s.currentExposureBalance);
    accounts.push({
      ...a,
      currency: b?.currencyCode ?? s.outstandingBalance?.currency ?? null,
      outstandingBalance: amount(s.outstandingBalance),
      statementBalance: amount(s.currentStatementBalance),
      previousStatementBalance: amount(s.previousBalanceDueAmount),
      recentCharges: amount(s.recentCharges),
      recentPaymentsAndCredits: amount(s.recentPaymentsAndCredits),
      exposure,
      programLimit: limit,
      availableToSpend: limit != null && exposure != null ? round(limit - exposure) : null,
    });
  }
  return { market: p.market, controlAccounts: accounts };
}

const CARD_PAGE = 100;

/** The program's cards (active only unless `all`), with the token the per-card calls take. */
async function cardList(call, market, { all = false } = {}) {
  const found = [];
  for (let page = 1; ; page++) {
    const r = await call('ReadCorporateNextGenSearch.v1', {
      searchHandler: 'cardsearch',
      data: {
        searchTerm: '3', language: 'English', sortBy: 'cardName', sortOrder: 'asc', idType: 'C',
        ...(!all && { fieldToQuery: { cardStatus: ['active'] } }),
        marketCode: market, pageNumber: page, pageSize: CARD_PAGE,
      },
    });
    const batch = r?.cardSummary ?? [];
    found.push(...batch);
    if (batch.length < CARD_PAGE) break;
  }
  return found.map(c => ({
    token: c.accountNumberToken,
    cardholder: c.embossedName ?? null,
    card: c.cardAccountNumber?.slice(-5) ?? null,
    type: c.cardType ?? null,
    status: c.cardStatus ?? null,
    paymentStatus: c.paymentStatus ?? null,
    currency: c.currencyCode ?? c.currentBalanceContainer?.currency ?? null,
    balance: amount(c.currentBalanceContainer) ?? c.currentBalanceAmount ?? null,
    statementBalance: amount(c.statementBalanceContainer) ?? c.statementBalanceAmount ?? null,
    lastStatement: c.billDate?.slice(0, 10) ?? null,
    employeeId: c.employeeId || null,
    costCenter: c.costCenterCode || null,
    controlAccount: c.cgId ?? null,
  }));
}

/** The program's cards; full card numbers are never printed, only the last five digits. */
export async function cards(call, { all = false } = {}) {
  const p = await program(call);
  const list = (await cardList(call, p.market, { all })).map(({ token, ...c }) => c);
  return { market: p.market, count: list.length, cards: list };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const LAG_DAYS = 30; // how long after the purchase a charge may post and still be found (seen: 0 to 4 days)
const MAX_DAYS = 120 - LAG_DAYS;
const dayMs = 864e5;
const ymd = d => d.toISOString().slice(0, 10);

function parseDate(s) {
  const d = new Date(`${s}T00:00:00Z`);
  if (!DATE.test(s ?? '') || isNaN(d) || ymd(d) !== s) throw new Error(`Dates are YYYY-MM-DD, not ${s}`);
  return d;
}

/** Today's date where the command runs, as YYYY-MM-DD. */
function today(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * The window [from, to] (both included; default: this month so far) cut into pieces of at most
 * 90 days, newest first, so that each with LAG_DAYS more fits the API's 120.
 */
export function windows(from, to, now = new Date()) {
  to ??= today(now);
  from ??= `${to.slice(0, 7)}-01`;
  const start = parseDate(from), end = parseDate(to);
  if (start > end) throw new Error(`The window is empty: ${from} is after ${to}`);
  const out = [];
  for (let hi = end; hi >= start;) {
    const lo = new Date(Math.max(start, hi - (MAX_DAYS - 1) * dayMs));
    out.push({ start: ymd(lo), end: ymd(hi) });
    hi = new Date(lo - dayMs);
  }
  return out;
}

const STATUS = { BILLED: 'billed', UNBILLED: 'unbilled' };
const text = s => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() || null : null);

// A payment to AmEx (a "CORPORATE REMITTANCE RECEIVED" on the card's statement) comes in the
// program-wide list as a credit with "No Merchant Name" and no merchant or reference; a refund
// is a credit with its merchant.
const kind = (value, merchant) => (value >= 0 ? 'charge' : merchant ? 'credit' : 'payment');

function posted(t) {
  const m = t.merchant ?? {};
  const value = t.amount?.value ?? null;
  return {
    date: t.date,
    type: kind(value, text(m.dbaName) || text(t.transReferenceNumber)),
    status: STATUS[t.transactionStatus] ?? t.transactionStatus?.toLowerCase() ?? null,
    statementDate: t.billDate ?? null,
    cardholder: text(t.name) ?? text([t.memberProfile?.firstName, t.memberProfile?.lastName].join(' ')),
    card: t.cardAccountNumberLastFive ?? null,
    description: text(m.name) === 'No Merchant Name' ? null : text(m.name),
    merchant: text(m.dbaName),
    category: text(m.category),
    subCategory: text(m.subCategory),
    country: text(m.streetAddress?.country),
    amount: value,
    currency: t.amount?.currency ?? null,
    reference: text(t.transReferenceNumber),
  };
}

function pendingRow(t, card) {
  const m = t.merchant ?? {};
  const foreign = amount(t.foreignSpend);
  return {
    date: t.date,
    type: amount(t.amount) >= 0 ? 'charge' : 'credit',
    status: 'pending',
    statementDate: null,
    cardholder: card.cardholder,
    card: card.card,
    description: text(t.description),
    merchant: text(m.doingBusinessAs),
    category: text(t.category),
    subCategory: text(t.subCategory),
    country: text(m.address?.country),
    amount: amount(t.amount),
    currency: t.amount?.currency || card.currency,
    ...(foreign != null && { foreignAmount: foreign, foreignCurrency: t.foreignSpend?.currency || null }),
    reference: text(t.referenceNumber),
  };
}

const TX_PAGE = 500;

/** Does a row belong to one of the cards asked for (last five digits, or part of the cardholder's name)? */
function cardFilter(wanted) {
  if (!wanted.length) return () => true;
  const w = wanted.map(x => x.trim().toLowerCase()).filter(Boolean);
  return r => w.some(x => (/^\d{4,5}$/.test(x) ? r.card?.endsWith(x) : r.cardholder?.toLowerCase().includes(x)));
}

/**
 * Posted transactions of every card in the window (by transaction date, newest first), with
 * `pending` the authorisations not posted yet too. `cards` keeps those cards only.
 */
export async function transactions(call, { from, to, pending = false, cards: wanted = [], now = new Date() } = {}) {
  const pieces = windows(from, to, now);
  const keep = cardFilter(wanted);
  const p = await program(call);
  const rows = [];
  for (const a of p.controlAccounts) {
    for (const w of pieces) {
      for (let start = 1; ; start += TX_PAGE) {
        const r = await call('ReadCorporateControlAccountLevelRecentTransactions.v1', {
          export: false, marketCode: p.market,
          sortList: [{ order: 'DESC', sortAttribute: 'TRANSACTIONDATE' }],
          dateRange: { start: w.start, end: ymd(new Date(parseDate(w.end).getTime() + (1 + LAG_DAYS) * dayMs)) },
          pagination: { pageSize: String(TX_PAGE), startPosition: String(start) },
          controlAccounts: { values: [a.number], hierarchyCode: a.hierarchy },
        }, 'at-work-hp-recent-transactions-details');
        const batch = r?.recentTransactions ?? [];
        rows.push(...batch.filter(t => t.date >= w.start && t.date <= w.end).map(posted));
        const total = r?.responseMetaData?.totalRecords ?? 0;
        if (!batch.length || start - 1 + batch.length >= total) break;
      }
    }
  }
  const first = pieces.at(-1).start, last = pieces[0].end;
  if (pending) {
    for (const c of await cardList(call, p.market)) {
      if (!keep(c)) continue;
      const r = await call('ReadCorporateCardPendingTransactions.v1',
        { accountToken: c.token, startDate: first, endDate: last, limit: 100 }, 'axp-corporate-card-transactions');
      rows.push(...(r?.transactions ?? []).map(t => pendingRow(t, c)).filter(t => t.date >= first && t.date <= last));
    }
  }
  const list = rows.filter(keep).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  // Per currency: posted charges, credits (refunds) and payments, and pending authorisations.
  const totals = {};
  for (const r of list) {
    if (r.amount == null) continue;
    const s = totals[r.currency] ??= { charges: 0, credits: 0, payments: 0, ...(pending && { pending: 0 }) };
    const k = r.status === 'pending' ? 'pending' : `${r.type}s`;
    s[k] = round(s[k] + r.amount);
  }
  return { from: first, to: last, count: list.length, totals, transactions: list };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/amex-atwork.mjs <command> [args]
  login                      log in in a browser window (CAPTCHA, verification code); saves the session
  code <123456>              hand the verification code to the waiting login
  account                    program balance, limit and what's left to spend
  cards [--all]              the program's cards (--all: canceled ones too)
  transactions [from [to]] [--pending] [--card <last5|name>[,...]]
                             posted transactions of every card, newest first; dates YYYY-MM-DD,
                             default this month so far (--pending: authorisations not posted yet too)`;

async function main(argv) {
  const usage = () => { console.error(USAGE); process.exit(1); };
  let values, args;
  try {
    ({ values, positionals: args } = parseArgs({ args: argv, allowPositionals: true, options: {
      card: { type: 'string', multiple: true }, all: { type: 'boolean' }, pending: { type: 'boolean' } } }));
  } catch { usage(); }
  const flags = { all: !!values.all, pending: !!values.pending, cards: (values.card ?? []).flatMap(v => v.split(',')).filter(Boolean) };
  const [cmd, ...rest] = args;
  const print = o => console.log(JSON.stringify(o, null, 2));

  if (cmd === 'login' && !rest.length) {
    const session = await login({ say: m => console.error(m) });
    await client(session, { save: false });
    return print({ ok: true, savedTo: saveSession(session) });
  }
  if (cmd === 'code' && rest.length === 1) return print(handOverCode(rest[0]));
  const commands = { // name: [max args, flags allowed, run]
    account: [0, [], c => account(c)],
    cards: [0, ['all'], c => cards(c, { all: flags.all })],
    transactions: [2, ['pending', 'cards'], c => transactions(c, { from: rest[0], to: rest[1], pending: flags.pending, cards: flags.cards })],
  };
  const c = commands[cmd];
  const used = Object.keys(flags).filter(k => (Array.isArray(flags[k]) ? flags[k].length : flags[k]));
  if (!c || rest.length > c[0] || used.some(k => !c[1].includes(k))) usage();
  if (cmd === 'transactions') windows(rest[0], rest[1]); // check the dates before logging in to the API
  print(await c[2](await client()));
}

// Through a symlink (a linked skill folder), argv[1] is the link and import.meta.url the file it points to.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}
