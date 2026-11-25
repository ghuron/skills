/**
 * Integration tests for amex-atwork.mjs
 * Run: node --test amex-atwork.test.mjs   (reads AMEX_ATWORK_SESSION from amex-atwork/.env)
 *
 * Asserts the shape of every reading command's output against a live program, and that the
 * numbers agree with each other, so an @ Work change fails loudly instead of returning wrong data.
 * `login` isn't tested: it needs a person at a browser window for the CAPTCHA. The session ends
 * a few minutes after its last use, so without a live one the live tests skip.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const DIR = dirname(fileURLToPath(import.meta.url));
const CLI = join(DIR, '../../amex-atwork/scripts/amex-atwork.mjs');
const { client, windows, account, cards, transactions } = await import(CLI);

let call, skip = !process.env.AMEX_ATWORK_SESSION && 'no AMEX_ATWORK_SESSION';
if (!skip) {
  try {
    call = await client();
  } catch (e) {
    if (!/session has expired/.test(e.message)) throw e;
    skip = '@ Work session expired';
  }
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 0.005, `${what}: ${a} vs ${b}`);
const run = (args, env = {}) => spawnSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env } });
const daysAgo = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

test('no session: commands ask for login', () => {
  const r = run(['account'], { AMEX_ATWORK_SESSION: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /amex-atwork\.mjs login/);
});

test('code: refuses a code that is not 6 digits, and one nobody waits for', () => {
  assert.match(run(['code', '12345']).stderr, /6 digits/);
  const r = run(['code', '123456'], { AMEX_ATWORK_STATE: join(DIR, 'no-such-state') });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No login is waiting/);
});

test('bad dates fail before anything is fetched', () => {
  const r = run(['transactions', '2026-02-30'], { AMEX_ATWORK_SESSION: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /YYYY-MM-DD/);
  assert.throws(() => windows('2026-05-02', '2026-05-01'), /empty/);
});

test('windows: pieces of at most 90 days, newest first, covering the window once', () => {
  const w = windows('2025-01-01', '2026-11-24');
  assert.equal(w[0].end, '2026-11-24');
  assert.equal(w.at(-1).start, '2025-01-01');
  for (const [i, p] of w.entries()) {
    const days = (Date.parse(p.end) - Date.parse(p.start)) / 864e5 + 1;
    assert.ok(days >= 1 && days <= 90, `${p.start}..${p.end}: ${days} days`);
    if (i) assert.equal((Date.parse(w[i - 1].start) - Date.parse(p.end)) / 864e5, 1, 'gap or overlap');
  }
  assert.deepEqual(windows(undefined, undefined, new Date(2026, 10, 24)), [{ start: '2026-11-01', end: '2026-11-24' }]);
});

test('CLI account: limit minus exposure is what is left to spend', { skip }, () => {
  const r = run(['account']);
  assert.equal(r.status, 0, r.stderr);
  const a = JSON.parse(r.stdout);
  assert.match(a.market, /^\d{3}$/);
  assert.ok(a.controlAccounts.length > 0);
  for (const c of a.controlAccounts) {
    assert.match(c.number, /^\d{15}$/);
    for (const k of ['outstandingBalance', 'statementBalance', 'exposure', 'programLimit', 'availableToSpend']) {
      assert.equal(typeof c[k], 'number', k);
    }
    near(c.availableToSpend, c.programLimit - c.exposure, 'available');
    assert.match(c.currency, /^[A-Z]{3}$/);
  }
});

test('cards: last five digits only, never a full card number', { skip }, async () => {
  const { cards: list, count } = await cards(call);
  assert.equal(count, list.length);
  assert.ok(list.length > 0, 'no active cards');
  for (const c of list) {
    assert.match(c.card, /^\d{5}$/);
    assert.ok(c.cardholder);
    assert.equal(c.status, 'Active');
    assert.equal(typeof c.balance, 'number');
    assert.equal(c.token, undefined);
  }
  const shown = JSON.stringify(list.map(({ controlAccount, ...c }) => c)); // a control account number looks like a card's
  assert.doesNotMatch(shown, /\b3\d{14}\b/, 'a full card number in the output');
  const all = await cards(call, { all: true });
  assert.ok(all.count >= list.length);
});

test('transactions: rows in the window, newest first, totals add up', { skip }, async () => {
  const t = await transactions(call, { from: daysAgo(90), pending: true });
  assert.equal(t.from, daysAgo(90));
  assert.equal(t.count, t.transactions.length);
  assert.ok(t.count > 0, 'no transactions in 90 days');
  for (const [i, x] of t.transactions.entries()) {
    assert.match(x.date, ISO);
    assert.ok(x.date >= t.from && x.date <= t.to, x.date);
    if (i) assert.ok(x.date <= t.transactions[i - 1].date, 'not newest first');
    assert.ok(['billed', 'unbilled', 'pending'].includes(x.status), x.status);
    assert.ok(['charge', 'credit', 'payment'].includes(x.type), x.type);
    assert.equal(x.type === 'charge', x.amount >= 0, `${x.type} of ${x.amount}`);
    assert.match(x.card, /^\d{5}$/);
    assert.ok(x.cardholder);
    if (x.type !== 'payment') assert.ok(x.description, 'a charge without description');
    assert.equal(typeof x.amount, 'number');
    assert.match(x.currency, /^[A-Z]{3}$/);
    if (x.status !== 'pending') assert.match(x.statementDate, ISO);
  }
  for (const [cur, s] of Object.entries(t.totals)) {
    near(s.charges + s.credits + s.payments + s.pending,
      t.transactions.filter(x => x.currency === cur).reduce((sum, x) => sum + x.amount, 0), `totals ${cur}`);
  }
});

test('transactions agree with the account: unbilled rows are the recent activity, the last statement its own', { skip }, async () => {
  const [{ controlAccounts: acc }, t] = await Promise.all([account(call), transactions(call, { from: daysAgo(75) })]);
  const sum = rows => rows.reduce((s, x) => s + x.amount, 0);
  const recent = acc.reduce((s, a) => s + a.recentCharges + a.recentPaymentsAndCredits, 0);
  near(sum(t.transactions.filter(x => x.status === 'unbilled')), recent, 'unbilled vs recent charges, payments and credits');
  const last = t.transactions.filter(x => x.status === 'billed').map(x => x.statementDate).sort().at(-1);
  const change = acc.reduce((s, a) => s + a.statementBalance - a.previousStatementBalance, 0);
  near(sum(t.transactions.filter(x => x.statementDate === last)), change, `statement ${last} vs its balance change`);
});

test('transactions: a long window is the sum of its parts, even split between a purchase and its posting', { skip }, async () => {
  const from = daysAgo(200), mid = daysAgo(100), to = daysAgo(0);
  const whole = await transactions(call, { from, to });
  const newer = await transactions(call, { from: mid, to });
  const older = await transactions(call, { from, to: daysAgo(101) });
  assert.equal(whole.count, newer.count + older.count);
  const card = whole.transactions[0].card;
  const one = await transactions(call, { from, to, cards: [card] });
  assert.ok(one.count > 0 && one.transactions.every(x => x.card === card));
  const r = run(['transactions', from, to, '--card', card]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).count, one.count);
});
