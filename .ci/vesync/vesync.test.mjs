/**
 * Integration tests for vesync.mjs
 * Run: node --test vesync.test.mjs   (reads VESYNC_EMAIL and VESYNC_PASSWORD from vesync/.env)
 *
 * Read-only: nothing here changes the humidifier. Asserts the shape of the reading
 * commands' output against the live account, and that bad arguments are rejected
 * before anything is sent to the humidifier.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const DIR = dirname(fileURLToPath(import.meta.url));
const CLI = join(DIR, '../../vesync/scripts/vesync.mjs');

function parseEnvFile(path) {
  const vars = {};
  if (!existsSync(path)) return vars;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([^=#][^=]*)=(.*)$/);
    if (m) vars[m[1].trim()] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return vars;
}

const ENV = { ...process.env, ...parseEnvFile(join(DIR, '../../vesync/.env')) };
const skip = !(ENV.VESYNC_EMAIL && ENV.VESYNC_PASSWORD) && 'no VESYNC_EMAIL/VESYNC_PASSWORD';

function run(args, env = ENV) {
  return spawnSync('node', [CLI, ...args], { encoding: 'utf8', env, timeout: 60_000 });
}

function runCLI(args) {
  const r = run(args);
  assert.equal(r.status, 0, `CLI exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

test('no credentials: fails and names the variables', () => {
  const r = run(['status'], { ...ENV, VESYNC_EMAIL: '', VESYNC_PASSWORD: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /VESYNC_EMAIL and VESYNC_PASSWORD/);
});

test('unknown command: prints usage', () => {
  const r = run(['notacommand']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: node scripts\/vesync\.mjs/);
});

test('devices: at least one supported humidifier, with name, model, id and online', { skip }, () => {
  const list = runCLI(['devices']);
  assert.ok(list.some(d => d.supported), 'expected a supported humidifier');
  for (const d of list) {
    assert.equal(typeof d.name, 'string');
    assert.equal(typeof d.model, 'string');
    assert.ok(d.id);
    assert.equal(typeof d.online, 'boolean');
    assert.equal(d.supported, /^LUH-M101S-/.test(d.model));
  }
});

test('status: humidity, settings, water and timer', { skip }, () => {
  const s = runCLI(['status']);
  assert.equal(typeof s.humidifier, 'string');
  if (!s.online) return; // nothing else to check on an offline humidifier
  assert.equal(typeof s.on, 'boolean');
  assert.ok(s.humidity >= 0 && s.humidity <= 100, `humidity ${s.humidity}`);
  assert.ok(s.target >= 40 && s.target <= 80, `target ${s.target}`);
  assert.ok(['auto', 'sleep', 'manual'].includes(s.mode), `unexpected mode ${s.mode}`);
  assert.ok(Number.isInteger(s.mist) && s.mist >= 1 && s.mist <= 9, `mist ${s.mist}`);
  assert.ok(['ok', 'empty', 'tank removed'].includes(s.water), `water ${s.water}`);
  for (const k of ['autoStop', 'targetReached', 'display']) assert.equal(typeof s[k], 'boolean', k);
  assert.ok(s.nightLight === null || (s.nightLight >= 0 && s.nightLight <= 100), `nightLight ${s.nightLight}`);
  assert.ok(s.timerMinutes === null || s.timerMinutes > 0, `timerMinutes ${s.timerMinutes}`);
  assert.ok(s.errorCode === null || Number.isInteger(s.errorCode));
});

// Fail on the argument checks, before anything is sent to the humidifier.
for (const [args, message] of [
  [['humidity', '90'], /Target humidity is a whole number from 40 to 80/],
  [['mist', '0'], /Mist level is a whole number from 1 to 9/],
  [['mode', 'turbo'], /mode is one of auto, sleep, manual/],
  [['display', 'dim'], /display is on or off/],
  [['nightlight', '101'], /nightlight is off or a brightness from 1 to 100/],
  [['timer', '0'], /timer is off or the minutes until off/],
]) {
  test(`${args.join(' ')}: rejected, humidifier unchanged`, { skip }, () => {
    const r = run(args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, message);
  });
}
