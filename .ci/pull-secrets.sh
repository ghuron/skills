#!/usr/bin/env bash
# Pull all secrets from Infisical and configure the local environment.
# Safe to re-run at any time to refresh credentials: it keeps what Infisical doesn't hold (see write_env).
set -euo pipefail

CI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(dirname "$CI")"
source "$CI/infisical.sh"
umask 077
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# Writes an Infisical path's secrets into <skill>/<file>. Infisical's keys replace the file's, and the
# file's other lines stay: sessions a skill saved for itself that are too short-lived or rotate too
# often for Infisical, and settings for this machine (a browser, a state folder). So a session renewed
# here survives a pull only if it isn't in Infisical; after a `login` that renews one that is, copy it
# up with push-secrets.sh. A missing or empty path is skipped, so one skill without secrets neither
# stops the run nor leaves an empty .env that makes its tests fail.
write_env() {
  local file="$REPO/$2" secrets kept
  if ! secrets=$(inf export --path="$1" --format=dotenv) || [ -z "$secrets" ]; then
    echo "==> Skipped $2: nothing at $1 in Infisical"
    return
  fi
  printf '%s\n' "$secrets" >"$TMP/new"
  [ -f "$file" ] || : >"$file"
  # The file minus the keys Infisical has, then Infisical's lines: how the skills save a session, too.
  awk 'NR == FNR { if (match($0, /^[A-Za-z_][A-Za-z0-9_]*=/)) set[substr($0, 1, RLENGTH - 1)]; next }
       !(match($0, /^[A-Za-z_][A-Za-z0-9_]*=/) && substr($0, 1, RLENGTH - 1) in set)' "$TMP/new" "$file" >"$TMP/kept"
  cat "$TMP/kept" "$TMP/new" >"$file"
  chmod 600 "$file"
  kept=$(sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$TMP/kept" | paste -sd' ')
  echo "==> Wrote $2${kept:+ (kept $kept)}"
}

# ---------------------------------------------------------------------------
# Credentials, as .env files in the skill folders (read by the skills and their tests)
# ---------------------------------------------------------------------------
# Not here: ah (AH_SESSION's refresh token changes on every renewal, so each machine signs in on its
# own, like OVpay's token in ~/.ovpay) and abn-amro (no credentials).
write_env /htm             htm/.env
write_env /magister_parent magister/.env
write_env /magister_child  magister/.child.env   # tests only
write_env /epson           epson/.env
write_env /ecovacs         ecovacs/.env
write_env /mova            mova/.env
write_env /vesync          vesync/.env
write_env /ovpay           ovpay/.env
write_env /budgetthuis     budgetthuis/.env
write_env /dunea           dunea/.env
write_env /vodafone        vodafone/.env
write_env /brex            brex/.env
write_env /centresuite     centresuite/.env   # the login; sessions last 15 minutes
write_env /icscards        icscards/.env      # the login; sessions last a few minutes
write_env /gmail           gmail/.env
write_env /anthropic-billing anthropic-billing/.env   # sessions for 7 and 28 days: push-secrets.sh after `login`
write_env /amex-atwork     amex-atwork/.env   # the login; sessions last 5 minutes

# ---------------------------------------------------------------------------
# System secrets
# ---------------------------------------------------------------------------
echo "==> Loading system secrets"
GITHUB_TOKEN=$(inf secrets get GITHUB_TOKEN --path=/ --plain)
GIT_USER_NAME=$(inf secrets get GIT_USER_NAME --path=/ --plain)
GIT_USER_EMAIL=$(inf secrets get GIT_USER_EMAIL --path=/ --plain)

echo "==> Configuring git"
git config --global user.name  "$GIT_USER_NAME"
git config --global user.email "$GIT_USER_EMAIL"
if [ -n "$GITHUB_TOKEN" ]; then
  git config --global credential.helper store
  printf 'https://%s:%s@github.com\n' "$GIT_USER_NAME" "$GITHUB_TOKEN" > ~/.git-credentials
  chmod 600 ~/.git-credentials
else
  echo "    No GITHUB_TOKEN in Infisical: keeping the existing git credentials"
fi

echo ""
echo "Secrets pulled. Environment is ready."
