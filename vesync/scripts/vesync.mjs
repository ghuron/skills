#!/usr/bin/env node
/**
 * VeSync humidifier CLI (Levoit OasisMist 1000S) — goes through the VeSync cloud, as the VeSync app
 * does; logs in with VESYNC_EMAIL and VESYNC_PASSWORD on every run
 *
 * Usage: node scripts/vesync.mjs <command> [args]   (commands: see USAGE below)
 */

import { fileURLToPath } from 'url';
import { existsSync, realpathSync } from 'fs';
import { createHash } from 'crypto';

// Credentials may also sit in a .env in the skill folder; variables already set win.
const ENV_FILE = new URL('../.env', import.meta.url);
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Amsterdam';

// ---------------------------------------------------------------------------
// Login and API (smartapi.vesync.eu or .com)
//
// The VeSync cloud has a US and an EU region, each on its own host, and an
// account lives in one of them. Login takes two steps: authByPWDOrOTM trades
// the email and md5 of the password for an authorize code, and
// loginByAuthorizeCode4Vesync trades that for a token. If the account lives in
// the other region, the second step answers -11260022 with currentRegion and
// countryCode, and both steps are done again on that region's host. Values are
// the app's, as pyvesync (Home Assistant's VeSync library) sends them; the
// terminal id is fixed per account, so every run looks like the same phone.
//
// The humidifier listens on no port: it keeps a connection to the cloud, and
// bypassV2 relays a call ({method, data}) to it and returns its answer.
// ---------------------------------------------------------------------------

const HOSTS = { EU: 'https://smartapi.vesync.eu', US: 'https://smartapi.vesync.com' };
const APP_VERSION = '5.6.60';
const APP_ID = 'eldodkfj';
const CROSS_REGION = -11260022;
const md5 = s => createHash('md5').update(s).digest('hex');

async function request(host, path, body, headers = {}) {
  const r = await fetch(host + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'User-Agent': 'okhttp/3.12.1', ...headers },
    body: JSON.stringify({ ...body, traceId: String(Date.now()) }),
  });
  const res = await r.json().catch(() => null);
  if (!res) throw new Error(`VeSync answered ${path.split('/').pop()} with HTTP ${r.status}`);
  return res;
}

/** Log in; returns the session {host, token, accountID, countryCode}. */
export async function login(email = process.env.VESYNC_EMAIL, password = process.env.VESYNC_PASSWORD, region = 'EU', countryCode = 'NL') {
  if (!email || !password) throw new Error('Set VESYNC_EMAIL and VESYNC_PASSWORD (the VeSync app login).');
  const host = HOSTS[region] ?? HOSTS.US;
  const app = {
    acceptLanguage: 'en', accountID: '', clientInfo: 'node', clientType: 'vesyncApp', clientVersion: `VeSync ${APP_VERSION}`,
    debugMode: false, osInfo: 'Android', terminalId: `2${md5(`vesync-skill:${email.toLowerCase()}`)}`, timeZone: TZ, token: '',
    userCountryCode: countryCode, appID: APP_ID, sourceAppID: APP_ID,
  };
  const auth = await request(host, '/globalPlatform/api/accountAuth/v1/authByPWDOrOTM',
    { ...app, method: 'authByPWDOrOTM', email, password: md5(password), authProtocolType: 'generic' });
  if (auth.code !== 0 || !auth.result?.authorizeCode) {
    if (auth.result?.mfaMethodList?.length) throw new Error('The VeSync account asks for a verification code at login, which this skill does not support.');
    throw new Error(`VeSync login failed: ${auth.msg ?? auth.code}. Check VESYNC_EMAIL and VESYNC_PASSWORD.`);
  }
  const res = await request(host, '/user/api/accountManage/v1/loginByAuthorizeCode4Vesync',
    { ...app, method: 'loginByAuthorizeCode4Vesync', authorizeCode: auth.result.authorizeCode, emailSubscriptions: false });
  if (res.code === CROSS_REGION && res.result?.currentRegion && res.result.currentRegion !== region) {
    return login(email, password, res.result.currentRegion, res.result.countryCode ?? countryCode);
  }
  if (res.code !== 0 || !res.result?.token) throw new Error(`VeSync login failed: ${res.msg ?? res.code}`);
  return { host, token: res.result.token, accountID: res.result.accountID, countryCode: res.result.countryCode ?? countryCode };
}

/** A call to the cloud with the session; returns `result`, throws unless code is 0. */
async function api(s, path, body) {
  const res = await request(s.host, path, {
    acceptLanguage: 'en', accountID: s.accountID, appVersion: APP_VERSION, phoneBrand: 'node', phoneOS: 'Android',
    timeZone: TZ, token: s.token, userCountryCode: s.countryCode, ...body,
  }, { 'accept-language': 'en', accountId: s.accountID, appVersion: APP_VERSION, tk: s.token, tz: TZ });
  if (res.code !== 0) throw new Error(`VeSync answered ${body.method} with ${res.msg ?? res.code}`);
  return res.result;
}

// ---------------------------------------------------------------------------
// Devices: deviceManaged/devices lists every VeSync device on the account. The
// humidifier commands speak the OasisMist 1000S's API (LUH-M101S-*: WEUR in
// Europe, WUS and WUSR in the US); other Levoit humidifiers use other calls.
// ---------------------------------------------------------------------------

const SUPPORTED = /^LUH-M101S-/;

async function deviceList(s) {
  return (await api(s, '/cloud/v1/deviceManaged/devices', { method: 'devices', pageNo: 1, pageSize: 100 }))?.list ?? [];
}

const isOnline = d => (d.connectionStatus ?? d.deviceProp?.connectionStatus) === 'online';

export async function devices(s) {
  return (await deviceList(s)).map(d => ({
    name: d.deviceName, model: d.deviceType, id: d.cid, online: isOnline(d), supported: SUPPORTED.test(d.deviceType),
  }));
}

/** The humidifier to talk to: the only supported one, or the one VESYNC_DEVICE names (name or id). */
async function humidifier(s) {
  const all = (await deviceList(s)).filter(d => SUPPORTED.test(d.deviceType));
  const want = process.env.VESYNC_DEVICE;
  const found = want ? all.filter(d => [d.deviceName, d.cid].includes(want)) : all;
  if (found.length !== 1) {
    const names = all.map(d => d.deviceName).join(', ') || 'none';
    throw new Error(want ? `No humidifier "${want}" on the account (humidifiers: ${names})`
      : all.length ? `The account has several humidifiers (${names}): set VESYNC_DEVICE to one name or id.`
        : 'The VeSync account has no OasisMist 1000S humidifier (see `devices`).');
  }
  return found[0];
}

// The humidifier's own answers to calls it refuses; -1 is a call the model doesn't know.
const REFUSALS = {
  [-1]: 'this model has no such setting',
  11000000: 'invalid value',
  11003000: 'value out of range',
  11005000: 'the humidifier is off: turn it on first',
  11016000: 'it can be set only in auto mode',
  11018000: 'it can\'t be changed in sleep mode',
  11022000: 'it can be set only in manual mode',
};

class Refused extends Error {
  constructor(code, what) {
    super(`The humidifier refused ${what}: ${REFUSALS[code] ?? `code ${code}`}`);
    this.code = code;
  }
}

/** A call to the humidifier; returns its result, throws Refused unless it answers code 0. */
async function call(s, dev, method, data = {}) {
  if (!isOnline(dev)) throw new Error(`${dev.deviceName} is offline.`);
  const res = await api(s, '/cloud/v2/deviceManaged/bypassV2', {
    method: 'bypassV2', debugMode: false, cid: dev.cid, deviceId: dev.cid, configModule: dev.configModule,
    configModel: dev.configModule, payload: { method, source: 'APP', data },
  });
  if (res?.code !== 0) throw new Refused(res?.code, method);
  return res.result;
}

// ---------------------------------------------------------------------------
// status: getHumidifierStatus. The cloud answers from a copy it refreshes about
// every 3 minutes, so a change shows there only after up to 3 minutes; the
// humidifier itself has applied it at once. getTimerV2 is answered live.
//   powerSwitch, humidity (%), targetHumidity, workMode, virtualLevel (mist
//   1-9 as the app shows it), waterLacksState (tank empty), waterTankLifted,
//   autoStopSwitch, autoStopState (1: paused, target reached), screenSwitch,
//   errorCode, nightLight {nightLightSwitch, brightness}
// ---------------------------------------------------------------------------

const MODES = ['auto', 'sleep', 'manual'];

export async function status(s) {
  const dev = await humidifier(s);
  if (!isOnline(dev)) return { humidifier: dev.deviceName, online: false };
  const [r, timers] = await Promise.all([call(s, dev, 'getHumidifierStatus'), call(s, dev, 'getTimerV2')]);
  const remain = timers?.timers?.[0]?.remain;
  return {
    humidifier: dev.deviceName,
    online: true,
    on: r.powerSwitch === 1,
    humidity: r.humidity ?? null,
    target: r.targetHumidity ?? null,
    mode: r.workMode ?? null,
    mist: r.virtualLevel ?? null,
    water: r.waterTankLifted === 1 ? 'tank removed' : r.waterLacksState === 1 ? 'empty' : 'ok',
    autoStop: r.autoStopSwitch === 1,
    targetReached: r.autoStopState === 1,
    display: r.screenSwitch === 1,
    nightLight: r.nightLight ? (r.nightLight.nightLightSwitch === 1 ? r.nightLight.brightness : 0) : null,
    timerMinutes: remain > 0 ? Math.ceil(remain / 60) : null,
    errorCode: r.errorCode || null,
  };
}

// ---------------------------------------------------------------------------
// Settings. The target humidity can be set only in auto mode and the mist level
// only in manual mode, so both switch the mode first when the humidifier says
// it is in another one, as picking them in the app does.
// ---------------------------------------------------------------------------

const onOff = (value, what) => {
  if (value !== 'on' && value !== 'off') throw new Error(`${what} is on or off`);
  return value === 'on' ? 1 : 0;
};

/** value as a whole number from min to max, else throws `message`. */
const number = (value, min, max, message) => {
  if (!/^\d+$/.test(value ?? '') || +value < min || +value > max) throw new Error(message);
  return +value;
};

/** Sends a setting; if the humidifier is in a mode that refuses it, switches to `mode` and sends it again. */
async function inMode(s, dev, mode, method, data) {
  try {
    await call(s, dev, method, data);
    return {};
  } catch (e) {
    if (![11016000, 11018000, 11022000].includes(e.code)) throw e;
    await call(s, dev, 'setHumidityMode', { workMode: mode });
    await call(s, dev, method, data);
    return { mode };
  }
}

export async function power(s, on) {
  await call(s, await humidifier(s), 'setSwitch', { powerSwitch: on ? 1 : 0, switchIdx: 0 });
  return { ok: true, on };
}

export async function humidity(s, value) {
  const target = number(value, 40, 80, 'Target humidity is a whole number from 40 to 80 (%)');
  const dev = await humidifier(s);
  return { ok: true, target, ...await inMode(s, dev, 'auto', 'setTargetHumidity', { targetHumidity: target }) };
}

export async function mist(s, value) {
  const level = number(value, 1, 9, 'Mist level is a whole number from 1 to 9');
  const dev = await humidifier(s);
  return { ok: true, mist: level, ...await inMode(s, dev, 'manual', 'setVirtualLevel', { levelIdx: 0, virtualLevel: level, levelType: 'mist' }) };
}

export async function mode(s, value) {
  if (!MODES.includes(value)) throw new Error(`mode is one of ${MODES.join(', ')}`);
  await call(s, await humidifier(s), 'setHumidityMode', { workMode: value });
  return { ok: true, mode: value };
}

export async function display(s, value) {
  const on = onOff(value, 'display');
  await call(s, await humidifier(s), 'setDisplay', { screenSwitch: on });
  return { ok: true, display: on === 1 };
}

export async function autoStop(s, value) {
  const on = onOff(value, 'autostop');
  await call(s, await humidifier(s), 'setAutoStopSwitch', { autoStopSwitch: on });
  return { ok: true, autoStop: on === 1 };
}

// setLightStatus sets switch and brightness together; with brightness 0 the
// humidifier keeps the light as it was, so "off" sends the current brightness.
export async function nightLight(s, value) {
  if (value !== 'off') number(value, 1, 100, 'nightlight is off or a brightness from 1 to 100');
  const dev = await humidifier(s);
  if (value === 'off') {
    const brightness = (await call(s, dev, 'getHumidifierStatus')).nightLight?.brightness || 100;
    await call(s, dev, 'setLightStatus', { nightLightSwitch: 0, brightness });
    return { ok: true, nightLight: 0 };
  }
  await call(s, dev, 'setLightStatus', { nightLightSwitch: 1, brightness: +value });
  return { ok: true, nightLight: +value };
}

// ---------------------------------------------------------------------------
// timer: one countdown that turns the humidifier off (addTimerV2 with a
// powerSwitch act of 0, total in seconds). getTimerV2 lists it, delTimerV2
// removes it. A new timer replaces the one running.
// ---------------------------------------------------------------------------

export async function timer(s, value) {
  if (value !== 'off') number(value, 1, 1440, 'timer is off or the minutes until off, 1 to 1440');
  const dev = await humidifier(s);
  for (const t of (await call(s, dev, 'getTimerV2'))?.timers ?? []) await call(s, dev, 'delTimerV2', { id: t.id });
  if (value === 'off') return { ok: true, timerMinutes: null };
  await call(s, dev, 'addTimerV2', { startAct: [{ type: 'powerSwitch', num: 0, act: 0 }], total: +value * 60 });
  return { ok: true, timerMinutes: +value };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/vesync.mjs <command> [args]
  devices                  devices on the VeSync account: name, model, id, online, supported
  status                   on, humidity, target, mode, mist, water, auto stop, display, night light, timer
  on | off                 turn the humidifier on or off
  humidity <40-80>         target humidity in %, in auto mode
  mist <1-9>               mist level, in manual mode
  mode <mode>              ${MODES.join(', ')}
  display <on|off>         the display
  autostop <on|off>        pause when the target humidity is reached
  nightlight <off|1-100>   night light off, or on at a brightness
  timer <minutes|off>      turn off after that many minutes, or cancel the timer`;

async function main([cmd, ...args]) {
  const commands = { // name: [required args, run]
    devices: [0, s => devices(s)],
    status: [0, s => status(s)],
    on: [0, s => power(s, true)],
    off: [0, s => power(s, false)],
    humidity: [1, s => humidity(s, args[0])],
    mist: [1, s => mist(s, args[0])],
    mode: [1, s => mode(s, args[0])],
    display: [1, s => display(s, args[0])],
    autostop: [1, s => autoStop(s, args[0])],
    nightlight: [1, s => nightLight(s, args[0])],
    timer: [1, s => timer(s, args[0])],
  };
  if (!Object.hasOwn(commands, cmd) || args.length < commands[cmd][0]) { console.error(USAGE); process.exit(1); }
  console.log(JSON.stringify(await commands[cmd][1](await login()), null, 2));
}

// Through a symlink (a linked skill folder), argv[1] is the link and import.meta.url the file it points to.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}
