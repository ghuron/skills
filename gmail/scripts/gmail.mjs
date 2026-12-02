#!/usr/bin/env node
/**
 * Gmail CLI — searches and reads one Gmail mailbox through the Gmail API, read-only: messages by
 * Gmail search, a message or a whole thread as text, labels with counts, and attachment downloads.
 * Signs in with a Google OAuth client of type Desktop app (GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET) and
 * the refresh token `auth` saves (GMAIL_REFRESH_TOKEN). The token only grants the gmail.readonly
 * scope, so nothing here can change, send or delete mail.
 *
 * Usage: node scripts/gmail.mjs <command> [args]   (commands: see USAGE below)
 */

import { fileURLToPath } from 'url';
import { createHash, randomBytes } from 'crypto';
import { createServer } from 'http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { extname, join } from 'path';
import { setTimeout as sleep } from 'timers/promises';

// Credentials may also sit in a .env in the skill folder; variables already set win.
const OUTSIDE = new Set(Object.keys(process.env));
const ENV_FILE = new URL('../.env', import.meta.url);
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const CONSENT_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

// A sign-in waiting for Google's redirect. Outside the skill folder, so updating the skill keeps it.
const STATE = process.env.GMAIL_STATE || join(homedir(), '.gmail-skill');
const PENDING_FILE = join(STATE, 'auth.json');
const AUTH_MINUTES = 10;
const AUTH_HINT = 'run `node scripts/gmail.mjs auth`';
const AUTH_RUN = 'Run `node scripts/gmail.mjs auth`';
const MAX_BODY = 100_000;

const print = o => console.log(JSON.stringify(o, null, 2));
const account = () => process.env.GMAIL_USER || null;

// ---------------------------------------------------------------------------
// Gmail API v1 (developers.google.com/gmail/api), Authorization: Bearer <access token>
//
//   GET /messages?q=&maxResults=&pageToken=&includeSpamTrash=   {messages: [{id, threadId}],
//            nextPageToken, resultSizeEstimate}, newest first; q is Gmail search syntax. Like Gmail,
//            spam and trash are left out unless includeSpamTrash
//   GET /messages/{id}?format=metadata&metadataHeaders=From&...  labelIds, snippet, internalDate,
//            payload.headers (only those asked for)
//   GET /messages/{id}?format=full   payload: the MIME tree {partId, mimeType, filename, headers,
//            body: {size, data | attachmentId}, parts}. data is base64url, transfer encoding undone,
//            in the charset its Content-Type names; attachments (and very big parts) come by
//            attachmentId instead
//   GET /messages/{id}/attachments/{attachmentId}   {size, data}
//   GET /threads/{id}?format=full    {id, messages}, oldest first, trashed messages included
//   GET /labels                      every label, without counts; GET /labels/{id} has the counts
//   GET /profile                     {emailAddress, messagesTotal, threadsTotal}
//
// Ids are hex strings; a thread's id is its first message's id. An unknown id answers 404, a
// malformed one 400. Rate limits answer 429, or 403 with reason rateLimitExceeded. snippet is
// HTML-escaped. internalDate is when Gmail received the message, in epoch milliseconds.
//
// OAuth (developers.google.com/identity/protocols/oauth2/native-app): the consent page redirects
// to a loopback address (http://127.0.0.1:<any port>) with ?code&state; the code and the PKCE
// verifier buy a refresh token at the token endpoint. An access token lasts an hour, so every run
// trades the refresh token for a new one. While the OAuth app is in Testing, Google ends refresh
// tokens after 7 days; published (In production, unverified) they last until revoked.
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

function clientCredentials(env = process.env) {
  if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
    throw new Error('Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET, a Google OAuth client of type Desktop app (see Setup in SKILL.md).');
  }
  return { id: env.GMAIL_CLIENT_ID, secret: env.GMAIL_CLIENT_SECRET };
}

const REFRESH_REFUSED = 'Google refused GMAIL_REFRESH_TOKEN (invalid_grant): it was revoked, the Google password changed, '
  + 'it went unused for 6 months, or the OAuth app is still in Testing, where it lasts 7 days (publish the app). '
  + `Then ${AUTH_HINT} again.`;

/** POSTs a form to Google's token endpoint, explaining the errors the user can fix. */
async function tokenRequest(form) {
  const r = await http(TOKEN_URL, { method: 'POST', body: new URLSearchParams(form) });
  const body = await r.json().catch(() => null);
  if (r.ok && body?.access_token) return body;
  const err = body?.error ?? `HTTP ${r.status}`;
  if (err === 'invalid_grant') {
    throw new Error(form.grant_type === 'refresh_token' ? REFRESH_REFUSED
      : `Google refused the sign-in code (invalid_grant): it was used already or is too old. ${AUTH_RUN} again.`);
  }
  if (err === 'invalid_client' || err === 'unauthorized_client') {
    throw new Error(`Google refused GMAIL_CLIENT_ID or GMAIL_CLIENT_SECRET (${err}): copy both again from the Desktop app client in Google Cloud Console, APIs & Services, Credentials.`);
  }
  throw new Error(`Google's token endpoint: ${err}${body?.error_description ? ` (${body.error_description})` : ''}`);
}

async function revoke(token) {
  await http(REVOKE_URL, { method: 'POST', body: new URLSearchParams({ token }) }).catch(() => {});
}

/** A fresh access token from GMAIL_REFRESH_TOKEN. */
export async function accessToken(env = process.env) {
  const { id, secret } = clientCredentials(env);
  if (!env.GMAIL_REFRESH_TOKEN) throw new Error(`Not signed in yet (no GMAIL_REFRESH_TOKEN): ${AUTH_HINT} once.`);
  const t = await tokenRequest({ client_id: id, client_secret: secret, refresh_token: env.GMAIL_REFRESH_TOKEN, grant_type: 'refresh_token' });
  return t.access_token;
}

/** Returns get(path, params) for the Gmail API; array params repeat (metadataHeaders=A&metadataHeaders=B). */
export function client(token) {
  return async function get(path, params = {}) {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(params)) for (const x of [v].flat()) if (x != null) url.searchParams.append(k, x);
    for (let attempt = 1; ; attempt++) {
      const r = await http(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      const body = await r.json().catch(() => null);
      if (r.ok) return body;
      const reason = body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? '';
      if ((r.status === 429 || r.status >= 500 || /rateLimitExceeded/i.test(reason)) && attempt < 5) {
        await sleep(1000 * (Number(r.headers.get('retry-after')) || 2 ** attempt));
        continue;
      }
      const message = body?.error?.message ?? r.statusText;
      const text = r.status === 403 && /insufficient/i.test(`${reason} ${message}`)
        ? `Gmail refused ${path} (403): the sign-in doesn't include read access to Gmail. ${AUTH_RUN} again and allow it.`
        : `Gmail ${path}: HTTP ${r.status} ${message}`.trim();
      throw Object.assign(new Error(text), { status: r.status, reason });
    }
  };
}

/** Runs fn over items, at most n at a time, keeping their order. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

// ---------------------------------------------------------------------------
// Text: charsets, encoded words, HTML to text, quoted replies
// ---------------------------------------------------------------------------

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Bytes as text. Bytes that are valid UTF-8 are read as UTF-8 whatever the label says (senders
 * mislabel, and text in a legacy charset with any accented letter is almost never valid UTF-8);
 * otherwise the label's charset, or Windows-1252 for a missing or unknown one.
 */
export function decodeBytes(buf, charset) {
  const label = String(charset ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase();
  if (!/^(utf-?16|utf-?7|ucs-?2|unicode|iso-2022)/.test(label)) {
    try { return UTF8.decode(buf); } catch {}
  }
  try { return new TextDecoder(label || 'windows-1252').decode(buf); } catch { return new TextDecoder('windows-1252').decode(buf); }
}

const ENCODED_WORD = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;

/** Decodes RFC 2047 encoded words (=?utf-8?B?...?=); adjacent words in one charset are joined first. */
export function decodeWords(s) {
  let out = '', last = 0, run = null;
  const flush = () => { if (run) out += decodeBytes(Buffer.concat(run.bytes), run.charset); run = null; };
  for (const m of s.matchAll(ENCODED_WORD)) {
    const gap = s.slice(last, m.index);
    const charset = m[1].split('*')[0].toLowerCase();
    const bytes = m[2].toUpperCase() === 'B'
      ? Buffer.from(m[3], 'base64')
      : Buffer.from(m[3].replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    const adjacent = run && !gap.trim();
    if (adjacent && run.charset === charset) run.bytes.push(bytes);
    else {
      flush();
      if (!adjacent) out += gap;
      run = { charset, bytes: [bytes] };
    }
    last = m.index + m[0].length;
  }
  flush();
  return out + s.slice(last);
}

// Named entities beyond the five basic ones: U+00A0 to U+00FF in order, then common punctuation.
const LATIN1 = ('nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 '
  + 'acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig '
  + 'Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave '
  + 'Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave '
  + 'iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml').split(' ');
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  ...Object.fromEntries(LATIN1.map((n, i) => [n, String.fromCharCode(0xa0 + i)])),
  ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '\u200c', zwj: '\u200d', ndash: '–', mdash: '—', lsquo: '‘',
  rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', bull: '•', hellip: '…', prime: '′', lsaquo: '‹', rsaquo: '›',
  euro: '€', trade: '™', larr: '←', rarr: '→', uarr: '↑', darr: '↓', hearts: '♥', check: '✓', OElig: 'Œ', oelig: 'œ',
  Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', fnof: 'ƒ', circ: 'ˆ', tilde: '˜', dagger: '†', Dagger: '‡', permil: '‰',
};

export function decodeEntities(s) {
  return s.replace(/&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] !== '#') return ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? m;
    const cp = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
  });
}

// Characters that only pad or join: preheader filler in marketing mail, soft hyphens, BOMs.
const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\u3164\ufeff\uffa0]/g;
const OPEN_QUOTE = '\u0001', CLOSE_QUOTE = '\u0002', LINE = '\u0003';

/** Plain text with the line ends tidied and padding characters gone. */
export function cleanText(s) {
  return s.replace(/\r\n?/g, '\n').replace(INVISIBLE, '').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * HTML mail as plain text: no head, styles, scripts or comments; the source's own line breaks are
 * spaces, as in a browser. Paragraphs, headings, lists and tables are set off by a blank line;
 * other blocks (div, list item, table row) start a line, and <br> breaks one. List items start
 * with "• ". A link is its text with the address after it in parentheses; a link without text,
 * such as a logo, is dropped. Blockquotes become "> " lines. Entities are decoded.
 */
export function htmlToText(html) {
  const s = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(head|style|script|title|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/[ \t\r\n\f]+/g, ' ')
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (m, attrs, inner) => {
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const url = (href?.[1] ?? href?.[2] ?? href?.[3] ?? '').trim();
      const label = decodeEntities(inner.replace(/<[^>]*>/g, ' ')).replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
      if (!/^https?:/i.test(url)) return inner;
      if (!label) return '';
      const plainUrl = decodeEntities(url);
      if (label === plainUrl || label === plainUrl.replace(/^https?:\/\//i, '').replace(/\/$/, '')) return ` ${url} `;
      return `${inner} (${url})`;
    })
    .replace(/<blockquote\b[^>]*>/gi, `\n\n${OPEN_QUOTE}\n\n`)
    .replace(/<\/blockquote\s*>/gi, `\n\n${CLOSE_QUOTE}\n\n`)
    .replace(/<li\b[^>]*>/gi, `${LINE}• `)
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(/<\/?(p|h[1-6]|ul|ol|dl|table|pre|hr)\b[^>]*>/gi, '\n\n')
    .replace(/<\/?(div|li|tr|tbody|thead|tfoot|caption|dt|dd|section|article|header|footer|center|address|form|fieldset|figure|figcaption|main|nav|aside)\b[^>]*>/gi, LINE)
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    // Block edges that meet are one line break; with a <br> among them (Gmail writes an empty
    // line as <div><br></div>) or a paragraph edge, a blank line.
    .replace(/[\s\u0003]*\u0003[\s\u0003]*/g, run => (/\n/.test(run) ? '\n\n' : '\n'));
  let depth = 0;
  const lines = [];
  for (const raw of decodeEntities(s).replace(INVISIBLE, '').split('\n')) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (line === OPEN_QUOTE) depth++;
    else if (line === CLOSE_QUOTE) depth = Math.max(0, depth - 1);
    else if (!line) { if (lines.length && lines.at(-1) !== '') lines.push(''); }
    else lines.push(depth ? `${'>'.repeat(depth)} ${line}` : line);
  }
  return lines.join('\n').trim();
}

/** The charset an HTML part declares in a <meta> tag, if any. */
function metaCharset(buf) {
  return /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(buf.subarray(0, 4096).toString('latin1'))?.[1] ?? null;
}

const FROM_LINE = /^\s*\*?(from|van|von|de|da|от|från|fra)\s*:\*?\s*\S/i;
const SENT_LINE = /^\s*\*?(sent|date|verzonden|datum|gesendet|envoyé|inviato|отправлено|дата|skickat|sendt)\s*:/i;
const SUBJECT_LINE = /^\s*\*?(subject|onderwerp|betreff|objet|oggetto|тема|ämne|emne)\s*:/i;
// A line that opens forwarded mail: "---------- Forwarded message ---------", "Begin forwarded message:"
const FORWARD_MARK = /^\s*([-_=*]{2,}.*(forward|doorgestuurd|weitergeleitet|transf[ée]r|inoltrat|reenviad|encaminhad|пересыл|vidarebefordrat|videresendt)|begin forwarded message)/i;
// A subject saying the message is a forward (Fwd:, FW:, WG:, TR:, Doorst:, RV:, ...): its quoted mail is its content
export const FORWARD_SUBJECT = /^\s*(fwd?|wg|tr|doorst|rv|enc|vb|vl|pd|пересл)\s*:/i;
const SEPARATOR = /^\s*[-_=*]{4,}|original message|oorspronkelijk bericht|ursprüngliche nachricht|message d'origine|messaggio originale|исходное сообщение|ursprungligt meddelande/i;

/**
 * Cuts the earlier mail a reply quotes below itself: a closing block of ">" lines, with the
 * "On ..., ... wrote:" line above it, or an Outlook-style header (From:, then Sent: or Date: and
 * Subject:) and everything after it. Forwarded mail (headers below a forward marker), replies
 * written between quoted lines and a message that is nothing but quote stay whole.
 */
export function trimQuoted(text) {
  const lines = text.split('\n');
  const blank = l => !l.trim();
  const quoted = l => l.trimStart().startsWith('>');
  let cut = lines.length;

  let k = lines.length;
  while (k > 0 && (blank(lines[k - 1]) || quoted(lines[k - 1]))) k--;
  if (k > 0 && lines.slice(k).some(quoted)) {
    cut = k;
    const j = k - 1;
    if (/:\s*$/.test(lines[j])) {
      cut = j;
      // "On Mon, 1 Dec 2026 at 10:00, Jane Roe <jane@example.com>" / "wrote:", wrapped in two: a
      // closing line of at most three words, after a line with a date or address
      const prev = lines[j - 1] ?? '';
      if (/^(\S+\s){0,2}\S*:$/.test(lines[j].trim()) && /[\d@]/.test(prev) && !/[.!?:]\s*$/.test(prev)) cut = j - 1;
    }
  }

  for (let i = 1; i < cut; i++) {
    if (!FROM_LINE.test(lines[i])) continue;
    const next = lines.slice(i + 1, i + 6);
    if (!next.some(l => SENT_LINE.test(l)) || !next.some(l => SUBJECT_LINE.test(l))) continue;
    if (lines.slice(0, i).some(l => FORWARD_MARK.test(l))) break;
    let c = i, j = i - 1;
    while (j > 0 && blank(lines[j])) j--;
    if (SEPARATOR.test(lines[j])) c = j;
    if (lines.slice(0, c).some(l => !blank(l))) { cut = c; break; }
  }

  if (cut >= lines.length) return { text, trimmed: false };
  const kept = lines.slice(0, cut).join('\n').trimEnd();
  return kept ? { text: kept, trimmed: true } : { text, trimmed: false };
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const ID = /^[0-9a-f]{6,24}$/i;

export function checkId(id) {
  if (!ID.test(id ?? '')) throw new Error(`Not a Gmail message or thread id: ${id} (hex, like \`id\` in search output)`);
  return id.toLowerCase();
}

function headerMap(headers = []) {
  const h = {};
  for (const { name, value } of headers) {
    const k = name.toLowerCase();
    if (!(k in h)) h[k] = value.includes('=?') ? decodeWords(value) : value;
  }
  return h;
}

/** The parameters of a Content-Type or Content-Disposition value, names lowercased. */
function headerParams(value = '') {
  const out = {};
  for (const m of value.matchAll(/;\s*([^=;\s]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g)) {
    out[m[1].toLowerCase()] = m[2].trim().replace(/^"(.*)"$/s, '$1').replace(/\\(.)/g, '$1');
  }
  return out;
}

const DEFAULT_NAMES = {
  'message/rfc822': 'message.eml', 'text/calendar': 'invite.ics', 'application/ics': 'invite.ics', 'application/pdf': 'attachment.pdf',
  'image/jpeg': 'image.jpg', 'image/png': 'image.png', 'image/gif': 'image.gif', 'text/plain': 'attachment.txt', 'text/html': 'attachment.html',
};

/**
 * The parts of a message as Gmail shows it: `bodies`, the text parts that make up its body, and
 * `attachments`, every other part with content. In multipart/alternative the body is the
 * alternative with a `prefer` part (text/plain or text/html), else the last one with any text; in
 * multipart/related it is the first part, the rest being images it shows. Attachments come from
 * every branch, so the numbering is the same whichever body is chosen.
 */
export function walk(part, prefer = 'text/plain') {
  const type = (part?.mimeType ?? '').toLowerCase();
  if (type.startsWith('multipart/')) {
    const kids = (part.parts ?? []).map(p => walk(p, prefer));
    const bodies = type === 'multipart/alternative'
      ? (kids.findLast(k => k.bodies.some(b => b.type === prefer)) ?? kids.findLast(k => k.bodies.length))?.bodies ?? []
      : type === 'multipart/related' ? kids[0]?.bodies ?? [] : kids.flatMap(k => k.bodies);
    return { bodies, attachments: kids.flatMap(k => k.attachments) };
  }
  const h = headerMap(part?.headers);
  const disposition = (h['content-disposition'] ?? '').split(';')[0].trim().toLowerCase();
  const name = part?.filename || null;
  const content = { data: part?.body?.data ?? null, attachmentId: part?.body?.attachmentId ?? null };
  if (!content.data && !content.attachmentId) return { bodies: [], attachments: [] };
  const info = { partId: part.partId ?? null, type, size: part.body?.size ?? 0, ...content };
  if ((type === 'text/plain' || type === 'text/html') && disposition !== 'attachment' && !name) {
    return { bodies: [{ ...info, charset: headerParams(h['content-type']).charset ?? null }], attachments: [] };
  }
  const inline = type.startsWith('image/') && disposition !== 'attachment' && (disposition === 'inline' || !!h['content-id']);
  return { bodies: [], attachments: [{ ...info, name: name ?? DEFAULT_NAMES[type] ?? 'attachment', inline }] };
}

/** A part's bytes: inline in the message, or fetched by its attachmentId. */
async function partBytes(get, messageId, part) {
  const data = part.data ?? (await get(`/messages/${messageId}/attachments/${encodeURIComponent(part.attachmentId)}`)).data;
  return Buffer.from(data ?? '', 'base64url');
}

/** A body part as text: decoded from its charset, HTML converted. */
export function partText(buf, { type, charset }) {
  const text = decodeBytes(buf, charset ?? (type === 'text/html' ? metaCharset(buf) : null));
  return type === 'text/html' ? htmlToText(text) : cleanText(text);
}

const iso = ms => (ms ? new Date(Number(ms)).toISOString().replace('.000Z', 'Z') : null);

/** Labels by name: user labels' ids (Label_12) swapped for their names; UNREAD left to `unread`. */
async function labelNamer(get, messages) {
  const names = new Map();
  if (messages.some(m => (m.labelIds ?? []).some(l => l.startsWith('Label_')))) {
    for (const l of (await get('/labels')).labels ?? []) names.set(l.id, l.name);
  }
  return ids => (ids ?? []).filter(l => l !== 'UNREAD').map(l => names.get(l) ?? l);
}

function head(m, labelsOf) {
  const h = headerMap(m.payload?.headers);
  return {
    id: m.id,
    threadId: m.threadId,
    date: iso(m.internalDate),
    from: h.from ?? null,
    to: h.to ?? null,
    cc: h.cc ?? null,
    subject: h.subject ?? null,
    labels: labelsOf(m.labelIds),
    unread: (m.labelIds ?? []).includes('UNREAD'),
  };
}

/** A whole message (format=full) as printed: headers, labels, attachments, body as text. */
async function full(get, m, labelsOf, { html = false, trim = false } = {}) {
  const h = headerMap(m.payload?.headers);
  const { bodies, attachments } = walk(m.payload, html ? 'text/html' : 'text/plain');
  const texts = [];
  for (const b of bodies) texts.push(partText(await partBytes(get, m.id, b), b));
  let body = texts.filter(Boolean).join('\n\n');
  let quoteTrimmed = false;
  if (trim && !FORWARD_SUBJECT.test(h.subject ?? '')) ({ text: body, trimmed: quoteTrimmed } = trimQuoted(body));
  const bodyTruncated = body.length > MAX_BODY;
  if (bodyTruncated) body = body.slice(0, MAX_BODY);
  const { id, threadId, date, from, to, cc, subject, labels, unread } = head(m, labelsOf);
  return {
    id, threadId, date, from, replyTo: h['reply-to'] ?? null, to, cc, bcc: h.bcc ?? null, subject, labels, unread,
    attachments: attachments.map((a, i) => ({ n: i + 1, name: a.name, type: a.type, size: a.size, ...(a.inline && { inline: true }) })),
    body,
    ...(quoteTrimmed && { quoteTrimmed }),
    ...(bodyTruncated && { bodyTruncated }),
  };
}

async function getMessage(get, id, format = 'full') {
  try {
    return await get(`/messages/${checkId(id)}`, { format });
  } catch (e) {
    if (e.status === 404 || e.status === 400) throw new Error(`No message ${id} in ${account() ?? 'this mailbox'}`);
    throw e;
  }
}

const SUMMARY_HEADERS = ['From', 'To', 'Cc', 'Subject'];
// Asking for spam or trash; "-in:trash" (leaving it out) doesn't count.
const SPAM_TRASH = /(^|[\s({])in:(anywhere|trash|spam|bin)\b/i;

/** Messages matching a Gmail search, newest first: `max` of them, from page token `page`. */
export async function search(get, query, { max = 20, page } = {}) {
  const q = query?.trim() || 'in:inbox';
  const list = await get('/messages', { q, maxResults: max, pageToken: page, includeSpamTrash: SPAM_TRASH.test(q) || undefined });
  const found = await pool(list.messages ?? [], 10, ({ id }) => get(`/messages/${id}`, { format: 'metadata', metadataHeaders: SUMMARY_HEADERS })
    .catch(e => { if (e.status === 404) return null; throw e; })); // deleted since the search
  const messages = found.filter(Boolean);
  const labelsOf = await labelNamer(get, messages);
  return {
    account: account(),
    query: q,
    count: messages.length,
    estimate: list.resultSizeEstimate ?? messages.length,
    next: list.nextPageToken ?? null,
    messages: messages.map(m => ({ ...head(m, labelsOf), snippet: decodeEntities(m.snippet ?? '').replace(INVISIBLE, '').trim() })),
  };
}

/** One message, whole. */
export async function message(get, id, { html = false } = {}) {
  const m = await getMessage(get, id);
  return { account: account(), ...(await full(get, m, await labelNamer(get, [m]), { html })) };
}

/** Every message of a thread, oldest first; `id` may also be one of its messages. */
export async function thread(get, id, { html = false, full: keep = false } = {}) {
  let t;
  try {
    t = await get(`/threads/${checkId(id)}`, { format: 'full' });
  } catch (e) {
    if (e.status !== 404 && e.status !== 400) throw e;
    const m = await getMessage(get, id, 'minimal').catch(e => {
      throw e.message.startsWith('No message') ? new Error(`No thread or message ${id} in ${account() ?? 'this mailbox'}`) : e;
    });
    t = await get(`/threads/${m.threadId}`, { format: 'full' });
  }
  const labelsOf = await labelNamer(get, t.messages ?? []);
  const messages = [];
  for (const m of t.messages ?? []) messages.push(await full(get, m, labelsOf, { html, trim: !keep }));
  return { account: account(), id: t.id, subject: messages[0]?.subject ?? null, count: messages.length, messages };
}

/** A file name without path separators, control characters or a leading dot, at most ~120 characters. */
export function safeName(name) {
  const clean = String(name).replace(/[\x00-\x1f\x7f/\\<>:"|?*]/g, '_').replace(/^[.\s]+/, '_').trim() || 'attachment';
  const ext = extname(clean).slice(0, 16);
  return clean.length <= 120 ? clean : clean.slice(0, 120 - ext.length) + ext;
}

/** Saves a message's attachments (`only`: those numbers; default: all but inline images) as <id>-<n>-<name>. */
export async function saveAttachments(get, id, dir = '.', only = null) {
  const m = await getMessage(get, id);
  const all = walk(m.payload).attachments;
  for (const n of only ?? []) if (!all[n - 1]) throw new Error(`Message ${id} has ${all.length} attachment(s), so no number ${n}`);
  const picked = only ? only.map(n => [n, all[n - 1]]) : all.map((a, i) => [i + 1, a]).filter(([, a]) => !a.inline);
  const files = [];
  for (const [n, a] of picked) {
    const buf = await partBytes(get, m.id, a);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${m.id}-${n}-${safeName(a.name)}`);
    writeFileSync(file, buf);
    files.push({ n, name: a.name, type: a.type, file, bytes: buf.length });
  }
  const skipped = all.length - picked.length;
  return { id: m.id, files, ...(!only && skipped && { skippedInline: skipped }) };
}

/** Every label with its message and unread counts: system labels first, then the user's by name. */
export async function labels(get) {
  const list = (await get('/labels')).labels ?? [];
  const rows = (await pool(list, 10, l => get(`/labels/${encodeURIComponent(l.id)}`))).map(l => ({
    name: l.name, id: l.id, type: l.type ?? null, messages: l.messagesTotal ?? 0, unread: l.messagesUnread ?? 0,
  }));
  rows.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'system' ? -1 : 1));
  return { account: account(), count: rows.length, labels: rows };
}

export async function profile(get) {
  const p = await get('/profile');
  return { account: p.emailAddress, messages: p.messagesTotal, threads: p.threadsTotal };
}

// ---------------------------------------------------------------------------
// Sign-in: Google's consent page, a loopback redirect, the refresh token into the .env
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

/** Google's consent page for read-only Gmail access, with PKCE; `user` preselects the account. */
export function consentUrl({ clientId, redirectUri, verifier, state, user }) {
  const url = new URL(CONSENT_URL);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: user ? 'consent' : 'select_account consent',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
    ...(user && { login_hint: user }),
  });
  return url.href;
}

/** Finishes the waiting sign-in with the redirect's query: checks it, saves the refresh token. */
async function finishAuth(params) {
  const { id, secret } = clientCredentials();
  const pending = readJson(PENDING_FILE);
  if (!pending) throw new Error(`No sign-in is waiting: ${AUTH_HINT} first.`);
  const error = params.get('error');
  if (error) throw new Error(error === 'access_denied' ? `The sign-in was cancelled in the browser (access_denied). ${AUTH_RUN} again.` : `Google answered the sign-in with ${error}`);
  if (params.get('state') !== pending.state) throw new Error(`That address belongs to another sign-in. ${AUTH_RUN} again.`);
  if (!params.get('code')) throw new Error('That address has no sign-in code.');
  const t = await tokenRequest({
    code: params.get('code'), client_id: id, client_secret: secret, redirect_uri: pending.redirectUri,
    grant_type: 'authorization_code', code_verifier: pending.verifier,
  });
  rmSync(PENDING_FILE, { force: true });
  if (!(t.scope ?? '').split(' ').includes(SCOPE)) {
    await revoke(t.refresh_token ?? t.access_token);
    throw new Error(`Read access to Gmail wasn't granted (its box on the consent page was left unticked). ${AUTH_RUN} again and tick it.`);
  }
  if (!t.refresh_token) throw new Error(`Google sent no refresh token. ${AUTH_RUN} again.`);
  const me = await client(t.access_token)('/profile');
  const want = process.env.GMAIL_USER;
  if (want && me.emailAddress.toLowerCase() !== want.toLowerCase()) {
    await revoke(t.refresh_token);
    throw new Error(`Signed in as ${me.emailAddress}, but GMAIL_USER is ${want}. ${AUTH_RUN} again and choose ${want}, or change GMAIL_USER.`);
  }
  const file = saveEnv({ GMAIL_REFRESH_TOKEN: t.refresh_token, GMAIL_USER: me.emailAddress });
  const shadowed = ['GMAIL_REFRESH_TOKEN', 'GMAIL_USER'].filter(k => OUTSIDE.has(k));
  return {
    signedIn: true,
    account: me.emailAddress,
    messages: me.messagesTotal,
    saved: file,
    ...(shadowed.length && { note: `${shadowed.join(' and ')} also set in the environment, which wins over .env: update it there too.` }),
  };
}

/**
 * One-time sign-in. Without an argument: prints Google's consent link, then waits for the browser
 * to come back to a loopback address and finishes there. With the address the browser ended on
 * (when it can't reach this machine's 127.0.0.1): finishes the waiting sign-in with it.
 */
async function auth(pasted) {
  if (pasted) {
    let params;
    try { params = new URL(pasted).searchParams; } catch {}
    if (!params?.has('code') && !params?.has('error')) {
      throw new Error('Give the whole address the browser ended on after approving, like http://127.0.0.1:<port>/?state=...&code=...');
    }
    return finishAuth(params);
  }
  const { id } = clientCredentials();
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(16).toString('base64url');
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${server.address().port}`;
  writeJson(PENDING_FILE, { verifier, state, redirectUri, at: new Date().toISOString() });
  print({
    open: consentUrl({ clientId: id, redirectUri, verifier, state, user: account() }),
    waitingMinutes: AUTH_MINUTES,
    next: `Open the link and allow read access. If the browser then fails to load ${redirectUri}/..., run auth with that address.`,
  });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No answer from the browser in ${AUTH_MINUTES} minutes. If it ended on an address starting ${redirectUri}, run auth with that address; otherwise ${AUTH_HINT} again.`)), AUTH_MINUTES * 60_000);
      let busy = false;
      server.on('request', async (req, res) => {
        const params = new URL(req.url, redirectUri).searchParams;
        if (busy || (!params.has('code') && !params.has('error'))) return res.writeHead(404).end();
        busy = true;
        clearTimeout(timer);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        try {
          const r = await finishAuth(params);
          res.end(`Signed in to ${r.account}, read-only. You can close this tab.`);
          resolve(r);
        } catch (e) {
          res.end(`Not signed in: ${e.message}`);
          reject(e);
        }
      });
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/gmail.mjs <command> [args]
  search [query] [--max <n>] [--page <token>]
                              messages matching a Gmail search, newest first (default: in:inbox, 20)
  message <id> [--html]       one message: headers, labels, attachments and the body as text
  thread <id> [--html] [--full]
                              every message of a thread, oldest first (--full keeps quoted replies)
  attachments <id> [dir] [--only <n>[,<n>...]]
                              saves a message's attachments (default: all but inline images, here)
  labels                      labels with message and unread counts
  profile                     the signed-in address and mailbox totals
  auth [address]              signs in once: prints Google's consent link, saves GMAIL_REFRESH_TOKEN
Quote a query with spaces as one argument: search 'from:shop@example.com newer_than:30d'`;

// Gmail queries can start with "-" (-in:inbox, -from:x), which util.parseArgs would take for options,
// so only these exact flags are flags; other words starting with "-" are arguments.
const FLAGS = { max: 'value', page: 'value', only: 'value', html: 'bool', full: 'bool' };

export function parseCli(argv) {
  const flags = {}, args = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(a);
    if (!m) { args.push(a); continue; }
    const kind = FLAGS[m[1]];
    if (!kind) throw new Error(`Unknown option ${a}`);
    if (kind === 'bool') {
      if (m[2] !== undefined) throw new Error(`--${m[1]} takes no value`);
      flags[m[1]] = true;
    } else {
      const v = m[2] ?? argv[++i];
      if (v === undefined) throw new Error(`--${m[1]} needs a value`);
      flags[m[1]] = v;
    }
  }
  return { flags, args };
}

const COMMANDS = { // name: [min args, max args, flags]
  search: [0, Infinity, ['max', 'page']],
  message: [1, 1, ['html']],
  thread: [1, 1, ['html', 'full']],
  attachments: [1, 2, ['only']],
  labels: [0, 0, []],
  profile: [0, 0, []],
  auth: [0, 1, []],
};

async function main(argv) {
  const usage = () => { console.error(USAGE); process.exit(1); };
  let flags, args;
  try { ({ flags, args } = parseCli(argv)); } catch { usage(); }
  const [cmd, ...rest] = args;
  const c = COMMANDS[cmd];
  if (!c || rest.length < c[0] || rest.length > c[1] || Object.keys(flags).some(f => !c[2].includes(f))) usage();
  if (cmd === 'auth') return print(await auth(rest[0]));

  // Check the arguments before signing in.
  const max = flags.max === undefined ? 20 : Number(flags.max);
  if (!Number.isInteger(max) || max < 1 || max > 500) throw new Error('--max is a whole number from 1 to 500');
  const only = flags.only?.split(',').map(Number);
  if (only && !only.every(n => Number.isInteger(n) && n > 0)) throw new Error('--only takes attachment numbers (`n` in message output), like 2 or 1,3');
  if (['message', 'thread', 'attachments'].includes(cmd)) checkId(rest[0]);

  const get = client(await accessToken());
  const run = {
    search: () => search(get, rest.join(' '), { max, page: flags.page }),
    message: () => message(get, rest[0], { html: !!flags.html }),
    thread: () => thread(get, rest[0], { html: !!flags.html, full: !!flags.full }),
    attachments: () => saveAttachments(get, rest[0], rest[1], only),
    labels: () => labels(get),
    profile: () => profile(get),
  };
  print(await run[cmd]());
}

// Through a symlink (a linked skill folder), argv[1] is the link and import.meta.url the file it points to.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}
