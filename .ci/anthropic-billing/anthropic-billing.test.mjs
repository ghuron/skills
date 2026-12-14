/**
 * Integration tests for anthropic-billing.mjs
 * Run: node --test anthropic-billing.test.mjs   (reads the sessions from anthropic-billing/.env)
 *
 * Asserts the shape of every reading command's output against the live account, and that the
 * numbers agree with each other, so a change at Anthropic fails loudly instead of returning wrong
 * data. `login` isn't tested: it needs a person at a browser window. Without a live session the
 * live tests skip; `members` also skips without a claude.ai session.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const DIR = dirname(fileURLToPath(import.meta.url));
const CLI = join(DIR, '../../anthropic-billing/scripts/anthropic-billing.mjs');
const { sessions, dateWindow, orgs } = await import(CLI);

let s = null, skip = false;
try {
  s = sessions();
  await orgs(s);
} catch (e) {
  if (!/No session|session has expired/.test(e.message)) throw e;
  skip = e.message.startsWith('No session') ? 'no session' : 'session expired';
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const NO_SESSIONS = { ANTHROPIC_BILLING_CONSOLE_SESSION: '', ANTHROPIC_BILLING_CLAUDE_SESSION: '' };
const run = (args, env = {}) => spawnSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env } });
const json = r => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const daysAgo = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

test('no session: commands ask for login', () => {
  for (const args of [['orgs'], ['invoices'], ['pdf', 'X-0001'], ['members']]) {
    const r = run(args, NO_SESSIONS);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /anthropic-billing\.mjs login/);
  }
});

test('an invalid session is reported as expired, naming its site', () => {
  const r = run(['invoices'], { ...NO_SESSIONS, ANTHROPIC_BILLING_CONSOLE_SESSION: 'sk-ant-sid02-not-a-session' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Console session has expired: run `node scripts\/anthropic-billing\.mjs login console`/);
});

test('bad dates and arguments fail before anything is fetched', () => {
  const r = run(['invoices', '2026-02-30'], NO_SESSIONS);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /YYYY-MM-DD/);
  assert.throws(() => dateWindow('2026-05-02', '2026-05-01'), /empty/);
  assert.deepEqual(dateWindow(), { from: null, to: null });
  for (const args of [['orgs', '--org', 'x'], ['login', 'other'], ['invoices', '--org'], ['members', 'x'], ['nothing']]) {
    assert.match(run(args, NO_SESSIONS).stderr, /^Usage:/, args.join(' '));
  }
});

test('CLI orgs: each organization once, with its kind and role', { skip }, () => {
  const { orgs: list } = json(run(['orgs']));
  assert.ok(list.length > 0);
  assert.equal(new Set(list.map(o => o.id)).size, list.length, 'an organization listed twice');
  for (const o of list) {
    assert.match(o.id, /^[0-9a-f-]{36}$/);
    assert.ok(['console', 'claude', null].includes(o.kind), o.kind);
    assert.equal(typeof o.readable, 'boolean');
    if (!o.readable) continue;
    if (o.credits) {
      assert.equal(typeof o.credits.balance, 'number');
      if (o.credits.autoReload) assert.ok(o.credits.autoReload.topUpTo >= o.credits.autoReload.below);
    }
    if (o.nextInvoice) {
      assert.match(o.nextInvoice.date, ISO);
      const lines = o.nextInvoice.lines.reduce((t, l) => t + l.amount, 0);
      assert.ok(Math.abs(lines - o.nextInvoice.amount) < 0.005, `next invoice ${o.nextInvoice.amount} vs its lines ${lines}`);
    }
  }
});

test('CLI invoices: newest first, in the window, paid total adds up', { skip }, () => {
  const all = json(run(['invoices']));
  assert.equal(all.from, null);
  assert.equal(all.count, all.invoices.length);
  const numbers = all.invoices.map(i => i.number).filter(Boolean);
  assert.equal(new Set(numbers).size, numbers.length, 'an invoice listed twice');
  for (const [k, i] of all.invoices.entries()) {
    assert.match(i.date, ISO);
    if (k) assert.ok(all.invoices[k - 1].date >= i.date, 'not newest first');
    assert.equal(typeof i.amount, 'number');
    assert.match(i.currency, /^[A-Z]{3}$/);
    assert.ok(i.status, 'no status');
    assert.equal(i.pdfUrl, undefined, 'a Stripe link was printed');
    if (i.number) assert.match(i.number, /^[A-Z0-9]+-\d{4}$/);
  }
  for (const [cur, sum] of Object.entries(all.paid)) {
    const want = all.invoices.filter(i => i.status === 'paid' && i.currency === cur).reduce((t, i) => t + i.amount, 0);
    assert.ok(Math.abs(sum - want) < 0.005, `${cur}: ${sum} vs ${want}`);
  }
  if (!all.invoices.length) return;
  // A window around the newest invoice keeps it and nothing outside.
  const day = all.invoices[0].date;
  const w = json(run(['invoices', day, day]));
  assert.ok(w.invoices.length > 0);
  for (const i of w.invoices) assert.equal(i.date, day);
  const org = all.invoices[0].orgId;
  for (const i of json(run(['invoices', daysAgo(400), '--org', org])).invoices) assert.equal(i.orgId, org);
});

test('CLI pdf: saves an invoice PDF', { skip }, t => {
  const inv = json(run(['invoices'])).invoices.find(i => i.number && i.status === 'paid');
  if (!inv) return t.skip('no paid invoice');
  const dir = mkdtempSync(join(tmpdir(), 'anthropic-billing-'));
  try {
    const file = join(dir, 'invoice.pdf');
    const r = json(run(['pdf', inv.number, file]));
    assert.equal(r.number, inv.number);
    assert.equal(r.savedTo, file);
    const data = readFileSync(file);
    assert.equal(data.subarray(0, 5).toString(), '%PDF-');
    assert.equal(data.length, r.bytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(run(['pdf', 'NONE-0000']).stderr, /No invoice NONE-0000/);
});

test('CLI members: every member once, seats add up, oldest first', { skip: skip || (!s?.claude && 'no claude.ai session') }, () => {
  const r = json(run(['members']));
  for (const o of r.orgs) {
    assert.match(o.orgId, /^[0-9a-f-]{36}$/);
    assert.equal(o.count, o.members.length);
    if (o.total !== undefined) assert.fail(`the member list holds ${o.count} of ${o.total} members`);
    assert.equal(Object.values(o.seats).reduce((t, n) => t + n, 0), o.count, 'seats do not add up');
    assert.equal(new Set(o.members.map(m => m.id)).size, o.count, 'a member listed twice');
    for (const [k, m] of o.members.entries()) {
      assert.match(m.id, /^[0-9a-f-]{36}$/);
      assert.ok(m.role && m.seat, 'no role or seat');
      assert.ok(!isNaN(Date.parse(m.joined)) && !isNaN(Date.parse(m.updated)), 'joined or updated is not a time');
      if (k) assert.ok(o.members[k - 1].joined <= m.joined, 'not oldest first');
    }
  }
  if (!r.orgs.length) return;
  const one = json(run(['members', '--org', r.orgs[0].orgId]));
  assert.deepEqual(one.orgs.map(o => o.orgId), [r.orgs[0].orgId]);
});
