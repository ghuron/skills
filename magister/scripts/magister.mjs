#!/usr/bin/env node
/**
 * Magister CLI wrapper — reads credentials from environment variables:
 *   MAGISTER_HOST, MAGISTER_USER, MAGISTER_PASSWORD
 *
 * Usage: node scripts/magister.mjs <command> [args]   (commands: see USAGE below)
 */

import { fileURLToPath } from 'url';
import { existsSync, realpathSync } from 'fs';
import { randomBytes } from 'crypto';
import { setTimeout as sleep } from 'timers/promises';

// Credentials may also sit in a .env in the skill folder; variables already set win.
const ENV_FILE = new URL('../.env', import.meta.url);
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

// Normalize host: strip protocol and trailing slash so it is just the FQDN
const HOST = (process.env.MAGISTER_HOST || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
const USER = process.env.MAGISTER_USER;
const PASS = process.env.MAGISTER_PASSWORD;

/**
 * fetch, retrying network-level failures ("fetch failed": resets, DNS hiccups) a couple of times.
 * `tries: 1` for a request that mustn't reach the school twice.
 */
async function http(url, init, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      if (!(e instanceof TypeError) || attempt >= tries) throw e;
      await sleep(1000 * attempt);
    }
  }
}

// ---------------------------------------------------------------------------
// Token acquisition (OIDC implicit flow against accounts.magister.net)
// ---------------------------------------------------------------------------

export async function acquireToken(host, user, pass) {
  const rand = () => randomBytes(16).toString('base64url');

  const jar = new Map();

  function saveCookies(r) {
    for (const sc of r.headers.getSetCookie()) {
      const [kv] = sc.split(';');
      const eq   = kv.indexOf('=');
      jar.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
    }
  }
  const cookies = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

  async function follow(url, init = {}) {
    const r = await http(url, {
      ...init,
      redirect: 'manual',
      headers: { ...init.headers, Cookie: cookies() },
    });
    saveCookies(r);
    const loc = r.headers.get('location');
    if (!loc) return r;
    const next = new URL(loc, url);
    if (next.pathname.endsWith('redirect_callback.html')) return r;
    return follow(next.href);
  }

  const qs = new URLSearchParams({
    client_id:     `M6-${host}`,
    state:         rand(),
    redirect_uri:  `https://${host}/oidc/redirect_callback.html`,
    response_type: 'id_token token',
    acr_values:    `tenant:${host}`,
    nonce:         rand(),
    // attendance.administration: absence notices on attendance.magister.net, as the web app asks
    scope:         'openid profile attendance.overview attendance.administration calendar.user grades.read',
  });

  const login     = await follow(`https://accounts.magister.net/connect/authorize?${qs}`);
  const sessionId = login.url.match(/sessionId=([a-f0-9A-F-]+)/)[1];
  const returnUrl = decodeURIComponent(login.url.match(/returnUrl=([^&]+)/)[1]);
  const xsrf      = decodeURIComponent(jar.get('XSRF-TOKEN') ?? '');

  const challenge = async (path, body) => {
    const r = await http(`https://accounts.magister.net/challenges/${path}`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'X-XSRF-TOKEN': xsrf, Cookie: cookies() },
      body:    JSON.stringify({ sessionId, returnUrl, ...body }),
    });
    saveCookies(r);
    return r.json();
  };

  await challenge('username', { username: user });
  const { redirectURL } = await challenge('password', { password: pass });

  const r     = await follow(`https://accounts.magister.net${redirectURL}`);
  const token = new URLSearchParams(new URL(r.headers.get('location')).hash.slice(1)).get('access_token');
  if (!token) throw new Error('Token not found in OIDC redirect');
  return token;
}

/** Throws unless the credentials are set and the host is Magister's, so the token goes nowhere else. */
function checkConfig() {
  if (!HOST || !USER || !PASS) throw new Error('Set MAGISTER_HOST, MAGISTER_USER, MAGISTER_PASSWORD before running.');
  if (!HOST.endsWith('.magister.net') && HOST !== 'magister.net') throw new Error('MAGISTER_HOST must be a *.magister.net domain.');
}

// One login per process
let token;
const getToken = () => token ??= (checkConfig(), acquireToken(HOST, USER, PASS));

/**
 * A request with the token to a Magister API; returns the JSON answer (null when there is none).
 * The error names the reasons the attendance API gives for a 400 (validationMessages).
 */
async function api(url, { method = 'GET', body } = {}) {
  const r = await http(url, {
    method,
    headers: { Authorization: `Bearer ${await getToken()}`, ...(body && { 'Content-Type': 'application/json' }) },
    body:    body && JSON.stringify(body),
  }, method === 'POST' ? 1 : 3);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!r.ok) {
    const detail = Object.values(json?.validationMessages ?? {}).flat().join(' ');
    throw new Error(`HTTP ${r.status} for ${url.split('?')[0]}${detail && `: ${detail}`}`);
  }
  return json;
}

/** GET a path on the school's host. */
export const apiGet = path => api(`https://${HOST}${path}`);

// ---------------------------------------------------------------------------
// CLI (only when run directly)
// ---------------------------------------------------------------------------

const toLocal = iso => new Date(iso).toLocaleString('sv', {
  timeZone: 'Europe/Amsterdam',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit',
}).replace(' ', 'T');

// Dates are YYYY-MM-DD in Europe/Amsterdam
const today   = () => new Date().toLocaleDateString('sv', { timeZone: 'Europe/Amsterdam' });
const addDays = (date, n) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const isWeekday = date => [1, 2, 3, 4, 5].includes(new Date(`${date}T12:00Z`).getUTCDay());

const amsterdamHour = () => +new Date().toLocaleString('en-GB', { timeZone: 'Europe/Amsterdam', hour: '2-digit', hourCycle: 'h23' });
const localDate     = iso => new Date(iso).toLocaleDateString('sv', { timeZone: 'Europe/Amsterdam' });

// Amsterdam wall time (HH:MM, default midnight) on `date` as a UTC ISO string, which is what the web app sends
const amsterdamTime = (date, hhmm = '00:00') => {
  const offset = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Amsterdam', timeZoneName: 'longOffset' })
    .formatToParts(new Date(`${date}T${hhmm}Z`))
    .find(p => p.type === 'timeZoneName').value.slice(3) || '+00:00';
  return new Date(`${date}T${hhmm}:00${offset}`).toISOString();
};
// An absence notice ends a minute before the day it ends on starts, as the web app sends it
const minuteBefore = iso => new Date(new Date(iso).getTime() - 60_000).toISOString();

// Homework and message bodies are HTML
const htmlToText = html => html
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|li|h\d)>/gi, '\n')
  .replace(/<li[^>]*>/gi, '- ')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&amp;/g, '&')
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
  .trim();

// Afspraak.InfoType: huiswerk, proefwerk, tentamen, schriftelijke overhoring, mondelinge overhoring,
// informatie, aantekening
const INFO_TYPES = { 1: 'homework', 2: 'test', 3: 'exam', 4: 'quiz', 5: 'oral', 6: 'info', 7: 'note' };

// Afspraak.Status of a cancelled lesson: cancelled by hand, or by the timetable
const CANCELLED = new Set([4, 5]);

/** A person's appointments (raw afspraken) from `from` to `to`, without the cancelled ones. */
export async function appointments(id, from, to) {
  const raw = await apiGet(`/api/personen/${id}/afspraken?van=${from}&tot=${to}`);
  return raw.Items.filter(i => !CANCELLED.has(i.Status));
}

// ---------------------------------------------------------------------------
// Absence notices (ziekmeldingen): the web app's att-absence pages, a web component served from
// attendance.magister.net that calls its API there with the same token.
//   GET   /student/<sid>/attendance-tiles          what the student's page offers now: CallInSick,
//                                                  BackToSchool (with the open notice's id), ...
//   GET   /student/<sid>/attendance-types?active=true   the reasons; ZK is Ziek
//   GET   /student/<sid>/absence-notices?top=&orderColumn=startDateTime&orderBy=desc
//   POST  /student/<sid>/absence-notices           report sick: {attendanceTypeCode: 'ZK', startDateTime, comment, ...}
//   PATCH /student/<sid>/absence-notices/<id>      report better: {endDateTime}
// <sid> is the student's externeId from /api/leerlingen/<id>. A 400 carries validationMessages.
// ---------------------------------------------------------------------------

const ATTENDANCE = 'https://attendance.magister.net/api/v2';

/** The student's id on attendance.magister.net. */
async function attendanceId(id) {
  if (!/^\d+$/.test(id ?? '')) throw new Error(`Not a student id: ${id} (see students)`);
  return (await apiGet(`/api/leerlingen/${id}`)).externeId;
}

/** What the student's absence page offers now: {tile name: the notice it is about, or null}. */
async function tiles(sid) {
  return Object.fromEntries((await api(`${ATTENDANCE}/student/${sid}/attendance-tiles`)).map(t => [t.tile, t.absenceNoticeId]));
}

const USAGE = 'Commands: students | schedule <id> <from> <to> | grades <id> [top] | infractions <id> <from> <to> | messages [top] | message <id> | absence-notices <id> [top] | report-sick <id> <date> [note] | report-better <id> <today|HH:MM|tomorrow>';

const commands = {
  async students() {
    const account = await apiGet('/api/account');
    const id      = account.Persoon?.Id;
    if (account.Groep?.[0]?.Naam === 'Leerling') {
      const aanmeldingen = await apiGet(`/api/leerlingen/${id}/aanmeldingen`);
      return aanmeldingen.items
        .filter(a => a.isHoofdAanmelding)
        .map(a => ({
          id,
          name:          `${account.Persoon.Roepnaam} ${account.Persoon.Achternaam}`.trim(),
          aanmelding_id: a.id,
        }));
    }
    const raw = await apiGet(`/api/ouders/${id}/kinderen`);
    return raw.items.map(c => ({
      id:            c.id,
      name:          `${c.roepnaam} ${c.achternaam}`.trim(),
      aanmelding_id: +((c.actieveAanmeldingen?.[0]?.links?.self?.href ?? '').split('/').at(-1)),
    }));
  },
  async schedule(id, from, to) {
    return (await appointments(id, from, to))
      .map(i => ({
        start:   toLocal(i.Start),
        end:     toLocal(i.Einde),
        subject: i.Vakken?.[0]?.Naam ?? i.Omschrijving,
        teacher: i.Docenten?.[0]?.Naam ?? null,
        room:    i.Lokatie ?? null,
        homework: i.InfoType || i.Inhoud ? {
          type: INFO_TYPES[i.InfoType] ?? null,
          text: htmlToText(i.Inhoud ?? ''),
          done: i.Afgerond,
        } : null,
      }));
  },
  async grades(id, top = '50') {
    const raw = await apiGet(`/api/aanmeldingen/${id}/cijfers?top=${top}`);
    return raw.items.map(g => ({
      subject:     g.kolom.naam,
      description: g.kolom.omschrijving,
      grade:       g.waarde,
      weight:      g.kolom.weegfactor,
      passing:     g.isVoldoende,
      type:        g.kolom.type,
    }));
  },
  async infractions(id, from, to) {
    const raw = await apiGet(`/api/personen/${id}/absenties?van=${from}&tot=${to}`);
    return raw.Items.map(i => ({
      type:    i.Omschrijving,
      code:    i.Code,
      excused: i.Geoorloofd,
      lesson:  i.Afspraak?.Omschrijving ?? null,
    }));
  },
  // Messages belong to the logged-in account, not to a student. The web app's messages page is a
  // separate Angular app at /magister-berichten/; folders with unread counts are at
  // /api/berichten/mappen/alle. Reading is GET-only: the web app marks a message read with a
  // separate PATCH /api/berichten/berichten, so these commands never change read status.
  async messages(top = '25') {
    const raw = await apiGet(`/api/berichten/postvakin/berichten?top=${top}&skip=0`);
    return raw.items.map(m => ({
      id:          m.id,
      subject:     m.onderwerp,
      from:        m.afzender?.naam ?? null,
      sent:        toLocal(m.verzondenOp),
      read:        m.isGelezen,
      priority:    m.heeftPrioriteit,
      attachments: m.heeftBijlagen,
    }));
  },
  async message(id) {
    if (!/^\d+$/.test(id ?? '')) throw new Error('Usage: message <id>');
    const m           = await apiGet(`/api/berichten/berichten/${id}`);
    const attachments = m.links?.bijlagen ? (await apiGet(m.links.bijlagen.href)).items : [];
    const names       = list => (list ?? []).map(r => r.weergavenaam);
    return {
      id:          m.id,
      subject:     m.onderwerp,
      from:        m.afzender?.naam ?? null,
      to:          names(m.ontvangers),
      cc:          names(m.kopieOntvangers),
      sent:        toLocal(m.verzondenOp),
      read:        m.isGelezen,
      priority:    m.heeftPrioriteit,
      body:        htmlToText(m.inhoud ?? ''),
      attachments: attachments.map(a => ({ name: a.naam, type: a.contentType, size: a.grootte })),
    };
  },
  async 'absence-notices'(id, top = '10') {
    if (!/^\d+$/.test(top)) throw new Error('Usage: absence-notices <id> [top]');
    const sid = await attendanceId(id);
    const list = await api(`${ATTENDANCE}/student/${sid}/absence-notices?top=${top}&orderColumn=startDateTime&orderBy=desc`);
    return list.map(n => ({
      type:       n.attendanceTypeDesc,
      code:       n.attendanceTypeCode,
      start:      toLocal(n.startDateTime),
      end:        n.endDateTime ? toLocal(n.endDateTime) : null,
      reportedBy: n.creator?.role ?? null,
    }));
  },
  // Mirrors the web app's "Ziek melden" (att-absence/call-in-sick) as a parent sees it: from the
  // start of today or tomorrow, or from now on once it is past noon; the expected return left open.
  async 'report-sick'(id, date, note = '') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) throw new Error('Usage: report-sick <id> <YYYY-MM-DD> [note]');
    if (![today(), addDays(today(), 1)].includes(date) || !isWeekday(date)) {
      throw new Error(`Can only report sick for today or tomorrow, on a weekday (today is ${today()}).`);
    }
    const sid = await attendanceId(id);
    const [offers, types] = await Promise.all([tiles(sid), api(`${ATTENDANCE}/student/${sid}/attendance-types?active=true`)]);
    if (!('CallInSick' in offers)) {
      throw new Error('BackToSchool' in offers
        ? 'This student is already reported sick (see absence-notices); report-better reports them back.'
        : 'Reporting sick is not available for this student (needs parent credentials, and the school must allow it).');
    }
    if (types.find(t => t.code === 'ZK')?.commentMandatory && note.trim().length < 10) {
      throw new Error('This school wants a note of at least 10 characters with a sick report.');
    }
    const start = date === today() && amsterdamHour() >= 12 ? new Date(Date.now() - 1000).toISOString() : amsterdamTime(date);
    await api(`${ATTENDANCE}/student/${sid}/absence-notices`, { method: 'POST', body: {
      studentId: sid, attendanceTypeCode: 'ZK', attendanceTypeDesc: '', comment: note.trim(), internalComment: '', startDateTime: start,
    } });
    return { reported: true, id: +id, date, start: toLocal(start), note: note.trim() };
  },
  // Mirrors the web app's "Beter melden" (att-absence/back-to-school) as a parent sees it: back
  // for the whole of today (before 09:00, for a notice from before today), from a time today, or
  // from tomorrow.
  async 'report-better'(id, when) {
    if (!/^(today|tomorrow|([01]\d|2[0-3]):[0-5]\d)$/.test(when ?? '')) throw new Error('Usage: report-better <id> <today|HH:MM|tomorrow>');
    const sid = await attendanceId(id);
    const noticeId = (await tiles(sid)).BackToSchool;
    if (!noticeId) throw new Error('This student is not reported sick (see absence-notices).');
    const notice = await api(`${ATTENDANCE}/student/${sid}/absence-notices/${noticeId}`);
    let end;
    if (when === 'today') {
      if (amsterdamHour() >= 9) throw new Error('Back for the whole of today can only be reported before 09:00: give the time they are back from.');
      if (localDate(notice.startDateTime) === today()) throw new Error('The sick report started today: give the time they are back from.');
      end = minuteBefore(amsterdamTime(today()));
    } else if (when === 'tomorrow') {
      end = minuteBefore(amsterdamTime(addDays(today(), 1)));
    } else {
      end = amsterdamTime(today(), when);
      if (Date.parse(end) < Date.now() - 60_000) throw new Error(`${when} has passed: give a time from now on.`);
      if (Date.parse(end) < Date.parse(notice.startDateTime)) throw new Error(`${when} is before the sick report started (${toLocal(notice.startDateTime)}).`);
    }
    await api(`${ATTENDANCE}/student/${sid}/absence-notices/${noticeId}`, { method: 'PATCH', body: { endDateTime: end } });
    return { reportedBetter: true, id: +id, sickSince: toLocal(notice.startDateTime), sickUntil: toLocal(end) };
  },
};

// Through a symlink (a linked skill folder), argv[1] is the link and import.meta.url the file it points to.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const fail = msg => { console.error(msg); process.exit(1); };
  try { checkConfig(); } catch (e) { fail(e.message); }
  if (!Object.hasOwn(commands, cmd)) fail(USAGE);
  commands[cmd](...rest).then(out => console.log(JSON.stringify(out)), e => fail(e.message));
}
