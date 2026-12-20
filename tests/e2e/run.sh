#!/usr/bin/env bash
# End-to-end checks of an Omegastar Zero server, the way an admin, a member and an agent use it.
#
# Usage: tests/e2e/run.sh <server-address> <postgres-url>
#
# The server must be installed (`omzero install`). If it is still in setup mode, the script finishes setup
# with the `omzero setup` commands; otherwise it signs in as the admin from an earlier run. Then it checks
# every module over the HTTP API, the CLI and MCP, and prints PASS or FAIL per module.
# See tests/e2e/README.md for the environment variables.
set -uo pipefail

usage() {
  echo "usage: tests/e2e/run.sh <server-address> <postgres-url>" >&2
  exit 2
}
[[ $# -eq 2 ]] || usage

HOST=$1
DSN=$2
PORT=${OMZ_E2E_PORT:-7443}
BASE="https://$HOST:$PORT"
OMZERO=${OMZERO:-omzero}
UPSTREAM=${OMZ_E2E_UPSTREAM:-https://httpbin.org}
SSH_TARGET=${OMZ_E2E_SSH:-root@$HOST}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
STATE=${OMZ_E2E_STATE:-$HERE/.state}
RUN=${OMZ_E2E_RUN:-$(date +%s)}

for tool in curl jq openssl "$OMZERO"; do
  command -v "$tool" >/dev/null || { echo "run.sh: $tool is not on PATH" >&2; exit 2; }
done
mkdir -p "$STATE"
chmod 700 "$STATE"
# Profiles go to a directory of their own, so the run never touches your own omzero profiles.
export XDG_CONFIG_HOME="$STATE/config"
unset OMZ_PROFILE OMZ_URL OMZ_API_KEY OMZ_FINGERPRINT

secret() {
  [[ -f "$STATE/$1" ]] || openssl rand -hex 12 >"$STATE/$1"
  cat "$STATE/$1"
}
ADMIN_NAME=${OMZ_E2E_ADMIN_NAME:-Ada Example}
ADMIN_EMAIL=${OMZ_E2E_ADMIN_EMAIL:-admin@example.com}
ADMIN_PASSWORD=${OMZ_E2E_ADMIN_PASSWORD:-$(secret admin-password)}
MEMBER_NAME="Sam Member $RUN"
MEMBER_EMAIL="member.$RUN@example.com"
MEMBER_PASSWORD=$(openssl rand -hex 12)
UPSTREAM_SECRET="e2e-secret-$RUN"
# A 64x64 PNG for the photo upload.
PHOTO_PNG='iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAABGUlEQVR42u2ZPQ7CMAyFU6t3QZwNiZ0TsCNxJ3YGxMxFGFiQ+Gnj95I4yvNIkf19sRvSMl2uj9RzWOo8JCABCUhAAhKQQMuYC+Xdpvvnh7e06UDgK/r7Ja7GXAe9nIZVpnd/v6yAj4biYK3oWQ7D/w7gSwhmGLsDrJ0EyaOzkAQkIIGOBVgnSiTP8COENwHMoJsYW0K8gdbwLqTsAbQRyqVh7WDMh/oX0+LRMu5biUWNPt4LlWPVNhoyiozQbn/4del8OnJrTaw/uv9AF5UhCDjQiRqQAIhO0bAI9Eg2Twe46GArLBS9I7+FondUsWj0ubWGOUrUXP6sihaTfn3dAUao1fKvrK7ngeACbednDYNGSAISkIAEoHgCVgZUHsrjLdwAAAAASUVORK5CYII='

# ---- reporting -------------------------------------------------------------------------------------------

MODULE=""
MODULES=()
FAILED_MODULES=()
FAILURES=0

module() {
  MODULE=$1
  MODULES+=("$1")
  printf '\n== %s\n' "$1"
}

ok() { printf '  ok    %s\n' "$1"; }

fail() {
  printf '  FAIL  %s\n' "$1"
  FAILURES=$((FAILURES + 1))
  case " ${FAILED_MODULES[*]-} " in
    *" $MODULE "*) ;;
    *) FAILED_MODULES+=("$MODULE") ;;
  esac
}

# check <what> <command…>: passes when the command exits 0; shows the end of its output when it does not.
check() {
  local what=$1 out
  shift
  if out=$("$@" 2>&1); then
    ok "$what"
  else
    fail "$what"
    printf '%s\n' "$out" | tail -n 6 | sed 's/^/        /'
  fi
}

# expect <what> <jq filter> <json>: passes when the filter is true for the JSON.
expect() {
  if jq -e "$2" >/dev/null 2>&1 <<<"$3"; then
    ok "$1"
  else
    fail "$1"
    printf '%s\n' "$3" | head -c 600 | sed 's/^/        /'
    echo
  fi
}

die() {
  fail "$1"
  summary
  exit 1
}

summary() {
  printf '\n== summary (run %s, %s)\n' "$RUN" "$BASE"
  local m
  for m in "${MODULES[@]-}"; do
    [[ -n "$m" ]] || continue
    case " ${FAILED_MODULES[*]-} " in
      *" $m "*) printf '  FAIL  %s\n' "$m" ;;
      *) printf '  PASS  %s\n' "$m" ;;
    esac
  done
  printf '%d failed check(s)\n' "$FAILURES"
}

# ---- clients ---------------------------------------------------------------------------------------------

# omz <profile> <args…>: the CLI as one profile, answering JSON.
omz() {
  local profile=$1
  shift
  OMZ_PROFILE=$profile timeout 120 "$OMZERO" --json "$@"
}

profile_value() {
  sed -n "/^\[profiles\.$1\]/,/^\[/p" "$XDG_CONFIG_HOME/omegastar-zero/profiles.toml" |
    sed -n "s/^$2 = \"\(.*\)\"$/\1/p" | head -n 1
}

# http <token> <method> <path> [curl args…]: a request with a bearer token.
# pin_check compares the server's certificate with the pinned fingerprint first, so curl may skip CA validation.
http() {
  local token=$1 method=$2 path=$3
  shift 3
  timeout 120 curl -sS -k --max-time 110 -X "$method" -H "Authorization: Bearer $token" "$@" "$BASE$path"
}

json_http() {
  local token=$1 method=$2 path=$3 body=${4:-}
  if [[ -n "$body" ]]; then
    http "$token" "$method" "$path" -H 'Content-Type: application/json' --data "$body"
  else
    http "$token" "$method" "$path"
  fi
}

# status_of <token> <method> <path> [json]: only the HTTP status code.
status_of() {
  local token=$1 method=$2 path=$3 body=${4:-}
  if [[ -n "$body" ]]; then
    http "$token" "$method" "$path" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' --data "$body"
  else
    http "$token" "$method" "$path" -o /dev/null -w '%{http_code}'
  fi
}

served_fingerprint() {
  openssl s_client -connect "$HOST:$PORT" -servername "$HOST" </dev/null 2>/dev/null |
    openssl x509 -outform DER 2>/dev/null | openssl dgst -sha256 -r | cut -d' ' -f1
}

pin_check() {
  local pinned served
  pinned=$(profile_value "$1" fingerprint)
  served=$(served_fingerprint)
  [[ -n "$pinned" && "$pinned" == "$served" ]] || { echo "pinned '$pinned', served '$served'"; return 1; }
}

session_for() {
  json_http "" POST /api/auth/login "$(jq -n --arg e "$1" --arg p "$2" '{email: $e, password: $p}')" | jq -r '.session // empty'
}

# ---- setup -----------------------------------------------------------------------------------------------

module setup
setup_state=$(timeout 30 curl -sS -k --max-time 20 "$BASE/api/setup/state" 2>/dev/null || true)
if jq -e '.done == false' >/dev/null 2>&1 <<<"$setup_state"; then
  code=${OMZ_E2E_PAIRING_CODE:-}
  if [[ -z "$code" ]]; then
    code=$(timeout 60 ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_TARGET" 'sudo omzero pair' 2>/dev/null | tr -d '\r' | grep -o 'OMZ1-[A-Za-z0-9_-]*' | head -n 1)
  fi
  [[ -n "$code" ]] || die "pairing code: set OMZ_E2E_PAIRING_CODE or OMZ_E2E_SSH (ssh as $SSH_TARGET failed)"
  check "pair with the server" timeout 60 "$OMZERO" setup pair "$code" --profile e2e-admin
  check "the served certificate matches the pairing code" pin_check e2e-admin
  wait_for() {
    local want=$1 state
    for _ in $(seq 1 180); do
      state=$(OMZ_PROFILE=e2e-admin timeout 1900 "$OMZERO" --json setup status --wait --timeout 1800 | tail -n 1)
      if jq -e '[.steps[] | select(.status == "failed")] | length > 0' >/dev/null 2>&1 <<<"$state"; then
        echo "$state"
        return 1
      fi
      jq -e --arg w "$want" '(.needs == $w) or ($w == "done" and .done == true)' >/dev/null 2>&1 <<<"$state" && return 0
      sleep 5
    done
    echo "$state"
    return 1
  }
  if jq -e '.needs == "database"' >/dev/null 2>&1 <<<"$setup_state"; then
    check "database" omz e2e-admin setup database "$DSN"
  fi
  check "services start and ask for a domain" wait_for domain
  check "skip the domain" omz e2e-admin setup domain --skip
  check "sso asked next" wait_for sso
  check "leave single sign-on for later" omz e2e-admin setup sso --skip
  check "admin asked next" wait_for admin
  check "create the first admin" env OMZ_PASSWORD="$ADMIN_PASSWORD" OMZ_PROFILE=e2e-admin timeout 120 "$OMZERO" setup admin --name "$ADMIN_NAME" --email "$ADMIN_EMAIL"
  check "setup done" wait_for "done"
else
  ok "the server is already set up; signing in as $ADMIN_EMAIL"
  fingerprint=${OMZ_E2E_FINGERPRINT:-$(served_fingerprint)}
  check "admin signs in with the CLI" env OMZ_PASSWORD="$ADMIN_PASSWORD" timeout 60 "$OMZERO" login --url "$BASE" --fingerprint "$fingerprint" --email "$ADMIN_EMAIL" --profile e2e-admin
  check "the served certificate matches the profile" pin_check e2e-admin
fi
ADMIN_KEY=$(profile_value e2e-admin api_key)
[[ -n "$ADMIN_KEY" ]] || die "no admin API key in the e2e-admin profile"
FINGERPRINT=$(profile_value e2e-admin fingerprint)
ADMIN_SESSION=$(session_for "$ADMIN_EMAIL" "$ADMIN_PASSWORD")
[[ -n "$ADMIN_SESSION" ]] || die "admin password sign-in"
expect "healthz answers ready" '.ok == true and .mode == "ready"' "$(timeout 30 curl -sS -k --max-time 20 "$BASE/healthz")"
me=$(omz e2e-admin api GET /api/me)
expect "the admin key belongs to $ADMIN_EMAIL with the admin role" ".email == \"$ADMIN_EMAIL\" and (.roles | index(\"admin\") != null)" "$me"
ADMIN_ID=$(jq -r '.id' <<<"$me")
expect "the web app is served" 'test("<div id=\"root\"")' "$(timeout 30 curl -sS -k --max-time 20 "$BASE/" | jq -Rs .)"

# ---- people ----------------------------------------------------------------------------------------------

module people
dept=$(omz e2e-admin people departments create --data "$(jq -n --arg n "Engineering $RUN" '{name: $n, description: "Builds the product."}')")
expect "create a department" '.id != null' "$dept"
DEPT_ID=$(jq -r '.id // empty' <<<"$dept")
team=$(omz e2e-admin people teams create --data "$(jq -n --arg n "Platform $RUN" --arg lead "$ADMIN_ID" '{name: $n, description: "Server and data.", lead_id: $lead}')")
expect "create a team led by the admin" ".lead_id == \"$ADMIN_ID\"" "$team"
TEAM_ID=$(jq -r '.id // empty' <<<"$team")
person=$(omz e2e-admin people create --data "$(jq -n --arg n "$MEMBER_NAME" --arg e "$MEMBER_EMAIL" --arg p "$MEMBER_PASSWORD" \
  --arg d "Engineering $RUN" --arg t "$TEAM_ID" --arg m "$ADMIN_ID" \
  '{name: $n, email: $e, password: $p, roles: ["member"], title: "Platform Engineer", department: $d, team_ids: [$t], manager_id: $m}')")
expect "add a person with a department, a team and a manager" ".email == \"$MEMBER_EMAIL\" and .manager_id == \"$ADMIN_ID\" and .department_id == \"$DEPT_ID\" and (.team_ids | index(\"$TEAM_ID\") != null)" "$person"
MEMBER_ID=$(jq -r '.id // empty' <<<"$person")
expect "the directory finds the person" "[.items[] | select(.id == \"$MEMBER_ID\")] | length == 1" "$(omz e2e-admin people list --q "$RUN")"
expect "teams come as a list page" '(.items | type) == "array" and has("next_cursor")' "$(omz e2e-admin api GET /api/v1/people/teams)"
expect "departments come as a list page" "[.items[] | select(.id == \"$DEPT_ID\")] | length == 1" "$(omz e2e-admin api GET /api/v1/people/departments)"
expect "the team lists the person" "([.items[] | select(.id == \"$MEMBER_ID\")] | length == 1) and .next_cursor == null" "$(omz e2e-admin api GET "/api/v1/people/teams/$TEAM_ID/members")"
expect "the org chart puts the person under the admin" "[.. | objects | select(.person?.id? == \"$ADMIN_ID\") | .. | objects | select(.id? == \"$MEMBER_ID\")] | length >= 1" "$(omz e2e-admin api GET /api/v1/people/org-chart)"
photo="$STATE/photo.png"
printf '%s' "$PHOTO_PNG" | openssl base64 -d -A >"$photo"
expect "upload a photo" '.content_type == "image/png" and .version >= 1' "$(http "$ADMIN_KEY" POST "/api/v1/people/$MEMBER_ID/photo" -F "file=@$photo;type=image/png")"
expect "upload a photo with the CLI" '.content_type == "image/png" and .version >= 2' "$(omz e2e-admin people photo-upload "$MEMBER_ID" --file "file=@$photo")"
check "the photo is served as a PNG" sh -c "[ \"\$(curl -sS -k --max-time 30 -o /dev/null -w '%{content_type}' -H 'Authorization: Bearer $ADMIN_KEY' '$BASE/api/v1/people/$MEMBER_ID/photo')\" = image/png ]"
check "the member signs in with the CLI" env OMZ_PASSWORD="$MEMBER_PASSWORD" timeout 60 "$OMZERO" login --url "$BASE" --fingerprint "$FINGERPRINT" --email "$MEMBER_EMAIL" --profile e2e-member
MEMBER_KEY=$(profile_value e2e-member api_key)
MEMBER_SESSION=$(session_for "$MEMBER_EMAIL" "$MEMBER_PASSWORD")
[[ -n "$MEMBER_KEY" && -n "$MEMBER_SESSION" ]] || die "member credentials"
expect "the photo shows in the member's own account" ".photo_url == \"/api/v1/people/$MEMBER_ID/photo\"" "$(omz e2e-member api GET /api/me)"
check "the member removes their photo" omz e2e-member api DELETE "/api/v1/people/$MEMBER_ID/photo"
expect "without a photo the account has no photo_url" '.photo_url == null' "$(omz e2e-member api GET /api/me)"
expect "the member uploads a photo of their own" '.version >= 3' "$(http "$MEMBER_KEY" POST "/api/v1/people/$MEMBER_ID/photo" -F "file=@$photo;type=image/png")"
expect "the account has its photo again" '.photo_url != null' "$(omz e2e-member api GET /api/me)"
expect "the member edits their own profile" '.pronouns == "they/them" and .location == "Remote"' \
  "$(omz e2e-member api PATCH "/api/v1/people/$MEMBER_ID" --data '{"pronouns": "they/them", "location": "Remote"}')"
expect "the member may not edit someone else" 'tostring == "403"' "$(status_of "$MEMBER_KEY" PATCH "/api/v1/people/$ADMIN_ID" '{"title": "x"}')"
expect "the member may not add people" 'tostring == "403"' "$(status_of "$MEMBER_KEY" POST /api/v1/people '{"name": "x", "email": "x@example.com"}')"
expect "the admin edits the person" '.title == "Senior Platform Engineer"' \
  "$(omz e2e-admin api PATCH "/api/v1/people/$MEMBER_ID" --data '{"title": "Senior Platform Engineer"}')"

# ---- access ----------------------------------------------------------------------------------------------

module access
expect "the permission catalog lists module permissions" 'tostring | test("people:read") and test("platform:write")' "$(omz e2e-admin api GET /api/v1/access/permissions)"
ROLE="builders-$RUN"
expect "create a custom role" ".name == \"$ROLE\"" \
  "$(omz e2e-admin api POST /api/v1/access/roles --data "$(jq -n --arg n "$ROLE" '{name: $n, description: "Builds config APIs and pages.", permissions: ["platform:read", "platform:write"]}')")"
expect "a member cannot use the builder yet" 'tostring == "403"' "$(status_of "$MEMBER_KEY" GET /api/v1/platform/apis)"
check "assign the role to the member" omz e2e-admin api PUT "/api/v1/access/users/$MEMBER_ID/roles" --data "$(jq -n --arg r "$ROLE" '{roles: ["member", $r]}')"
expect "effective access includes the role's permissions" '.permissions | index("platform:write") != null' "$(omz e2e-admin api GET "/api/v1/access/users/$MEMBER_ID/roles")"
expect "the member can use the builder now" 'tostring == "200"' "$(status_of "$MEMBER_SESSION" GET /api/v1/platform/apis)"
DOCS_ROLE="editors-$RUN"
check "create a second role" omz e2e-admin api POST /api/v1/access/roles --data "$(jq -n --arg n "$DOCS_ROLE" '{name: $n, description: "Runs docs spaces.", permissions: ["docs:admin"]}')"
group=$(omz e2e-admin api POST /api/v1/access/groups --data "$(jq -n --arg n "editors-$RUN" '{name: $n}')")
expect "create a group" '.id != null' "$group"
GROUP_ID=$(jq -r '.id // empty' <<<"$group")
check "give the group the role" omz e2e-admin api PUT "/api/v1/access/groups/$GROUP_ID/roles" --data "$(jq -n --arg r "$DOCS_ROLE" '{roles: [$r]}')"
check "add the member to the group" omz e2e-admin api PUT "/api/v1/access/groups/$GROUP_ID/members/$MEMBER_ID"
expect "the group lists the member" "tostring | test(\"$MEMBER_ID\")" "$(omz e2e-admin api GET "/api/v1/access/groups/$GROUP_ID/members")"
expect "effective access includes permissions from the group" '.permissions | index("docs:admin") != null' "$(omz e2e-admin api GET "/api/v1/access/users/$MEMBER_ID/roles")"

# ---- API keys --------------------------------------------------------------------------------------------

module keys
key=$(omz e2e-member api POST /api/keys --data '{"name": "e2e build agent", "scopes": ["member"]}')
expect "the member creates a scoped key" '.token != null and .id != null' "$key"
KEY_ID=$(jq -r '.id // empty' <<<"$key")
KEY_TOKEN=$(jq -r '.token // empty' <<<"$key")
expect "the key works" ".email == \"$MEMBER_EMAIL\"" "$(json_http "$KEY_TOKEN" GET /api/me)"
expect "the key is limited to its scope" 'tostring == "403"' "$(status_of "$KEY_TOKEN" GET /api/v1/platform/apis)"
expect "the key is listed" "tostring | test(\"$KEY_ID\")" "$(omz e2e-member api GET /api/keys)"
check "revoke the key" omz e2e-member api DELETE "/api/keys/$KEY_ID"
expect "a revoked key is refused" 'tostring == "401"' "$(status_of "$KEY_TOKEN" GET /api/me)"

# ---- connections -----------------------------------------------------------------------------------------

module connections
SLUG="echo-$RUN"
conn=$(omz e2e-admin api POST /api/v1/connections --data "$(jq -n --arg s "$SLUG" --arg u "$UPSTREAM" \
  '{name: "Echo service", slug: $s, description: "A public HTTP echo service.", base_url: $u, auth_kind: "header", auth_parameter: "X-Api-Key"}')")
expect "add a connection with a header credential" ".slug == \"$SLUG\" and .auth_kind == \"header\"" "$conn"
check "store the upstream secret" omz e2e-admin api PUT "/api/v1/connections/$SLUG/secret" --data "$(jq -n --arg s "$UPSTREAM_SECRET" '{secret: $s}')"
expect "the member sees it in the catalogue without access" "[.items[] | select(.slug == \"$SLUG\" and .my_access == null)] | length == 1" "$(omz e2e-member api GET /api/v1/connections)"
expect "without a grant the proxy refuses" 'tostring == "403"' "$(status_of "$MEMBER_KEY" GET "/api/v1/connections/$SLUG/proxy/headers")"
request=$(omz e2e-member api POST /api/v1/connections/requests --data "$(jq -n --arg s "$SLUG" '{connection_slug: $s, level: "read", reason: "Testing webhooks."}')")
expect "the member asks for access" '.status == "pending"' "$request"
REQUEST_ID=$(jq -r '.id // empty' <<<"$request")
expect "the admin sees the request" "[.items[] | select(.id == \"$REQUEST_ID\")] | length == 1" "$(omz e2e-admin api GET /api/v1/connections/requests)"
expect "the admin approves it" '.status == "approved" or .level == "read"' "$(omz e2e-admin api POST "/api/v1/connections/requests/$REQUEST_ID/approve" --data '{}')"
expect "the member has read access" "[.items[] | select(.connection_slug == \"$SLUG\" and .level == \"read\")] | length == 1" "$(omz e2e-member api GET /api/v1/connections/my-access)"
echoed=$(http "$MEMBER_KEY" GET "/api/v1/connections/$SLUG/proxy/headers?e2e=$RUN")
expect "a call through the proxy carries the upstream secret" "[.headers | to_entries[] | select((.key | ascii_downcase) == \"x-api-key\") | .value] == [\"$UPSTREAM_SECRET\"]" "$echoed"
expect "the caller never sends the secret" '[.headers | to_entries[] | select((.key | ascii_downcase) == "authorization")] | length == 0' "$echoed"
expect "the call log records the call" "[.items[] | select(.connection_slug == \"$SLUG\" and .actor_id == \"$MEMBER_ID\")] | length >= 1" "$(omz e2e-admin api GET /api/v1/connections/call-log)"

# ---- passwords -------------------------------------------------------------------------------------------

module passwords
check "the vault server is up" sh -c "[ \"\$(curl -sS -k --max-time 30 -o /dev/null -w '%{http_code}' '$BASE/vault/alive')\" = 200 ]"
expect "the vault belongs to a signed-in person, not a key" 'tostring == "400"' "$(status_of "$ADMIN_KEY" GET /api/v1/passwords/status)"
expect "the admin enrolls" ".email == \"$ADMIN_EMAIL\" and .can_admin == true" "$(json_http "$ADMIN_SESSION" POST /api/v1/passwords/enroll)"
expect "the member enrolls" ".email == \"$MEMBER_EMAIL\" and .can_admin == false and .in_shared == false" "$(json_http "$MEMBER_SESSION" POST /api/v1/passwords/enroll)"
expect "the admin lists vault accounts" "tostring | test(\"$MEMBER_EMAIL\")" "$(json_http "$ADMIN_SESSION" GET /api/v1/passwords/members)"
expect "a member cannot list vault accounts" 'tostring == "403"' "$(status_of "$MEMBER_SESSION" GET /api/v1/passwords/members)"

# ---- chat ------------------------------------------------------------------------------------------------

module chat
info=$(omz e2e-admin chat info)
expect "the admin has a chat account" '.zulip_user_id > 0' "$info"
ADMIN_ZULIP=$(jq -r '.zulip_user_id // 0' <<<"$info")
expect "the member has a chat account" '.zulip_user_id > 0' "$(omz e2e-member chat info)"
expect "channels are listed" '.body.streams | length > 0' "$(omz e2e-member chat channels)"
TOPIC="e2e $RUN"
TEXT="Hello from the end-to-end run $RUN"
expect "the admin posts to #general" '.body.result == "success"' \
  "$(omz e2e-admin chat send --data "$(jq -n --arg t "$TOPIC" --arg c "$TEXT" '{to: {type: "channel", name: "general"}, topic: $t, content: $c}')")"
narrow=$(jq -nc --arg t "$TOPIC" '[{operator: "channel", operand: "general"}, {operator: "topic", operand: $t}]')
expect "the member reads it" "[.body.messages[] | select(.content | test(\"$RUN\"))] | length == 1" \
  "$(omz e2e-member chat messages --data "$(jq -n --arg n "$narrow" '{narrow: $n, anchor: "newest", num: 20}')")"
expect "the member sends the admin a direct message" '.body.result == "success"' \
  "$(omz e2e-member chat send --data "$(jq -n --argjson u "$ADMIN_ZULIP" --arg c "Direct message $RUN" '{to: {type: "user", user_id: $u}, content: $c}')")"
expect "the admin reads the direct message" "[.body.messages[] | select(.content | test(\"Direct message $RUN\"))] | length == 1" \
  "$(omz e2e-admin chat messages --data '{"narrow": "[{\"operator\": \"is\", \"operand\": \"dm\"}]", "anchor": "newest", "num": 50}')"

# ---- docs ------------------------------------------------------------------------------------------------

module docs
check "turn the Docs module on" omz e2e-admin api PATCH /api/modules/docs --data '{"enabled": true}'
expect "Docs is on" '[.items[] | select(.id == "docs" and .enabled)] | length == 1' "$(omz e2e-admin api GET /api/modules)"
# Team space keys are 2 to 16 upper-case letters and digits, starting with a letter.
SPACE=$(printf 'E2E%s' "$RUN" | tr '[:lower:]' '[:upper:]' | tr -cd 'A-Z0-9' | cut -c 1-16)
expect "create a space" ".key == \"$SPACE\"" "$(omz e2e-admin api POST /api/v1/docs/spaces --data "$(jq -n --arg k "$SPACE" --arg a "person:$ADMIN_ID" \
  '{key: $k, name: "Handbook", description: "How we work.", grants: [{principal: "everyone", level: "comment"}, {principal: $a, level: "admin"}]}')")"
page=$(omz e2e-admin api POST /api/v1/docs/pages --data "$(jq -n --arg s "$SPACE" --arg r "$RUN" \
  '{space_key: $s, title: "Onboarding", format: "markdown", content: ("# Onboarding\n\nWelcome aboard, run " + $r + ".\n\n- Set up your vault\n- Join #general")}')")
expect "create a page from markdown" ".id != null and .space.key == \"$SPACE\" and .content_rev != null" "$page"
PAGE_ID=$(jq -r '.id // empty' <<<"$page")
REV=$(jq -r '.content_rev // empty' <<<"$page")
updated=$(omz e2e-admin api PUT "/api/v1/docs/pages/$PAGE_ID/content" --data "$(jq -n --arg r "$RUN" --argjson b "${REV:-0}" \
  '{format: "markdown", base_rev: $b, content: ("# Onboarding\n\nWelcome aboard, run " + $r + ".\n\n- Set up your vault\n- Join #general\n- Create an API key")}')")
expect "edit the page" ".stored and .content_rev > ${REV:-0}" "$updated"
expect "a stale edit is refused" 'tostring == "409"' "$(status_of "$ADMIN_KEY" PUT "/api/v1/docs/pages/$PAGE_ID/content" \
  "$(jq -n --argjson b "${REV:-0}" '{format: "markdown", base_rev: $b, content: "stale"}')")"
expect "the edit keeps the page as it was in version 1" '.version == 1' "$updated"
check "name the current version" omz e2e-admin api POST "/api/v1/docs/pages/$PAGE_ID/versions" --data '{"label": "Reviewed"}'
expect "the history lists the newest version first, then version 1" '.next_cursor == null and (.items | length == 2 and .[0].number == 2 and .[0].kind == "named" and .[0].label == "Reviewed" and (.[0].author.name | length > 0) and .[1].number == 1 and .[1].kind == "auto")' "$(omz e2e-admin api GET "/api/v1/docs/pages/$PAGE_ID/versions")"
expect "version 1 holds the text before the edit" '(.content | test("Join #general")) and (.content | test("API key") | not)' "$(omz e2e-admin api GET "/api/v1/docs/pages/$PAGE_ID/versions/1?format=markdown")"
check "comment on the page" omz e2e-member api POST "/api/v1/docs/pages/$PAGE_ID/comments" --data '{"body": "Can we add the on-call rota?"}'
expect "comments name their author" ".items | length > 0 and all(.[]; .author.name | length > 0)" "$(omz e2e-admin api GET "/api/v1/docs/pages/$PAGE_ID/comments")"
# The search index follows a write shortly after it lands.
for _ in $(seq 1 30); do
  found=$(omz e2e-member docs search --q "$RUN")
  jq -e --arg p "$PAGE_ID" '[.items[] | select(.page.id == $p)] | length == 1' >/dev/null 2>&1 <<<"$found" && break
  sleep 1
done
expect "search finds the page" "has(\"next_cursor\") and ([.items[] | select(.page.id == \"$PAGE_ID\")] | length == 1)" "$found"
TRICKY=$'- Monday: planning\n- a: b: c\n- key:value\n- \\- \\[ \\] task: x\n\n\\# Heading: sub\n\n**bold**: text and http://x.y'
tricky=$(omz e2e-admin api POST /api/v1/docs/pages --data "$(jq -n --arg s "$SPACE" --arg c "$TRICKY" '{space_key: $s, title: "Tricky text", format: "markdown", content: $c}')")
TRICKY_ID=$(jq -r '.id // empty' <<<"$tricky")
# The text as a reader sees it: every colon kept, the escaped markdown characters literal.
TRICKY_TEXT=$'Monday: planning\na: b: c\nkey:value\n- [ ] task: x\n# Heading: sub\nbold: text and http://x.y'
expect "markdown with colons and markdown characters keeps its text" ".content == $(jq -n --arg c "$TRICKY_TEXT" '$c')" \
  "$(omz e2e-admin api GET "/api/v1/docs/pages/$TRICKY_ID?format=text")"
# The markdown the server writes may escape more than the input did (a bare URL's colon), so the exact round trip
# starts from the server's own markdown.
tricky_md=$(omz e2e-admin api GET "/api/v1/docs/pages/$TRICKY_ID?format=markdown")
again=$(omz e2e-admin api POST /api/v1/docs/pages --data "$(jq --arg s "$SPACE" '{space_key: $s, title: "Tricky text again", format: "markdown", content: .content}' <<<"$tricky_md")")
expect "its markdown round-trips exactly" ".content == $(jq '.content' <<<"$tricky_md")" \
  "$(omz e2e-admin api GET "/api/v1/docs/pages/$(jq -r '.id // empty' <<<"$again")?format=markdown")"
expect "the member reads the page" "tostring | test(\"API key\")" "$(omz e2e-member api GET "/api/v1/docs/pages/$PAGE_ID")"
expect "attach a file with the CLI" '.filename == "photo.png" and .mime == "image/png"' "$(omz e2e-admin docs attachment-upload "$PAGE_ID" --file "file=@$STATE/photo.png")"

# ---- builder: config APIs, layout, plugins ---------------------------------------------------------------

module builder
ASSETS_SPEC="$HERE/../../examples/assets/assets.json"
# The example Assets API, at /api/v1/x/assets unless a different "assets" API exists already.
API=assets
if [[ "$(status_of "$ADMIN_KEY" GET /api/v1/platform/apis/assets)" == "200" ]] &&
  ! jq -e '.spec.fields.tag.sequence' >/dev/null 2>&1 <<<"$(omz e2e-admin api GET /api/v1/platform/apis/assets)"; then
  API=e2e-assets
fi
if [[ "$(status_of "$ADMIN_KEY" GET "/api/v1/platform/apis/$API")" == "404" ]]; then
  spec=$(jq --arg s "$API" '.slug = $s' "$ASSETS_SPEC")
  check "validate the example Assets API" omz e2e-admin api POST /api/v1/platform/apis/_validate --data "$(jq '{slug, spec}' <<<"$spec")"
  expect "create the Assets API" '.api.status == "live"' "$(omz e2e-admin api POST /api/v1/platform/apis --data "$spec")"
else
  ok "the $API API exists from an earlier run"
fi
expect "the API is listed" "[.items[] | select(.slug == \"$API\")] | length == 1" "$(omz e2e-admin api GET /api/v1/platform/apis)"
record=$(omz e2e-admin x "$API" create --data "$(jq -n --arg s "SN-$RUN-1" '{name: "Laptop 14", kind: "laptop", serial: $s, location: "Office", cost: 1899}')")
expect "create a record with the CLI; the server numbers it" '.tag | test("^AST-[0-9]{4,}$")' "$record"
RECORD_ID=$(jq -r '.id // empty' <<<"$record")
expect "new records start in stock" '.status == "in_stock"' "$record"
expect "list records" "[.items[] | select(.id == \"$RECORD_ID\")] | length == 1" "$(omz e2e-admin x "$API" list --status in_stock --limit 200)"
expect "query records" '(.items? // .) | length == 1' "$(omz e2e-admin api POST /api/v1/x/$API/_query --data "$(jq -n --arg s "SN-$RUN-1" '{where: [{field: "serial", op: "eq", value: $s}]}')")"
expect "a duplicate serial is refused" 'test("^4")' "$(status_of "$ADMIN_KEY" POST /api/v1/x/$API "$(jq -nc --arg s "SN-$RUN-1" '{name: "Copy", kind: "laptop", serial: $s}')" | jq -Rs .)"
expect "move it to in use" '.status == "in_use"' "$(omz e2e-admin api PATCH "/api/v1/x/$API/$RECORD_ID" --data '{"status": "in_use"}')"
expect "a move the rules do not allow is refused" 'test("^4")' "$(status_of "$ADMIN_KEY" PATCH "/api/v1/x/$API/$RECORD_ID" '{"status": "retired"}' | jq -Rs .)"
expect "the tag cannot change" 'test("^4")' "$(status_of "$ADMIN_KEY" PATCH "/api/v1/x/$API/$RECORD_ID" '{"tag": "AST-9999"}' | jq -Rs .)"
expect "records are never deleted" 'test("^4")' "$(status_of "$ADMIN_KEY" DELETE "/api/v1/x/$API/$RECORD_ID" | jq -Rs .)"
PAGE="e2e-$RUN-assets"
overlay=$(jq -n --arg r "$RUN" --arg e "$MEMBER_EMAIL" --arg p "$PAGE" --arg api "$API" '{
  name: ("E2E " + $r), scope: "audience", priority: 10, enabled: true, locked: false,
  audience: {everyone: false, people: [$e], roles: [], groups: []},
  ops: [
    {op: "add", parent: "space", node: {id: ("e2e-" + $r), title: "Equipment"}},
    {op: "add", parent: "page", node: {id: $p, title: "All equipment", source: "config",
      sections: [{id: "main", kind: "section", component: "os.table", props: {api: $api, fields: ["tag", "name", "status"]}}]}},
    {op: "add", parent: ("space:e2e-" + $r), node: {id: $p, label: "All equipment", page: $p}}
  ]}')
check "add a space and a no-code page for the member" omz e2e-admin api PUT "/api/v1/platform/layout/overlays/e2e-$RUN" --data "$overlay"
expect "the member's layout has the page" ".pages | has(\"$PAGE\")" "$(json_http "$MEMBER_SESSION" GET /api/v1/platform/layout/resolved)"
expect "so does the layout of the member's API key" ".pages | has(\"$PAGE\")" "$(json_http "$MEMBER_KEY" GET /api/v1/platform/layout/resolved)"
expect "the admin's layout does not" ".pages | has(\"$PAGE\") | not" "$(json_http "$ADMIN_SESSION" GET /api/v1/platform/layout/resolved)"
grouped=$(jq -n --arg r "$RUN" --arg g "editors-$RUN" '{
  name: ("E2E group " + $r), scope: "audience", priority: 11, enabled: true, locked: false,
  audience: {everyone: false, people: [], roles: [], groups: [$g]},
  ops: [{op: "add", parent: "space", node: {id: ("e2e-group-" + $r), title: "Editors"}}]}')
check "add a space for the editors group" omz e2e-admin api PUT "/api/v1/platform/layout/overlays/e2e-group-$RUN" --data "$grouped"
expect "the group member's key sees it" "[.spaces[] | select(.id == \"e2e-group-$RUN\")] | length == 1" "$(json_http "$MEMBER_KEY" GET /api/v1/platform/layout/resolved)"
expect "the admin outside the group does not" "[.spaces[] | select(.id == \"e2e-group-$RUN\")] | length == 0" "$(json_http "$ADMIN_SESSION" GET /api/v1/platform/layout/resolved)"
if [[ -n "${OMZ_E2E_PLUGIN:-}" ]]; then
  PLUGIN="e2e.board$RUN"
  check "register a plugin" omz e2e-admin api PUT "/api/v1/platform/plugins/$PLUGIN" --data '{"name": "E2E board"}'
  expect "upload its bundle" '.version != null' "$(http "$ADMIN_KEY" POST "/api/v1/platform/plugins/$PLUGIN/versions" -H 'Content-Type: application/gzip' --data-binary "@$OMZ_E2E_PLUGIN")"
  check "turn it on for everyone" omz e2e-admin api PATCH "/api/v1/platform/plugins/$PLUGIN" --data '{"enabled": true, "audience": {"everyone": true, "people": [], "roles": [], "groups": []}}'
  # A plugin reaches only the people who hold every permission its manifest requires, whatever its audience.
  # The example board requires x.tasks:read and x.tasks:write, the permissions of the "tasks" config API.
  plugin_pages="[.pages | keys[] | select(startswith(\"plugin:$PLUGIN/\"))] | length"
  expect "its pages are in the admin's layout" "$plugin_pages >= 1" "$(json_http "$ADMIN_SESSION" GET /api/v1/platform/layout/resolved)"
  expect "a member without its permissions does not get them" "$plugin_pages == 0" "$(json_http "$MEMBER_SESSION" GET /api/v1/platform/layout/resolved)"
  if [[ "$(status_of "$ADMIN_KEY" GET /api/v1/platform/apis/tasks)" == "404" ]]; then
    expect "create the Tasks API the board needs" '.api.status == "live"' \
      "$(omz e2e-admin api POST /api/v1/platform/apis --data "$(jq . "$HERE/../../examples/tasks-board/apis/tasks.json")")"
  else
    ok "the tasks API exists from an earlier run"
  fi
  # People get the board's permissions through Access (examples/tasks-board/README.md), in a role of their own.
  TASKS_ROLE="tasks-$RUN"
  check "create a role for the board" omz e2e-admin api POST /api/v1/access/roles \
    --data "$(jq -n --arg n "$TASKS_ROLE" '{name: $n, description: "Uses the Tasks board.", permissions: ["x.tasks:read", "x.tasks:write"]}')"
  check "give the member the role" omz e2e-admin api PUT "/api/v1/access/users/$MEMBER_ID/roles" \
    --data "$(jq -n --arg r "$ROLE" --arg t "$TASKS_ROLE" '{roles: ["member", $r, $t]}')"
  expect "then its pages are in the member's layout" "$plugin_pages >= 1" "$(json_http "$MEMBER_SESSION" GET /api/v1/platform/layout/resolved)"
else
  ok "no OMZ_E2E_PLUGIN bundle given; plugin upload skipped"
fi

# ---- agents: CLI and MCP ---------------------------------------------------------------------------------

module mcp
expect "omzero mcp config names the server" 'test("mcpServers")' "$(OMZ_PROFILE=e2e-admin timeout 60 "$OMZERO" mcp config | jq -Rs .)"
mcp() {
  http "$ADMIN_KEY" POST /mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' --data "$1" |
    sed -n 's/^data: //p; /^{/p' | head -n 1
}
call() {
  mcp "$(jq -nc --arg n "$1" --argjson a "$2" '{jsonrpc: "2.0", id: 3, method: "tools/call", params: {name: $n, arguments: $a}}')"
}
expect "initialize over HTTP" '.result.serverInfo.name == "omegastar-zero"' \
  "$(mcp '{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "e2e", "version": "1"}}}')"
tools=$(mcp '{"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}')
expect "tools/list has the module tools" '[.result.tools[].name] as $t | ["people_list", "chat_send", "docs_search", "connections_list"] | all(. as $n | $t | index($n) != null)' "$tools"
expect "people_list" "(.result.isError | not) and (.result.content[0].text | test(\"$MEMBER_EMAIL\"))" "$(call people_list "$(jq -nc --arg q "$RUN" '{q: $q}')")"
expect "x_${API}_create" '(.result.isError | not) and (.result.content[0].text | test("AST-"))' \
  "$(call "x_${API}_create" "$(jq -nc --arg s "SN-$RUN-2" '{body: {name: "Monitor 27", kind: "monitor", serial: $s}}')")"
expect "chat_send" '(.result.isError | not) and (.result.content[0].text | test("success"))' \
  "$(call chat_send "$(jq -nc --arg t "$TOPIC" '{body: {to: {type: "channel", name: "general"}, topic: $t, content: "Posted by an agent over MCP."}}')")"
expect "docs_search" "(.result.isError | not) and (.result.content[0].text | test(\"$PAGE_ID\"))" "$(call docs_search "$(jq -nc --arg q "$RUN" '{q: $q}')")"
expect "a tool call without the permission fails as the caller" '.result.isError == true or .error != null' \
  "$(http "$MEMBER_KEY" POST /mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    --data '{"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "access_roles_create", "arguments": {"body": {"name": "nope", "permissions": []}}}}' |
    sed -n 's/^data: //p; /^{/p' | head -n 1)"
stdio=$( (
  printf '%s\n' '{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "e2e", "version": "1"}}}'
  printf '%s\n' '{"jsonrpc": "2.0", "method": "notifications/initialized"}'
  printf '%s\n' '{"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}'
  sleep 15
) | OMZ_PROFILE=e2e-admin timeout 30 "$OMZERO" mcp 2>/dev/null | grep '"id":2' | head -n 1)
expect "omzero mcp speaks MCP over stdio" '.result.tools | length > 10' "$stdio"

if [[ -n "${OMZ_E2E_SERVICE:-}" ]]; then
  # shellcheck source=tests/e2e/services.sh
  source "$HERE/services.sh"
fi

summary
[[ "$FAILURES" -eq 0 ]]
