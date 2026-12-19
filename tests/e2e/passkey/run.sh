#!/usr/bin/env bash
# Passkeys, passwords and recovery end to end, with a software authenticator in place of a phone.
#
# Usage: tests/e2e/passkey/run.sh
#
# Starts `omzero serve` from this checkout at https://localhost:$OMZ_E2E_PORT on a new database and a Keycloak
# realm of its own, runs passkey_e2e.py against it, then removes both. See README.md next to this script.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
ADMIN_DSN=${OMZ_E2E_DATABASE_URL:-${OMZ_TEST_DATABASE_URL:-}}
KC_URL=${OMZ_E2E_KEYCLOAK_URL:-}
KC_USER=${OMZ_E2E_KEYCLOAK_ADMIN_USER:-admin}
KC_PASSWORD=${OMZ_E2E_KEYCLOAK_ADMIN_PASSWORD:-}
PORT=${OMZ_E2E_PORT:-37443}
RUN=${OMZ_E2E_RUN:-$(date +%s)}
STATE=${OMZ_E2E_STATE:-$HERE/.state}/$RUN
BASE="https://localhost:$PORT"
REALM="omz-passkey-e2e-$RUN"
DATABASE="omz_passkey_e2e_$RUN"
ADMIN_EMAIL=grace.$RUN@example.com
ADMIN_PASSWORD=$(openssl rand -hex 12)

die() {
  echo "run.sh: $*" >&2
  exit 2
}
[[ -n "$ADMIN_DSN" ]] || die "set OMZ_E2E_DATABASE_URL to a PostgreSQL URL that may create databases"
[[ -n "$KC_URL" && -n "$KC_PASSWORD" ]] || die "set OMZ_E2E_KEYCLOAK_URL and OMZ_E2E_KEYCLOAK_ADMIN_PASSWORD"
for tool in curl jq openssl psql python3 bun; do
  command -v "$tool" >/dev/null || die "$tool is not on PATH"
done
python3 -c 'import cryptography, requests, tomllib' 2>/dev/null ||
  die "python3 needs requests and cryptography (or run under: uv run --with requests --with cryptography)"

(cd "$ROOT/server" && timeout 300 bun install --frozen-lockfile >/dev/null)
if [[ -z "${OMZERO:-}" ]]; then
  TRIPLE="$(uname -m)-unknown-linux-gnu"
  (cd "$ROOT/server" && timeout 900 bun build/compile.ts --target "$TRIPLE" >/dev/null)
  OMZERO="$ROOT/dist/bin-$TRIPLE/omzero"
fi
mkdir -p "$STATE/data" "$STATE/config" "$STATE/cache"
chmod 700 "$STATE"

DSN=$(python3 -c 'import sys, urllib.parse as u; p = u.urlsplit(sys.argv[1]); print(u.urlunsplit(p._replace(path="/" + sys.argv[2])))' \
  "$ADMIN_DSN" "$DATABASE")
psql -q "$ADMIN_DSN" -c "CREATE DATABASE $DATABASE"

kc_token() {
  curl -sS --fail -d client_id=admin-cli -d grant_type=password --data-urlencode "username=$KC_USER" \
    --data-urlencode "password=$KC_PASSWORD" "$KC_URL/realms/master/protocol/openid-connect/token" | jq -r .access_token
}

SERVER=""
cleanup() {
  [[ -n "$SERVER" ]] && kill "$SERVER" 2>/dev/null && wait "$SERVER" 2>/dev/null
  if [[ -z "${OMZ_E2E_KEEP:-}" ]]; then
    curl -sS -o /dev/null -X DELETE -H "Authorization: Bearer $(kc_token)" "$KC_URL/admin/realms/$REALM" || true
    psql -q "$ADMIN_DSN" -c "DROP DATABASE IF EXISTS $DATABASE WITH (FORCE)" || true
  fi
}
trap cleanup EXIT

cat >"$STATE/server.toml" <<EOF
listen = "127.0.0.1:$PORT"
data_dir = "$STATE/data"
database_url = "$DSN"

[keycloak]
url = "$KC_URL"
admin_user = "$KC_USER"
admin_password = "$KC_PASSWORD"
EOF
chmod 600 "$STATE/server.toml"

echo "== preparing the database and realm $REALM"
OMZ_E2E_REALM=$REALM OMZ_E2E_PUBLIC_URL=$BASE OMZ_E2E_ADMIN_EMAIL=$ADMIN_EMAIL OMZ_E2E_ADMIN_PASSWORD=$ADMIN_PASSWORD \
  timeout 300 bun "$HERE/setup.ts" "$STATE/server.toml"

echo "== starting the server at $BASE (log: $STATE/server.log)"
OMZ_PUBLIC_IP=none "$OMZERO" serve --config "$STATE/server.toml" >"$STATE/server.log" 2>&1 &
SERVER=$!
for _ in $(seq 1 60); do
  curl -sk --max-time 2 "$BASE/api/auth/providers" | jq -e '.passkey == true' >/dev/null 2>&1 && break
  kill -0 "$SERVER" 2>/dev/null || { tail -n 20 "$STATE/server.log"; die "the server stopped"; }
  sleep 1
done

XDG_CONFIG_HOME="$STATE/config" XDG_CACHE_HOME="$STATE/cache" OMZERO="$OMZERO" OMZ_E2E_BASE="$BASE" OMZ_E2E_CONFIG="$STATE/server.toml" \
  OMZ_E2E_ADMIN_EMAIL="$ADMIN_EMAIL" OMZ_E2E_ADMIN_PASSWORD="$ADMIN_PASSWORD" OMZ_E2E_RUN="$RUN" \
  python3 "$HERE/passkey_e2e.py"
