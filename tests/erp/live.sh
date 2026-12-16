#!/usr/bin/env bash
# Live check of the ERP module on a server that tests/runtime/live.sh set up on podman.
# It installs the ERP through omzero, then runs purchase-to-pay as two people:
# Ada buys over MCP (`omzero mcp`), Bob pays and approves over the CLI (`omzero erp ...`).
# It also checks that the books name the real person behind each change,
# that someone with no ERP role is refused, that a webhook reaches the owner as a notice,
# the bridge's outstanding amounts and report runner, and services.backup and services.restore.
#
#   tests/erp/live.sh install    # erp.admin_install, then wait until installed
#   tests/erp/live.sh people     # Ada, Bob and Carol with their roles and CLI profiles
#   tests/erp/live.sh p2p        # purchase-to-pay, approvals, refusal, notice, reports
#   tests/erp/live.sh backup     # services.backup, a change, services.restore, the change is gone
#   tests/erp/live.sh down       # erp.admin_remove and the ERP's volumes
#
# Uses the same variables as tests/runtime/live.sh (OMZ_LIVE_NAME, OMZ_LIVE_PORT, XDG_STATE_HOME, ...).
set -euo pipefail

COMMAND=${1:?usage: live.sh install|people|p2p|backup|down}
NAME=${OMZ_LIVE_NAME:-omz-live}-podman
PORT=${OMZ_LIVE_PORT:-17443}
STATE=${XDG_STATE_HOME:-$HOME/.local/state}/omz-live/podman
BASE="https://127.0.0.1:$PORT"
CLI="$STATE/omzero"
DOMAIN=${OMZ_ERP_LIVE_DOMAIN:-example.com}
export XDG_CONFIG_HOME="$STATE/config"
unset OMZ_PROFILE OMZ_URL OMZ_API_KEY OMZ_FINGERPRINT

die() {
  echo "erp live: $*" >&2
  exit 1
}

step() { printf '\n==> %s\n' "$*"; }

pass() { printf 'ok   %s\n' "$*"; }

secret() {
  [[ -f "$STATE/$1" ]] || openssl rand -hex 16 >"$STATE/$1"
  cat "$STATE/$1"
}

# omzero as the admin, or as one of the people with `as <who>`.
admin() { OMZ_PROFILE=$NAME timeout 600 "$CLI" --json "$@"; }
as() {
  local who=$1
  shift
  OMZ_PROFILE="$NAME-$who" timeout 600 "$CLI" --json "$@"
}

# One MCP tool call over `omzero mcp` on stdio as <who>; prints the tool's JSON answer.
# Exits non-zero when the tool reports an error, after printing it.
mcp() {
  local who=$1 tool=$2 args=${3:-'{}'} line answer
  local init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"erp-live","version":"1"}}}'
  coproc MCP { OMZ_PROFILE="$NAME-$who" timeout 300 "$CLI" mcp 2>>"$STATE/mcp.log"; }
  printf '%s\n' "$init" >&"${MCP[1]}"
  read -r line <&"${MCP[0]}"
  printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}' >&"${MCP[1]}"
  jq -cn --arg t "$tool" --argjson a "$args" '{jsonrpc: "2.0", id: 2, method: "tools/call", params: {name: $t, arguments: $a}}' >&"${MCP[1]}"
  answer=""
  while read -r line <&"${MCP[0]}"; do
    if jq -e '.id == 2' >/dev/null 2>&1 <<<"$line"; then
      answer=$line
      break
    fi
  done
  exec {MCP[1]}>&-
  wait "$MCP_PID" 2>/dev/null || true
  [[ -n "$answer" ]] || die "no answer to $tool"
  jq -c '.result.structuredContent // (.result.content[0].text | fromjson? // .) // .error' <<<"$answer"
  ! jq -e '.result.isError == true or .error != null' >/dev/null <<<"$answer"
}

expect() {
  local what=$1 filter=$2 json=$3
  jq -e "$filter" >/dev/null <<<"$json" || die "$what: $(jq -c . <<<"$json" | cut -c1-600)"
  pass "$what"
}

install() {
  step "erp.admin_install as the admin (omzero erp admin-install)"
  admin erp admin-install --data '{"company": {"name": "Calder Works", "abbr": "CW", "currency": "USD", "country": "United States"}}' |
    jq -c '{phase, step}'
  local status=""
  for _ in $(seq 1 240); do
    status=$(admin erp admin-status 2>/dev/null || true)
    jq -e '.phase == "installed" or .phase == "failed"' >/dev/null 2>&1 <<<"$status" && break
    jq -r '"  " + (.step // .phase)' <<<"$status" 2>/dev/null | tail -n 1
    sleep 15
  done
  expect "the ERP is installed" '.phase == "installed" and .health == "ready"' "$status"
  jq -c '{phase, health, company: .company.name, image, desk_url}' <<<"$status"
  sudo podman ps --filter name=omz-erp --format '{{.Names}}  {{.Image}}  {{.Status}}'
}

# A person with their roles, and a CLI profile holding their own API key.
# The key names its permissions: a key cannot be scoped to a custom role (keys.create answers invalid_scopes),
# which also keeps `omzero login` from working for anyone who holds one.
person() {
  local who=$1 name=$2 roles=$3 scopes=$4 email="$1@$DOMAIN" password session key profiles
  password=$(secret "password-$who")
  admin people create --data "$(jq -cn --arg n "$name" --arg e "$email" --arg p "$password" --argjson r "$roles" \
    '{name: $n, email: $e, password: $p, roles: $r}')" >/dev/null 2>&1 || true
  session=$(curl -sS -k --max-time 60 -H 'Content-Type: application/json' \
    --data "$(jq -cn --arg e "$email" --arg p "$password" '{email: $e, password: $p}')" "$BASE/api/auth/login" | jq -r '.session // empty')
  [[ -n "$session" ]] || die "$email cannot sign in"
  key=$(curl -sS -k --max-time 60 -H "Authorization: Bearer $session" -H 'Content-Type: application/json' \
    --data "$(jq -cn --arg n "erp live" --argjson s "$scopes" '{name: $n, scopes: $s}')" "$BASE/api/keys" | jq -r '.token // empty')
  [[ -n "$key" ]] || die "no API key for $email"
  profiles="$XDG_CONFIG_HOME/omegastar-zero/profiles.toml"
  python3 - "$profiles" "$NAME" "$NAME-$who" "$key" <<'PY'
import re, sys
path, admin, name, key = sys.argv[1:]
text = open(path).read()
text = re.sub(r"\n\[profiles\.%s\]\n(?:[^\[\n][^\n]*\n?)*" % re.escape(name), "\n", text)
block = re.search(r"\[profiles\.%s\]\n((?:[^\[\n][^\n]*\n?)*)" % re.escape(admin), text).group(1)
url = re.search(r'^url = .*$', block, re.M).group(0)
pin = re.search(r'^fingerprint = .*$', block, re.M).group(0)
text = text.rstrip("\n") + '\n\n[profiles.%s]\n%s\n%s\napi_key = "%s"\n' % (name, url, pin, key)
open(path, "w").write(text)
PY
  as "$who" auth me | jq -c '{email, roles, permissions: [.permissions[]? | select(startswith("erp:"))]}'
}

people() {
  step "Roles: buyer (erp:read, erp:write) and approver (erp:read, erp:write, erp:approve)"
  admin access roles-create --data '{"name": "erp-buyer", "description": "Buys", "permissions": ["erp:read", "erp:write"]}' >/dev/null 2>&1 || true
  admin access roles-create --data '{"name": "erp-approver", "description": "Pays and approves", "permissions": ["erp:read", "erp:write", "erp:approve"]}' >/dev/null 2>&1 || true
  step "Ada buys (MCP), Bob pays and approves (CLI), Carol has no ERP role"
  person ada "Ada Buyer" '["member", "erp-buyer"]' '["member", "notify:read", "erp:read", "erp:write"]'
  person bob "Bob Payer" '["member", "erp-approver"]' '["member", "notify:read", "erp:read", "erp:write", "erp:approve"]'
  person carol "Carol Member" '["member"]' '["member", "notify:read"]'
}

p2p() {
  local day due supplier item po bill payment po2 approvals approved inbox report owed refused
  day=$(date -u +%F)
  due=$(date -u -d '+30 days' +%F)
  supplier="Mesa Thermal $(date +%s)"

  step "Ada over MCP: supplier, item, purchase order, submit"
  mcp ada erp_info | jq -c '{configured, user, roles, can}'
  supplier=$(mcp ada erp_suppliers_create "$(jq -cn --arg n "$supplier" '{body: {name: $n, email: "ap@mesa.example"}}')")
  expect "Ada created the supplier" '.id != null' "$supplier"
  item=$(mcp ada erp_items_create "$(jq -cn --arg c "MEDIA-$(date +%s)" '{body: {code: $c, name: "Ceramic media, 1 t bag", rate: "1890", is_stock_item: false}}')")
  expect "Ada created the item" '.rate.amount == "1890.00"' "$item"
  po=$(mcp ada erp_pos_create "$(jq -cn --arg s "$(jq -r .id <<<"$supplier")" --arg i "$(jq -r .id <<<"$item")" --arg d "$day" \
    '{body: {supplier: $s, required_by: $d, lines: [{item: $i, qty: 12}], notes: "live check"}}')")
  expect "the PO is a draft" '.state == "draft"' "$po"
  expect "the books record Ada as the PO's owner" ".owner.email == \"ada@$DOMAIN\"" "$po"
  po=$(mcp ada erp_pos_submit "$(jq -cn --arg id "$(jq -r .id <<<"$po")" '{id: $id}')")
  expect "Ada submitted the PO" ".state == \"submitted\" and .submitted_by.email == \"ada@$DOMAIN\"" "$po"

  step "Bob over the CLI: bill from the PO, submit, pay"
  bill=$(as bob erp bills-create --data "$(jq -cn --arg po "$(jq -r .id <<<"$po")" --arg d "$day" --arg due "$due" \
    '{from_po: $po, bill_no: "MESA-1001", bill_date: $d, due_date: $due}')")
  expect "Bob drafted the bill from the PO" ".state == \"draft\" and .purchase_order == $(jq .id <<<"$po") and .owner.email == \"bob@$DOMAIN\" and .due_date == \"$due\"" "$bill"
  bill=$(as bob erp bills-submit --id "$(jq -r .id <<<"$bill")")
  expect "Bob submitted the bill" ".state == \"submitted\" and .submitted_by.email == \"bob@$DOMAIN\" and .outstanding.amount == \"22680.00\"" "$bill"
  owed=$(mcp ada erp_suppliers_get "$(jq -cn --arg id "$(jq -r .id <<<"$supplier")" '{id: $id}')")
  expect "outstanding: the supplier is owed the bill" '.outstanding.amount == "22680.00"' "$owed"
  report=$(as bob erp reports-run --name "Accounts Payable" --data "$(jq -cn --arg s "$(jq -r .id <<<"$supplier")" '{filters: {supplier: $s}}')")
  expect "report runner: Accounts Payable shows the bill" '(.rows | length) > 0 and (.columns | length) > 0' "$report"
  jq -c '{currency, columns: [.columns[:4][] | .label], rows: (.rows | length), totals}' <<<"$report"
  payment=$(as bob erp bills-pay --id "$(jq -r .id <<<"$bill")" --data "$(jq -cn --arg d "$day" '{date: $d, reference: "WIRE-117", reference_date: $d}')")
  expect "Bob paid the bill" ".state == \"submitted\" and .amount.amount == \"22680.00\" and .owner.email == \"bob@$DOMAIN\"" "$payment"
  bill=$(as bob erp bills-get --id "$(jq -r .id <<<"$bill")")
  expect "the bill is paid" '.outstanding.amount == "0.00"' "$bill"
  owed=$(as bob erp suppliers-get --id "$(jq -r .id <<<"$supplier")")
  expect "outstanding: nothing is owed after the payment" '.outstanding.amount == "0.00"' "$owed"
  report=$(as bob erp reports-run --name "Purchase Register" --data '{}')
  expect "report runner: the purchase register lists the bill" "[.rows[] | tostring | contains($(jq .id <<<"$bill"))] | any" "$report"

  step "Approvals: Ada drafts, Bob approves from the queue"
  po2=$(mcp ada erp_pos_create "$(jq -cn --arg s "$(jq -r .id <<<"$supplier")" --arg i "$(jq -r .id <<<"$item")" --arg d "$day" \
    '{body: {supplier: $s, required_by: $d, lines: [{item: $i, qty: 2}]}}')")
  approvals=$(as bob erp approvals-list)
  expect "Bob's queue has Ada's draft with Approve" "[.items[] | select(.id == $(jq .id <<<"$po2")) | .actions | index(\"Approve\")] | length == 1" "$approvals"
  approved=$(as bob erp approvals-act --doctype purchase_order --id "$(jq -r .id <<<"$po2")" --data '{"action": "Approve"}')
  jq -c . <<<"$approved"
  po2=$(as bob erp pos-get --id "$(jq -r .id <<<"$po2")")
  expect "Bob's approval submitted Ada's PO as Bob" ".state == \"submitted\" and .owner.email == \"ada@$DOMAIN\" and .submitted_by.email == \"bob@$DOMAIN\"" "$po2"

  step "Carol has no ERP role"
  if refused=$(as carol erp pos-list 2>&1); then
    die "Carol listed purchase orders: $refused"
  fi
  grep -q 'forbidden\|403' <<<"$refused" || die "Carol's refusal: $refused"
  pass "Carol is refused: $(tail -n 1 <<<"$refused" | cut -c1-160)"
  if refused=$(mcp carol erp_pos_list '{}'); then
    die "Carol listed purchase orders over MCP: $refused"
  fi
  pass "Carol is refused over MCP too"

  step "The ERP's webhook tells Ada that Bob submitted her PO"
  for _ in $(seq 1 30); do
    inbox=$(as ada notify inbox 2>/dev/null || echo '{}')
    jq -e --arg id "$(jq -r .id <<<"$po2")" '[.items[]? | select((.title // "") | contains($id))] | length > 0' >/dev/null <<<"$inbox" && break
    sleep 2
  done
  expect "Ada has a notice about $(jq -r .id <<<"$po2") from Bob" \
    "[.items[] | select((.title // \"\") | contains($(jq .id <<<"$po2")) and contains(\"Bob\"))] | length > 0" "$inbox"
  jq -c "[.items[] | select((.title // \"\") | contains($(jq .id <<<"$po2")))][0] | {title, body, url}" <<<"$inbox"
  jq -n --argjson po "$po" --argjson bill "$bill" --argjson payment "$payment" --argjson po2 "$po2" \
    '{po: $po.id, bill: $bill.id, payment: $payment.id, approved_po: $po2.id}' >"$STATE/p2p.json"
  cat "$STATE/p2p.json"
}

backup() {
  local made restored file supplier
  step "services.backup of erp: the books and their files through bench"
  made=$(admin services backup --id erp)
  expect "the backup is a file of the erp module" '.file | startswith("erp-")' "$made"
  jq -c . <<<"$made"
  file=$(jq -r .file <<<"$made")
  supplier="After backup $(date +%s)"
  as bob erp suppliers-create --data "$(jq -cn --arg n "$supplier" '{name: $n}')" | jq -c '{id}'
  step "services.restore of erp: the supplier made after the backup is gone"
  restored=$(admin services restore --id erp --data "$(jq -cn --arg f "$file" '{file: $f}')")
  jq -c . <<<"$restored"
  local found
  found=$(as bob erp suppliers-list --q "$supplier")
  expect "the restore took the books back to the backup" '(.items | length) == 0' "$found"
  found=$(as bob erp pos-get --id "$(jq -r .po "$STATE/p2p.json")")
  expect "what was there before the backup is still there" '.state == "submitted"' "$found"
}

down() {
  step "erp.admin_remove, then the ERP's pod and volumes"
  admin erp admin-remove | jq -c '{phase}' || true
  sudo podman pod rm --force --ignore omz-erp
  for volume in $(sudo podman volume ls --format '{{.Name}}' | grep '^omz-erp-' || true); do
    sudo podman volume rm --force "$volume"
  done
}

case "$COMMAND" in
  install) install ;;
  people) people ;;
  p2p) p2p ;;
  backup) backup ;;
  down) down ;;
  *) die "unknown command $COMMAND" ;;
esac
