/**
 * Tests for centresuite.mjs
 * Run: node --test centresuite.test.mjs   (reads the session from centresuite/.env)
 *
 * Offline: CSV, amounts, dates, the choice of statement cycles, merging an account's rows with its
 * billing account's, and argument checks. Live, while a session is alive (it ends 15 minutes after
 * its last use): the shape of `accounts` and `transactions`, that each transaction is listed once
 * and that the totals add up. `login` and `code` aren't tested: the passcode comes by email.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const DIR = dirname(fileURLToPath(import.meta.url));
const CLI = join(DIR, '../../centresuite/scripts/centresuite.mjs');
const { money, isoDate, parseCsv, parseSummary, cyclesFor, normalize, merge, dateWindow, sessionFromEnv, open } = await import(CLI);

let skip = false;
try {
  await open(sessionFromEnv());
} catch (e) {
  if (!/No session|session has expired|isn't a session/.test(e.message)) throw e;
  skip = e.message.startsWith('No session') ? 'no session' : 'session expired';
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const run = (args, env = {}) => spawnSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 300_000, env: { ...process.env, ...env } });
const json = r => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const sum = rows => Math.round(rows.reduce((t, r) => t + r.amount, 0) * 100) / 100;

test('amounts and dates as CentreSuite writes them', () => {
  assert.equal(money('$1,234.56'), 1234.56);
  assert.equal(money('($40.00)'), -40);
  assert.equal(money('-$5.10'), -5.1);
  assert.equal(money('N/A'), null);
  assert.equal(isoDate('3/2/2026'), '2026-03-02');
  assert.equal(isoDate('12/31/2025'), '2025-12-31');
  assert.equal(isoDate('Current'), null);
});

test('CSV: byte-order mark, quoted commas and quotes, CRLF, header only', () => {
  const rows = parseCsv('﻿Posted,Merchant Name,Billed Amount\r\n2026-01-02,"SHOP, INC ""X""",12.50\r\n2026-01-03,CAFE,-3.00\r\n');
  assert.deepEqual(rows, [
    { Posted: '2026-01-02', 'Merchant Name': 'SHOP, INC "X"', 'Billed Amount': '12.50' },
    { Posted: '2026-01-03', 'Merchant Name': 'CAFE', 'Billed Amount': '-3.00' },
  ]);
  assert.deepEqual(parseCsv('Posted,Occurred\n'), []);
});

test('statement cycles for a window', () => {
  const st = ['2026-09-01', '2026-11-02', '2026-10-01'];
  assert.deepEqual(cyclesFor(st), ['Current']);
  assert.deepEqual(cyclesFor(st, '2026-11-10'), ['Current']);
  assert.deepEqual(cyclesFor(st, '2026-09-15', '2026-09-20'), ['2026-10-01']);
  assert.deepEqual(cyclesFor(st, '2026-10-02', '2026-11-02'), ['Current', '2026-11-02']);
  assert.deepEqual(cyclesFor(st, null, '2026-08-01'), ['2026-09-01']);
  assert.deepEqual(cyclesFor(st, '2026-01-01'), ['Current', '2026-11-02', '2026-10-01', '2026-09-01']);
});

test('a transaction on the billing account and on its card is listed once, naming the card', () => {
  const billing = { name: 'ACME INC', number: '400000******0001', last4: '0001' };
  const card = { name: 'JANE ROE', number: '400000******0002', last4: '0002' };
  const row = (extra = {}) => ({
    Posted: '2026-05-04', Occurred: '2026-05-03', 'Merchant Name': 'BOOKSHOP', 'MCC/SIC Code': '5942', 'Original Amount': '25.00',
    'Original Currency Code': 'USD', 'Conversion Rate': '1.000000000', 'Billed Amount': '25.00', Memo: 'False', 'Debit Credit': 'D',
    'Reference Number': '11112222333344445555666', 'Statement Cycle': 'Current', ...extra,
  });
  const fromBilling = [
    normalize(row({ 'Originating Account Name': 'JANE ROE', 'Originating Account Number': card.number }), billing),
    normalize(row({ 'Merchant Name': 'PAYMENT RECEIVED -- THANK YOU', 'Billed Amount': '-100.00', 'Debit Credit': 'C', 'Reference Number': '9', 'Statement Cycle': '2026-05-01' }), billing),
  ];
  const fromCard = [normalize(row(), card), normalize(row({ 'Merchant Name': 'BOOKSHOP REFUND', 'Billed Amount': '-5.00', 'Debit Credit': 'C', 'Reference Number': '8', Memo: 'gift' }), card)];
  const rows = merge([{ rows: fromCard, billing: false }, { rows: fromBilling, billing: true }]);
  assert.equal(rows.length, 3);
  const book = rows.find(r => r.merchant === 'BOOKSHOP');
  assert.deepEqual([book.cardholder, book.card, book.account, book.kind, book.amount, book.memo, book.statement], ['JANE ROE', '0002', '0001', 'charge', 25, null, null]);
  const pay = rows.find(r => r.kind === 'payment');
  assert.deepEqual([pay.cardholder, pay.card, pay.amount, pay.statement], ['ACME INC', '0001', -100, '2026-05-01']);
  const refund = rows.find(r => r.kind === 'credit');
  assert.deepEqual([refund.card, refund.memo], ['0002', 'gift']);
});

test('summary figures', () => {
  const html = `<div><span>Current balance:</span> <span>$1,050.00</span></div><div>Current amount past due: $0.00</div>
    <div>Available to spend: $8,950.00</div><div>Credit limit: $10,000.00</div><div>Payment received (4/3/2026): $700.00</div>
    <h3>Summary of Last Statement (Statement Date: 4/1/2026 )</h3><div>Statement balance: $700.00</div>
    <div>Minimum payment due: $70.00</div><div>Payment due date: 4/25/2026</div>`;
  assert.deepEqual(parseSummary(html), {
    balance: 1050, pastDue: 0, available: 8950, limit: 10000, lastPayment: { date: '2026-04-03', amount: 700 },
    lastStatement: { date: '2026-04-01', balance: 700, minimumDue: 70, dueDate: '2026-04-25' },
  });
  assert.equal(parseSummary(html.replace('4/25/2026', 'N/A')).lastStatement.dueDate, null);
});

test('arguments are checked before anything is fetched', () => {
  assert.throws(() => dateWindow('2026-05-02', '2026-05-01'), /empty/);
  assert.match(run(['transactions', '2026-02-30']).stderr, /YYYY-MM-DD/);
  for (const args of [['nothing'], ['accounts', 'x'], ['code'], ['login', 'x'], ['transactions', '--all'], ['accounts', '--card'], ['login', '--card', '1']]) {
    const r = run(args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /^Usage:/, args.join(' '));
  }
  assert.match(run(['code', '12ab']).stderr, /digits only/);
  assert.match(run(['login'], { CENTRESUITE_USERNAME: '' }).stderr, /Set CENTRESUITE_USERNAME/);
  const state = mkdtempSync(join(tmpdir(), 'centresuite-'));
  try {
    assert.match(run(['code', '12345678'], { CENTRESUITE_STATE: state }).stderr, /No login is waiting/);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test('no session: commands ask for login', () => {
  for (const args of [['accounts'], ['transactions']]) {
    const r = run(args, { CENTRESUITE_SESSION: '' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /centresuite\.mjs login/);
  }
});

test('CLI accounts: each once, with figures', { skip }, () => {
  const { count, accounts } = json(run(['accounts']));
  assert.ok(count > 0);
  assert.equal(count, accounts.length);
  assert.equal(new Set(accounts.map(a => a.number)).size, count, 'an account listed twice');
  for (const a of accounts) {
    assert.match(a.last4, /^\d{4}$/);
    assert.ok(a.number.endsWith(a.last4));
    for (const k of ['balance', 'available', 'limit']) assert.equal(typeof a[k], 'number', `${a.last4} ${k}`);
    if (a.lastStatement) assert.match(a.lastStatement.date, ISO);
  }
});

test('CLI transactions: current cycle, each once, totals add up', { skip }, () => {
  const o = json(run(['transactions']));
  assert.deepEqual(o.cycles, ['current']);
  assert.equal(o.count, o.transactions.length);
  const refs = o.transactions.map(t => t.reference).filter(Boolean);
  assert.equal(new Set(refs).size, refs.length, 'a transaction listed twice');
  for (const [k, t] of o.transactions.entries()) {
    assert.match(t.posted, ISO);
    if (k) assert.ok(o.transactions[k - 1].posted >= t.posted, 'not newest first');
    assert.ok(['charge', 'credit', 'payment'].includes(t.kind), t.kind);
    assert.equal(typeof t.amount, 'number');
    assert.equal(t.kind === 'charge', t.amount >= 0, `${t.kind} ${t.amount}`);
    assert.equal(t.statement, null);
    assert.match(t.card, /^\d{4}$/);
  }
  for (const kind of ['charge', 'credit', 'payment']) {
    assert.equal(o.totals[`${kind}s`], sum(o.transactions.filter(t => t.kind === kind)), kind);
  }
});

test('CLI transactions: a window keeps rows posted in it; --card keeps that card', { skip }, () => {
  const { accounts } = json(run(['accounts']));
  const last = accounts.map(a => a.lastStatement?.date).filter(Boolean).sort().at(-1);
  if (!last) return;
  const from = new Date(Date.parse(last) - 45 * 864e5).toISOString().slice(0, 10);
  const o = json(run(['transactions', from, last]));
  assert.ok(o.cycles.includes(last), o.cycles.join(' '));
  for (const t of o.transactions) assert.ok(t.posted >= from && t.posted <= last, t.posted);
  const charge = o.transactions.find(t => t.kind === 'charge' && t.card !== t.account);
  if (!charge) return;
  const one = json(run(['transactions', from, last, '--card', charge.card]));
  assert.ok(one.accountsRead >= 1);
  assert.ok(one.transactions.length > 0);
  for (const t of one.transactions) assert.ok(t.card === charge.card || t.account === charge.card, `${t.card}/${t.account}`);
  assert.ok(one.transactions.some(t => t.reference === charge.reference));
});
