# Sourced by pull-secrets.sh and push-secrets.sh: the Infisical project, and a login for scripts.

INFISICAL_PROJECT_ID="d56a074c-446e-466b-a6ba-91284fe0a42b"
INFISICAL_DOMAIN="https://eu.infisical.com/api"
INFISICAL_ENV="dev"

# With a machine identity's INFISICAL_UNIVERSAL_AUTH_CLIENT_ID and _CLIENT_SECRET set (cron env), log
# in without a browser; INFISICAL_TOKEN is then used by every later infisical call. Without
# them the CLI uses the session from an interactive `infisical login --domain=<the domain above>`.
if [ -z "${INFISICAL_TOKEN:-}" ] && [ -n "${INFISICAL_UNIVERSAL_AUTH_CLIENT_ID:-}" ]; then
  INFISICAL_TOKEN=$(infisical login --method=universal-auth --domain="$INFISICAL_DOMAIN" --silent --plain)
  export INFISICAL_TOKEN
fi

# An infisical command on the project, e.g. `inf export --path=/htm --format=dotenv`.
inf() {
  infisical "$@" \
    --projectId="$INFISICAL_PROJECT_ID" \
    --domain="$INFISICAL_DOMAIN" \
    --env="$INFISICAL_ENV" \
    --silent
}
