/**
 * Tests for gmail.mjs
 * Run: node --test gmail.test.mjs   (live tests read GMAIL_CLIENT_ID, _SECRET and _REFRESH_TOKEN from gmail/.env)
 *
 * Offline: charsets, encoded words, HTML to text, quote trimming, choosing a message's body and
 * attachments, and the commands against made-up API answers. Live, when signed in: the shape of
 * every command's output against the real mailbox. The live assertions carry fixed messages and
 * never print mail, so a failing run's log holds no mail content.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { tmpdir } from 'os';

const DIR = dirname(fileURLToPath(import.meta.url));
const CLI = join(DIR, '../../gmail/scripts/gmail.mjs');
const {
  decodeBytes, decodeWords, decodeEntities, htmlToText, cleanText, trimQuoted, walk, partText, checkId, safeName,
  consentUrl, parseCli, search, FORWARD_SUBJECT, message, thread, saveAttachments, labels, profile, accessToken, client,
} = await import(CLI);

const cli = (args, env = {}) => spawnSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env } });
const b64 = s => Buffer.from(s).toString('base64url');

// ---------------------------------------------------------------------------
// Offline, made-up data
// ---------------------------------------------------------------------------

test('decodeBytes: UTF-8 when valid, else the label, else Windows-1252', () => {
  assert.equal(decodeBytes(Buffer.from('Café ✓'), 'utf-8'), 'Café ✓');
  assert.equal(decodeBytes(Buffer.from('Café'), 'iso-8859-1'), 'Café', 'mislabelled UTF-8 is still UTF-8');
  assert.equal(decodeBytes(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), 'windows-1251'), 'Привет');
  assert.equal(decodeBytes(Buffer.from([0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4]), '"KOI8-R"'), 'Привет');
  assert.equal(decodeBytes(Buffer.from([0x43, 0x61, 0x66, 0xe9])), 'Café', 'no label: Windows-1252');
  assert.equal(decodeBytes(Buffer.from([0x43, 0x61, 0x66, 0xe9]), 'x-unknown'), 'Café');
  assert.equal(decodeBytes(Buffer.from([0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c, 0x1b, 0x28, 0x42]), 'iso-2022-jp'), '日本');
});

test('decodeWords: B and Q words, joined across a split character, plain text kept', () => {
  assert.equal(decodeWords('=?UTF-8?B?0J/RgNC40LLQtdGC?= world'), 'Привет world');
  assert.equal(decodeWords('=?iso-8859-1?Q?Caf=E9_au_lait?='), 'Café au lait');
  // "é" split over two encoded words: its two bytes must be joined before decoding
  assert.equal(decodeWords('=?utf-8?B?Q2Fmw6k=?= =?utf-8?Q?=C3=A9t=C3?= =?utf-8?Q?=A9?='), 'Caféété');
  assert.equal(decodeWords('"=?utf-8?Q?Jos=C3=A9?=" <jose@example.com>'), '"José" <jose@example.com>');
  assert.equal(decodeWords('Re: =?utf-8?b?w6k=?= and =?utf-8?b?w6k=?='), 'Re: é and é', 'space between non-adjacent words stays');
  assert.equal(decodeWords('no words here'), 'no words here');
});

test('decodeEntities: named, numeric, unknown left alone', () => {
  assert.equal(decodeEntities('Tom &amp; Jerry &lt;3 &eacute;&euml;&nbsp;&euro;5 &#8212; &#x41; &bogus; &#xD800;'), 'Tom & Jerry <3 éë\u00a0€5 — A &bogus; &#xD800;');
});

test('htmlToText: styles out, blocks as lines, links with addresses, quotes as ">"', () => {
  const html = `<html><head><title>x</title><style>p { color: red }</style></head><body>
    <div style="display:none">&zwnj;&nbsp;&zwnj;&nbsp;\u034f </div>
    <p>Hello&nbsp;<b>Jane</b>,</p><p>Your order <a href="https://shop.example.com/o?id=1&amp;x=2">#123</a> shipped.<br>Track it:
    <a href="https://track.example.com/abc">https://track.example.com/abc</a></p>
    <a href="https://shop.example.com"><img src="logo.png" alt="Logo"></a>
    <ul><li>One</li><li>Two</li></ul>
    <table><tr><td>Total</td><td>€ 12,50</td></tr></table>
    <a href="mailto:help@example.com">help@example.com</a>
    <!-- a comment -->
    <div class="gmail_quote">On Mon, Jane wrote:<blockquote>Earlier <blockquote>older</blockquote></blockquote></div>
    <script>alert(1)</script></body></html>`;
  assert.equal(htmlToText(html), [
    'Hello Jane,',
    '',
    'Your order #123 (https://shop.example.com/o?id=1&x=2) shipped.',
    'Track it: https://track.example.com/abc',
    '',
    '• One',
    '• Two',
    '',
    'Total € 12,50',
    '',
    'help@example.com',
    'On Mon, Jane wrote:',
    '',
    '> Earlier',
    '',
    '>> older',
  ].join('\n'));
  assert.equal(htmlToText('<style>unterminated { x'), '', 'a style cut off by a partial body is dropped');
});

test('cleanText: line ends, padding characters, blank runs', () => {
  assert.equal(cleanText('\ufeffHi\r\n\r\n\r\n\r\nthere  \r\nsoft\u00adhyphen\n'), 'Hi\n\nthere\nsofthyphen');
});

test('trimQuoted: the quoted tail of a reply goes, other text stays', () => {
  const reply = 'Sounds good, see you then.\n\nOn Mon, Dec 1, 2026 at 10:00 AM Jane Roe <jane@example.com> wrote:\n> Shall we meet at 3?\n>\n> Jane';
  assert.deepEqual(trimQuoted(reply), { text: 'Sounds good, see you then.', trimmed: true });

  const wrapped = 'Yes.\n\nOn Mon, Dec 1, 2026 at 10:00 AM Jane Roe <jane@example.com>\nwrote:\n\n> Shall we?';
  assert.deepEqual(trimQuoted(wrapped), { text: 'Yes.', trimmed: true });

  const short = 'Sounds good\nJane wrote:\n> Shall we?';
  assert.deepEqual(trimQuoted(short), { text: 'Sounds good', trimmed: true }, 'the reply line above a short attribution stays');

  const outlook = 'Thanks, done.\n\n________________________________\nFrom: Jane Roe <jane@example.com>\nSent: Monday, December 1, 2026 10:00\nTo: Alex\nSubject: RE: plan\n\nOlder text';
  assert.deepEqual(trimQuoted(outlook), { text: 'Thanks, done.', trimmed: true });

  const dutch = 'Prima.\n\nVan: Jan <jan@example.com>\nVerzonden: maandag 1 december 2026 10:00\nAan: Alex\nOnderwerp: plan\n\nOud';
  assert.deepEqual(trimQuoted(dutch), { text: 'Prima.', trimmed: true });

  const forward = 'FYI\n\n---------- Forwarded message ---------\nFrom: Jane Roe <jane@example.com>\nDate: Mon, Dec 1, 2026\nSubject: plan\nTo: Alex\n\nThe plan';
  assert.deepEqual(trimQuoted(forward), { text: forward, trimmed: false });

  const fwdOfOutlookFw = 'See below\n\n---------- Forwarded message ---------\nFrom: Jane <jane@example.com>\nDate: Mon, 9 Mar 2026\nSubject: FW: list\n\n'
    + 'Notes\n\n------------------------------\n*Van:* Shop <shop@example.com>\n*Verzonden:* maandag 9 maart 2026 08:30\n*Onderwerp:* list\n\nThe list';
  assert.deepEqual(trimQuoted(fwdOfOutlookFw), { text: fwdOfOutlookFw, trimmed: false }, 'headers inside a forward stay');

  const lookingForward = 'Looking forward to it.\n\nFrom: Jane <jane@example.com>\nSent: Monday\nSubject: RE: plan\n\nOlder';
  assert.deepEqual(trimQuoted(lookingForward).text, 'Looking forward to it.', '"forward" in the reply itself is no forward marker');

  for (const subject of ['FW: list', 'Fwd: FW: list', 'WG: Liste', 'Doorst: lijst', 'Пересл: список']) assert.ok(FORWARD_SUBJECT.test(subject), subject);
  for (const subject of ['RE: FW: list', 'Forward planning', 'Fwd list']) assert.ok(!FORWARD_SUBJECT.test(subject), subject);

  const interleaved = '> Question one?\nAnswer one.\n> Question two?\nAnswer two.';
  assert.deepEqual(trimQuoted(interleaved), { text: interleaved, trimmed: false });

  const allQuote = '> only a quote\n> here';
  assert.deepEqual(trimQuoted(allQuote), { text: allQuote, trimmed: false });
});

// A message's MIME tree as the Gmail API gives it (format=full).
const part = (mimeType, extra = {}) => ({ partId: extra.partId ?? '0', mimeType, filename: '', headers: [], body: { size: 0 }, ...extra });
const text = (mimeType, s, headers = []) => part(mimeType, { headers: [{ name: 'Content-Type', value: `${mimeType}; charset="UTF-8"` }, ...headers], body: { size: Buffer.byteLength(s), data: b64(s) } });
const file = (mimeType, filename, headers = [], attachmentId = `att-${filename}`) => part(mimeType, { filename, headers, body: { size: 1000, attachmentId } });

const TREE = part('multipart/mixed', { parts: [
  part('multipart/alternative', { parts: [
    text('text/plain', 'Plain body'),
    part('multipart/related', { parts: [
      text('text/html', '<p>HTML <b>body</b></p>'),
      file('image/png', 'logo.png', [{ name: 'Content-ID', value: '<logo>' }, { name: 'Content-Disposition', value: 'inline; filename="logo.png"' }]),
    ] }),
  ] }),
  file('application/pdf', 'invoice.pdf', [{ name: 'Content-Disposition', value: 'attachment; filename="invoice.pdf"' }]),
  file('application/pdf', 'scan.pdf', [{ name: 'Content-Disposition', value: 'inline; filename="scan.pdf"' }]),
  file('message/rfc822', ''),
  part('text/plain', { headers: [], body: { size: 0 } }), // empty: not listed
] });

test('walk: the preferred alternative is the body; attachments from every branch, numbered alike', () => {
  const plain = walk(TREE);
  assert.deepEqual(plain.bodies.map(b => [b.type, b.charset]), [['text/plain', 'UTF-8']]);
  const html = walk(TREE, 'text/html');
  assert.deepEqual(html.bodies.map(b => b.type), ['text/html']);
  const names = a => a.attachments.map(x => [x.name, x.type, x.inline]);
  assert.deepEqual(names(plain), [
    ['logo.png', 'image/png', true],
    ['invoice.pdf', 'application/pdf', false],
    ['scan.pdf', 'application/pdf', false],
    ['message.eml', 'message/rfc822', false],
  ]);
  assert.deepEqual(names(html), names(plain));
  // A text part with a file name, or marked attachment, is an attachment, not body
  const mixed = walk(part('multipart/mixed', { parts: [
    text('text/plain', 'Body one'),
    file('text/plain', 'notes.txt'),
    text('text/html', '<p>Body two</p>'),
    text('text/plain', 'csv', [{ name: 'Content-Disposition', value: 'attachment' }]),
  ] }));
  assert.deepEqual(mixed.bodies.map(b => b.type), ['text/plain', 'text/html']);
  assert.deepEqual(mixed.attachments.map(a => a.name), ['notes.txt', 'attachment.txt']);
  // A message that is a single part
  assert.equal(walk(text('text/html', '<p>x</p>')).bodies.length, 1);
});

test('partText: charset from the part, else the HTML meta tag', () => {
  assert.equal(partText(Buffer.from([0x50, 0xf0, 0xe8]), { type: 'text/plain', charset: 'windows-1251' }), 'Pри');
  const html = Buffer.concat([Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=windows-1251"><p>'), Buffer.from([0xcf, 0xf0, 0xe8]), Buffer.from('</p>')]);
  assert.equal(partText(html, { type: 'text/html', charset: null }), 'При');
});

test('ids, file names, CLI words and the consent link', () => {
  assert.equal(checkId('18C2F00D0A1B2C3D'), '18c2f00d0a1b2c3d');
  assert.throws(() => checkId('FMfcgzQXJWDsKjgv'), /Not a Gmail message or thread id/);
  assert.throws(() => checkId('../labels'), /Not a Gmail/);
  assert.equal(safeName('../../etc/passwd'), '__.._etc_passwd');
  assert.equal(safeName('in:voice?.pdf'), 'in_voice_.pdf');
  assert.equal(safeName('.hidden'), '_hidden');
  assert.equal(safeName(`${'x'.repeat(200)}.pdf`).length, 120);
  assert.ok(safeName(`${'x'.repeat(200)}.pdf`).endsWith('.pdf'));

  assert.deepEqual(parseCli(['search', '-in:inbox', 'from:a@example.com', '--max', '5']), { flags: { max: '5' }, args: ['search', '-in:inbox', 'from:a@example.com'] });
  assert.deepEqual(parseCli(['thread', 'abc123', '--full', '--html']), { flags: { full: true, html: true }, args: ['thread', 'abc123'] });
  assert.deepEqual(parseCli(['search', '--max=3', '--', '--literal']), { flags: { max: '3' }, args: ['search', '--literal'] });
  assert.throws(() => parseCli(['search', '--bogus']), /Unknown option/);
  assert.throws(() => parseCli(['search', '--max']), /needs a value/);

  const url = new URL(consentUrl({ clientId: 'cid', redirectUri: 'http://127.0.0.1:5555', verifier: 'v'.repeat(64), state: 's1', user: 'someone@example.com' }));
  const p = Object.fromEntries(url.searchParams);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual(p, {
    client_id: 'cid', redirect_uri: 'http://127.0.0.1:5555', response_type: 'code', scope: 'https://www.googleapis.com/auth/gmail.readonly',
    access_type: 'offline', prompt: 'consent', code_challenge: 'w1TpKUdYE9hUAcNSeeSRFioHDxfUxuHho_JHAfZ_vDM', code_challenge_method: 'S256',
    state: 's1', login_hint: 'someone@example.com',
  });
  assert.equal(new URL(consentUrl({ clientId: 'c', redirectUri: 'r', verifier: 'v', state: 's' })).searchParams.get('prompt'), 'select_account consent');
});

/** A fake get answering from `routes` ([regex, fn(match, params)]) and recording each call. */
function fake(routes) {
  const calls = [];
  const get = async (path, params = {}) => {
    calls.push({ path, params });
    for (const [re, fn] of routes) {
      const m = re.exec(path);
      if (m) return fn(m, params);
    }
    throw Object.assign(new Error(`Gmail ${path}: HTTP 404 Not Found`), { status: 404 });
  };
  return { get, calls };
}

const header = (name, value) => ({ name, value });
const MSG = (id, extra = {}) => ({
  id, threadId: 'aaa111', labelIds: ['INBOX', 'UNREAD', 'Label_7', 'CATEGORY_UPDATES'], snippet: 'It&#39;s here &amp; ready',
  internalDate: '1764583200000', // 2025-12-01T10:00:00Z
  payload: { ...TREE, headers: [
    header('From', '=?utf-8?Q?Jos=C3=A9?= <jose@example.com>'), header('To', 'alex@example.com'), header('Subject', 'Order 1'),
    header('Reply-To', 'support@example.com'), header('Content-Type', 'multipart/mixed; boundary=x'),
  ] },
  ...extra,
});
const LABELS = { labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'Label_7', name: 'Receipts', type: 'user' }, { id: 'UNREAD', name: 'UNREAD', type: 'system' }] };

test('search: query, spam and trash only when asked, summaries in order, deleted ones skipped', async () => {
  const { get, calls } = fake([
    [/^\/messages$/, () => ({ messages: [{ id: 'bbb222' }, { id: 'gone99' }, { id: 'aaa111' }], nextPageToken: 'tok2', resultSizeEstimate: 41 })],
    [/^\/messages\/(aaa111|bbb222)$/, m => MSG(m[1])],
    [/^\/labels$/, () => LABELS],
  ]);
  const r = await search(get, '  from:jose@example.com  ', { max: 3 });
  assert.deepEqual(calls[0], { path: '/messages', params: { q: 'from:jose@example.com', maxResults: 3, pageToken: undefined, includeSpamTrash: undefined } });
  assert.deepEqual(calls[1].params, { format: 'metadata', metadataHeaders: ['From', 'To', 'Cc', 'Subject'] });
  assert.deepEqual([r.query, r.count, r.estimate, r.next], ['from:jose@example.com', 2, 41, 'tok2']);
  assert.deepEqual(r.messages.map(m => m.id), ['bbb222', 'aaa111']);
  assert.deepEqual(r.messages[0], {
    id: 'bbb222', threadId: 'aaa111', date: '2025-12-01T10:00:00Z', from: 'José <jose@example.com>', to: 'alex@example.com', cc: null,
    subject: 'Order 1', labels: ['INBOX', 'Receipts', 'CATEGORY_UPDATES'], unread: true, snippet: "It's here & ready",
  });

  for (const [q, spamTrash] of [['in:trash invoice', true], ['(in:spam OR in:inbox)', true], ['in:anywhere x', true], ['-in:trash x', undefined], ['', undefined]]) {
    const f = fake([[/^\/messages$/, () => ({ resultSizeEstimate: 0 })]]);
    const res = await search(f.get, q);
    assert.equal(f.calls[0].params.includeSpamTrash, spamTrash, q);
    assert.equal(res.count, 0);
    if (!q) assert.equal(res.query, 'in:inbox');
  }
});

test('message: headers, attachments, the plain body or with --html the HTML one; unknown id explained', async () => {
  const { get } = fake([[/^\/messages\/aaa111$/, () => MSG('aaa111')], [/^\/labels$/, () => LABELS]]);
  const r = await message(get, 'aaa111');
  assert.deepEqual({ ...r, account: undefined }, {
    account: undefined, id: 'aaa111', threadId: 'aaa111', date: '2025-12-01T10:00:00Z', from: 'José <jose@example.com>', replyTo: 'support@example.com',
    to: 'alex@example.com', cc: null, bcc: null, subject: 'Order 1', labels: ['INBOX', 'Receipts', 'CATEGORY_UPDATES'], unread: true,
    attachments: [
      { n: 1, name: 'logo.png', type: 'image/png', size: 1000, inline: true },
      { n: 2, name: 'invoice.pdf', type: 'application/pdf', size: 1000 },
      { n: 3, name: 'scan.pdf', type: 'application/pdf', size: 1000 },
      { n: 4, name: 'message.eml', type: 'message/rfc822', size: 1000 },
    ],
    body: 'Plain body',
  });
  assert.equal((await message(get, 'aaa111', { html: true })).body, 'HTML body');
  await assert.rejects(message(get, 'ccc333'), /No message ccc333/);
});

test('thread: oldest first, quoted tails cut unless full, a message id finds its thread', async () => {
  const reply = MSG('bbb222', { payload: { mimeType: 'text/plain', headers: [header('Subject', 'Re: Order 1')], body: { size: 9, data: b64('Thanks!\n\nOn Mon, Jane wrote:\n> Plain body') } } });
  const { get, calls } = fake([
    [/^\/threads\/aaa111$/, () => ({ id: 'aaa111', messages: [MSG('aaa111'), reply] })],
    [/^\/messages\/bbb222$/, () => ({ id: 'bbb222', threadId: 'aaa111' })],
    [/^\/labels$/, () => LABELS],
  ]);
  const t = await thread(get, 'aaa111');
  assert.deepEqual([t.id, t.subject, t.count], ['aaa111', 'Order 1', 2]);
  assert.deepEqual(t.messages.map(m => [m.id, m.body, m.quoteTrimmed]), [['aaa111', 'Plain body', undefined], ['bbb222', 'Thanks!', true]]);
  assert.equal((await thread(get, 'aaa111', { full: true })).messages[1].body, 'Thanks!\n\nOn Mon, Jane wrote:\n> Plain body');
  const fwd = MSG('ccc333', { payload: { mimeType: 'text/plain', headers: [header('Subject', 'FW: Order 1')], body: { size: 9, data: b64('Doc\n\nFrom: Shop <shop@example.com>\nSent: Monday\nSubject: Order 1\n\nThe order') } } });
  const f = fake([[/^\/threads\/aaa111$/, () => ({ id: 'aaa111', messages: [MSG('aaa111'), fwd] })], [/^\/labels$/, () => LABELS]]);
  assert.deepEqual((await thread(f.get, 'aaa111')).messages[1].body, 'Doc\n\nFrom: Shop <shop@example.com>\nSent: Monday\nSubject: Order 1\n\nThe order', 'a forward keeps what it forwards');
  calls.length = 0;
  assert.equal((await thread(get, 'bbb222')).id, 'aaa111');
  assert.deepEqual(calls.slice(0, 3).map(c => [c.path, c.params.format]), [['/threads/bbb222', 'full'], ['/messages/bbb222', 'minimal'], ['/threads/aaa111', 'full']]);
  await assert.rejects(thread(get, 'ddd444'), /No thread or message ddd444/);
});

test('saveAttachments: all but inline images, or the numbers asked for, as <id>-<n>-<name>', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-test-'));
  try {
    const { get, calls } = fake([
      [/^\/messages\/aaa111$/, () => MSG('aaa111')],
      [/^\/messages\/aaa111\/attachments\/(.+)$/, m => ({ size: 3, data: b64(`bytes of ${decodeURIComponent(m[1])}`) })],
    ]);
    const r = await saveAttachments(get, 'aaa111', dir);
    assert.deepEqual(r.files.map(f => [f.n, f.name, f.bytes]), [[2, 'invoice.pdf', 24], [3, 'scan.pdf', 21], [4, 'message.eml', 13]]);
    assert.equal(r.skippedInline, 1);
    assert.equal(readFileSync(join(dir, 'aaa111-2-invoice.pdf'), 'utf8'), 'bytes of att-invoice.pdf');
    assert.ok(calls.some(c => c.path === '/messages/aaa111/attachments/att-invoice.pdf'));

    const one = await saveAttachments(get, 'aaa111', dir, [1]);
    assert.deepEqual(one.files.map(f => f.file), [join(dir, 'aaa111-1-logo.png')]);
    assert.ok(!('skippedInline' in one));
    await assert.rejects(saveAttachments(get, 'aaa111', dir, [9]), /has 4 attachment\(s\), so no number 9/);
    assert.deepEqual(readdirSync(dir).sort(), ['aaa111-1-logo.png', 'aaa111-2-invoice.pdf', 'aaa111-3-scan.pdf', 'aaa111-4-message.eml']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('labels and profile', async () => {
  const { get } = fake([
    [/^\/labels$/, () => LABELS],
    [/^\/labels\/(.+)$/, m => ({ ...LABELS.labels.find(l => l.id === m[1]), messagesTotal: 10, messagesUnread: 2 })],
    [/^\/profile$/, () => ({ emailAddress: 'someone@example.com', messagesTotal: 500, threadsTotal: 300 })],
  ]);
  const l = await labels(get);
  assert.deepEqual(l.labels.map(x => [x.name, x.type, x.messages, x.unread]), [['INBOX', 'system', 10, 2], ['UNREAD', 'system', 10, 2], ['Receipts', 'user', 10, 2]]);
  assert.deepEqual(await profile(get), { account: 'someone@example.com', messages: 500, threads: 300 });
});

test('CLI: usage, argument checks before signing in, missing credentials', () => {
  const none = { GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'secret', GMAIL_REFRESH_TOKEN: '' };
  for (const args of [[], ['nope'], ['message'], ['labels', 'x'], ['message', 'abc123', '--full'], ['search', '--bogus']]) {
    const r = cli(args, none);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /^Usage:/, args.join(' '));
  }
  assert.match(cli(['message', 'not-an-id'], none).stderr, /Not a Gmail message or thread id/);
  assert.match(cli(['search', 'x', '--max', '0'], none).stderr, /--max is a whole number/);
  assert.match(cli(['attachments', 'abc123', '--only', 'two'], none).stderr, /--only takes attachment numbers/);
  assert.match(cli(['profile'], none).stderr, /Not signed in yet/);
  assert.match(cli(['profile'], { GMAIL_CLIENT_ID: '', GMAIL_CLIENT_SECRET: '' }).stderr, /Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET/);
});

test('CLI auth: a pasted address must match the waiting sign-in', () => {
  const state = mkdtempSync(join(tmpdir(), 'gmail-state-'));
  const env = { GMAIL_STATE: state, GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'secret' };
  try {
    assert.match(cli(['auth', 'not a url'], env).stderr, /whole address the browser ended on/);
    assert.match(cli(['auth', 'http://127.0.0.1:5555/?state=s&code=c'], env).stderr, /No sign-in is waiting/);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'auth.json'), JSON.stringify({ verifier: 'v', state: 'right', redirectUri: 'http://127.0.0.1:5555' }));
    assert.match(cli(['auth', 'http://127.0.0.1:5555/?state=wrong&code=c'], env).stderr, /belongs to another sign-in/);
    assert.match(cli(['auth', 'http://127.0.0.1:5555/?error=access_denied&state=right'], env).stderr, /cancelled in the browser/);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Live, against the signed-in mailbox (skipped when not signed in)
// ---------------------------------------------------------------------------

let get = null, skip = false;
try {
  get = client(await accessToken());
} catch (e) {
  if (!/Not signed in|Set GMAIL_CLIENT_ID/.test(e.message)) throw e;
  skip = 'not signed in';
}

const HEX = /^[0-9a-f]{6,24}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const isHead = m => HEX.test(m.id) && HEX.test(m.threadId) && ISO.test(m.date) && Array.isArray(m.labels)
  && typeof m.unread === 'boolean' && ['from', 'to', 'cc', 'subject'].every(k => m[k] === null || typeof m[k] === 'string')
  && !m.labels.some(l => l.startsWith('Label_') || l === 'UNREAD');

test('live: profile and labels', { skip }, async () => {
  const p = await profile(get);
  assert.ok(/@/.test(p.account) && Number.isInteger(p.messages) && Number.isInteger(p.threads), 'profile has an address and totals');
  const l = await labels(get);
  assert.ok(l.labels.some(x => x.id === 'INBOX' && x.type === 'system'), 'labels include INBOX');
  assert.ok(l.labels.every(x => typeof x.name === 'string' && Number.isInteger(x.messages) && Number.isInteger(x.unread)), 'labels have names and counts');
});

test('live: search, message, thread', { skip }, async () => {
  const r = await search(get, 'in:anywhere', { max: 5 });
  assert.ok(r.count > 0 && r.count <= 5, 'search finds up to 5 messages');
  assert.ok(r.messages.every(m => isHead(m) && typeof m.snippet === 'string'), 'search results have the summary fields');
  assert.ok(r.messages.every((m, i) => i === 0 || m.date <= r.messages[i - 1].date), 'search results are newest first');
  assert.ok(r.next === null || typeof r.next === 'string', 'next is a page token or null');
  if (r.next) {
    const p2 = await search(get, 'in:anywhere', { max: 5, page: r.next });
    assert.ok(p2.count > 0 && !p2.messages.some(m => r.messages.some(x => x.id === m.id)), 'page two holds other messages');
  }

  const m = await message(get, r.messages[0].id);
  assert.ok(isHead(m) && m.id === r.messages[0].id && typeof m.body === 'string', 'message has the summary fields and a body');
  assert.ok(m.attachments.every((a, i) => a.n === i + 1 && typeof a.name === 'string' && Number.isInteger(a.size)), 'attachments are numbered with names and sizes');

  const t = await thread(get, m.threadId);
  assert.ok(t.id === m.threadId && t.count === t.messages.length && t.messages.some(x => x.id === m.id), 'the thread holds the message');
  assert.ok(t.messages.every((x, i) => isHead(x) && (i === 0 || x.date >= t.messages[i - 1].date)), 'thread messages are oldest first');
});

test('live: attachments download', { skip }, async () => {
  const r = await search(get, 'has:attachment filename:pdf', { max: 1 });
  if (!r.count) return;
  const dir = mkdtempSync(join(tmpdir(), 'gmail-live-'));
  try {
    const saved = await saveAttachments(get, r.messages[0].id, dir);
    assert.ok(saved.files.length > 0 && saved.files.every(f => f.bytes > 0), 'attachments were saved with content');
    assert.ok(saved.files.some(f => f.type !== 'application/pdf' || readFileSync(f.file).subarray(0, 5).toString() === '%PDF-'), 'a PDF attachment starts like a PDF');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
