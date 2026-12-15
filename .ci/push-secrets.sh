#!/usr/bin/env bash
# Copy secrets from a .env file up to an Infisical folder, from which pull-secrets.sh writes them on
# every machine.
#
#   .ci/push-secrets.sh <folder> <.env file> [KEY...]
#   .ci/push-secrets.sh /anthropic-billing anthropic-billing/.env
#   .ci/push-secrets.sh /icscards icscards/.env ICSCARDS_USERNAME ICSCARDS_PASSWORD
#
# With no KEYs it copies the keys the folder already holds: run it after a `login` that renewed a
# session kept in Infisical. Name KEYs to add new ones; a missing folder is created. Values are read
# as the skills read them, go to Infisical through a private temp file (never the command line), and
# are read back to check. Needs `infisical login` or a machine identity (see infisical.sh).
set -euo pipefail

CI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ $# -lt 2 ]; then
  sed -n '5,7s/^# *//p' "$0" >&2
  exit 2
fi
folder=$1 file=$2
shift 2
[ -f "$file" ] || { echo "No such file: $file" >&2; exit 1; }
source "$CI/infisical.sh"
umask 077
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

if ! inf export --path="$folder" --format=dotenv >"$TMP/before.env" 2>"$TMP/err"; then
  if ! grep -q 'not found' "$TMP/err"; then cat "$TMP/err" >&2; exit 1; fi
  parent=${folder%/*}
  inf secrets folders create --name="${folder##*/}" --path="${parent:-/}" >/dev/null
  echo "==> Created $folder"
fi

# Writes the keys' values from $file as single-quoted dotenv lines, which `secrets set --file` takes
# whole (unquoted, a # or // would start a comment), and prints the keys.
keys=$(node - "$file" "$TMP/before.env" "$TMP/push.env" "$@" <<'JS'
const { readFileSync, writeFileSync } = require('fs');
const { parseEnv } = require('util');
const [file, before, out, ...named] = process.argv.slice(2);
const fail = msg => { console.error(msg); process.exit(1); };
const env = parseEnv(readFileSync(file, 'utf8'));
const keys = named.length ? named : Object.keys(parseEnv(readFileSync(before, 'utf8')));
if (!keys.length) fail('The folder holds nothing yet: name the keys to copy');
const lines = keys.map(k => {
  const v = env[k];
  if (!v) fail(`${k} is missing or empty in ${file}`);
  if (/['\n\r]/.test(v)) fail(`${k} has a quote or a line break, which --file can't take: set it in the web app`);
  return `${k}='${v}'`;
});
writeFileSync(out, lines.join('\n') + '\n');
console.log(keys.join(' '));
JS
)

# `secrets set` prints the values it set, so its output goes nowhere.
inf secrets set --file="$TMP/push.env" --path="$folder" --type=shared >/dev/null

inf export --path="$folder" --format=dotenv >"$TMP/after.env"
node - "$file" "$TMP/after.env" $keys <<'JS'
const { readFileSync } = require('fs');
const { parseEnv } = require('util');
const [file, after, ...keys] = process.argv.slice(2);
const [local, remote] = [file, after].map(f => parseEnv(readFileSync(f, 'utf8')));
const bad = keys.filter(k => local[k] !== remote[k]);
if (bad.length) { console.error(`Infisical's value differs from ${file} for ${bad.join(', ')}`); process.exit(1); }
JS
echo "==> Copied $keys to $folder, checked"
