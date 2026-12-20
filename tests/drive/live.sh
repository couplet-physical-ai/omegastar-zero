#!/usr/bin/env bash
# Live check of the Drive module on a server set up on K3s (tests/runtime/live.sh, or any server with an admin
# profile). Every step runs as a normal client would: the omzero CLI, MCP over `omzero mcp`, and plain HTTP with curl.
#
#   tests/drive/live.sh install   # drive.admin_install until the engine answers; prints the sync address.
#   tests/drive/live.sh api       # files, folders, versions, trash, search, shared drives, links, comments, tokens.
#   tests/drive/live.sh big       # a 64 MiB file in 8 MiB chunks, then a ranged download through a link.
#
#   tests/drive/live.sh mcp       # the same kinds of calls as an agent over MCP.
#   tests/drive/live.sh people    # sharing with a member, then deleting a person with a receiver (hand-over).
#   tests/drive/live.sh backup    # services.backup, a new file, services.restore: the file is gone.
#
#   tests/drive/live.sh purge     # drive.admin_purge; with OMZ_BOX_SSH set, no Drive claim is left on K3s.
#   tests/drive/live.sh all       # install, api, big, mcp, people, backup.
#
# Environment: OMZERO (the CLI, default `omzero`), XDG_CONFIG_HOME and OMZ_DRIVE_PROFILE (the admin's profile,
# default the current one), OMZ_BOX_SSH (an ssh command for the K3s host, optional), OMZ_NAMESPACE (default omz).
# Needs jq, curl, python3 and sha256sum. Every command is bounded by a timeout and never prompts.
set -euo pipefail

COMMAND=${1:?usage: live.sh install|api|big|mcp|people|backup|purge|all}
OMZERO=${OMZERO:-omzero}
PROFILE=${OMZ_DRIVE_PROFILE:-}
NAMESPACE=${OMZ_NAMESPACE:-omz}
WORK=${OMZ_DRIVE_WORK:-$(mktemp -d -t omz-drive-live.XXXXXX)}
unset OMZ_URL OMZ_API_KEY OMZ_FINGERPRINT
mkdir -p "$WORK"
FAILS=0
# Names carry the run's time, so the steps run again on the same server.
RUN=$(date +%H%M%S)

die() {
  echo "drive live: $*" >&2
  exit 1
}
step() { printf '\n==> %s\n' "$*"; }
pass() { printf 'ok   %s\n' "$*"; }
fail() {
  printf 'FAIL %s\n' "$*"
  FAILS=$((FAILS + 1))
}
expect() {
  local what=$1 filter=$2 json=$3
  if jq -e "$filter" >/dev/null 2>&1 <<<"$json"; then pass "$what"; else fail "$what: $(head -c 400 <<<"$json")"; fi
}

as() {
  local profile=$1
  shift
  if [[ -n "$profile" ]]; then OMZ_PROFILE=$profile timeout 600 "$OMZERO" --json "$@"; else timeout 600 "$OMZERO" --json "$@"; fi
}
admin() { as "$PROFILE" "$@"; }

# Passes when the command fails with one of the error codes in the regex `codes` (the CLI prints `error: <status> <code>: …`).
refused() {
  local label=$1 codes=$2 out
  shift 2
  if out=$("$@" 2>&1); then
    fail "$label: it was allowed"
  elif grep -Eq "^error: [0-9]+ ($codes):" <<<"$out"; then
    pass "$label"
  else
    fail "$label: $(head -n 1 <<<"$out")"
  fi
}

# The admin profile's URL and API key, for curl and MCP.
profile_value() {
  python3 - "$1" "${PROFILE}" <<'PY'
import os, sys, tomllib
key, name = sys.argv[1], sys.argv[2]
base = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
data = tomllib.load(open(os.path.join(base, "omegastar-zero", "profiles.toml"), "rb"))
name = name or data.get("current", "default")
print(data["profiles"][name].get(key, ""))
PY
}
BASE=$(profile_value url)
KEY=$(profile_value api_key)
FINGERPRINT=$(profile_value fingerprint)

http() {
  local method=$1 path=$2
  shift 2
  timeout 120 curl -sk -X "$method" -H "Authorization: Bearer $KEY" "$@" "$BASE$path"
}

# An MCP call whose arguments are in a file (too big for the command line).
mcp_file() {
  local tool=$1 file=$2
  jq -cn --arg t "$tool" --slurpfile a "$file" '{jsonrpc: "2.0", id: 2, method: "tools/call", params: {name: $t, arguments: $a[0]}}' >"$file.call"
  MCP_CALL_FILE="$file.call" mcp "$tool"
}

# One MCP tool call over `omzero mcp` on stdio; prints the tool's JSON answer.
mcp() {
  local tool=$1 args=${2:-'{}'} line answer
  local init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"drive-live","version":"1"}}}'
  coproc MCP { OMZ_PROFILE="${PROFILE:-}" timeout 300 "$OMZERO" mcp 2>>"$WORK/mcp.log"; }
  printf '%s\n' "$init" >&"${MCP[1]}"
  read -r line <&"${MCP[0]}"
  printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}' >&"${MCP[1]}"
  if [[ "$tool" == "tools/list" ]]; then
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' >&"${MCP[1]}"
  elif [[ -n "${MCP_CALL_FILE:-}" ]]; then
    cat "$MCP_CALL_FILE" >&"${MCP[1]}"
  else
    jq -cn --arg t "$tool" --argjson a "$args" '{jsonrpc: "2.0", id: 2, method: "tools/call", params: {name: $t, arguments: $a}}' >&"${MCP[1]}"
  fi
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
  if [[ "$tool" == "tools/list" ]]; then
    jq -c '.result' <<<"$answer"
  else
    jq -c '.result.structuredContent // (.result.content[0].text | fromjson? // .) // .error' <<<"$answer"
  fi
}

install() {
  step "drive.admin_install"
  admin drive admin status | jq -c '{phase, enabled, ready}'
  if ! admin drive admin status | jq -e '.phase == "installed"' >/dev/null; then
    admin drive admin install --data '{}' | jq -c '{phase, message}'
  fi
  for _ in $(seq 1 180); do
    admin drive admin status | jq -e '.phase == "installed" and .ready' >/dev/null && break
    admin drive admin status | jq -e '.phase == "failed"' >/dev/null && die "$(admin drive admin status | jq -r .message)"
    sleep 5
  done
  local status
  status=$(admin drive admin status)
  jq -c '{phase, enabled, ready, image, sync_url, storage, people}' <<<"$status"
  expect "the engine is installed and answers" '.phase == "installed" and .ready' "$status"
  expect "sync apps have an address" '.sync_url | test("^https://")' "$(admin drive sync get)"
}

api() {
  step "Files and folders over the CLI"
  local drives folder file id text link range renamed sub copy entry versions shared member tokens
  drives=$(admin drive drives list)
  expect "the personal drive comes first" '.items[0].kind == "personal"' "$drives"
  folder=$(admin drive folders create --data "$(jq -cn --arg n "Quarterly Reports Ünïcødé 报告 $RUN" '{name: $n}')")
  expect "a folder with a non-ASCII name" '.kind == "folder"' "$folder"
  printf 'the quokka census for the third quarter\n' >"$WORK/notes.txt"
  file=$(admin drive files upload --file "file=@$WORK/notes.txt" --name "Notes Ünïcødé.txt" --parent_id "$(jq -r .id <<<"$folder")")
  id=$(jq -r .id <<<"$file")
  expect "a small upload" '.size == 40 and .kind == "file"' "$file"
  expect "the folder lists it" '[.items[].name] == ["Notes Ünïcødé.txt"]' "$(admin drive items list --parent_id "$(jq -r .id <<<"$folder")")"
  text=$(admin drive files text "$id")
  expect "its text reads back" '.text | test("quokka census")' "$text"
  link=$(admin drive files link "$id" --data '{}' | jq -r .url)
  range=$(timeout 60 curl -sk -r 4-9 "$link")
  [[ "$range" == "quokka" ]] && pass "a short-lived link serves a range" || fail "range through the link: $range"
  if timeout 60 curl -skI "$link" | grep -i '^content-disposition' | grep -q "UTF-8''Notes%20%C3%9Cn%C3%AFc%C3%B8d%C3%A9.txt"; then
    pass "the link names the file, non-ASCII included"
  else
    fail "the link's Content-Disposition"
  fi
  renamed=$(admin drive items update "$id" --data '{"name": "Renamed notes.txt"}')
  expect "rename" '.name == "Renamed notes.txt"' "$renamed"
  sub=$(admin drive folders create --data "$(jq -cn --arg p "$(jq -r .id <<<"$folder")" '{name: "Archive", parent_id: $p}')")
  expect "move into a subfolder" ".parent_id == \"$(jq -r .id <<<"$sub")\"" "$(admin drive items update "$id" --data "$(jq -cn --arg p "$(jq -r .id <<<"$sub")" '{parent_id: $p}')")"
  copy=$(admin drive items copy "$id" --data "$(jq -cn --arg p "$(jq -r .id <<<"$folder")" '{parent_id: $p, name: "Copy of notes.txt"}')")
  expect "copy" '.name == "Copy of notes.txt"' "$copy"
  admin drive items delete "$(jq -r .id <<<"$copy")" >/dev/null && pass "delete to the trash"
  entry=$(admin drive trash list personal | jq -r '.items[] | select(.name == "Copy of notes.txt") | .id' | head -n 1)
  [[ -n "$entry" ]] && pass "the trash has it" || fail "the trash lacks the deleted copy"
  expect "restore from the trash" '.name == "Copy of notes.txt"' "$(admin drive trash restore personal "$entry" --data '{}')"

  step "Versions"
  printf 'the quokka census, revised\n' >"$WORK/notes2.txt"
  expect "replace the content" '.size == 27' "$(admin drive files replace "$id" --file "file=@$WORK/notes2.txt")"
  versions=$(admin drive versions list "$id")
  expect "the old content is a version" '.items | length >= 1' "$versions"
  admin drive versions restore "$id" "$(jq -r '.items[0].id' <<<"$versions")" >/dev/null
  expect "restoring the version brings the old text back" '.text | test("third quarter")' "$(admin drive files text "$id")"

  step "Search by name and content"
  local hit=""
  for _ in $(seq 1 24); do
    hit=$(admin drive search --q census --content true)
    jq -e '[.items[].item.name] | index("Renamed notes.txt")' >/dev/null <<<"$hit" && break
    sleep 5
  done
  expect "content search finds the file" '[.items[].item.name] | index("Renamed notes.txt") != null' "$hit"
  expect "name search finds the folder" '[.items[].item.name] | any(test("Quarterly"))' "$(admin drive search --q Quarterly --content false)"

  step "Shared drives"
  shared=$(admin drive drives create --data "$(jq -cn --arg n "Project Kestrel $RUN" '{name: $n, description: "Field trials"}')")
  expect "a shared drive with you as manager" '.kind == "shared" and .role == "manager"' "$shared"
  expect "rename it, with a quota" ".name == \"Project Kestrel II $RUN\" and .quota.total == 1073741824" "$(admin drive drives update "$(jq -r .id <<<"$shared")" --data "$(jq -cn --arg n "Project Kestrel II $RUN" '{name: $n, quota: 1073741824}')")"
  member=$(admin drive members list "$(jq -r .id <<<"$shared")")
  expect "you are its only member" '.items | length == 1 and .[0].role == "manager"' "$member"
  expect "a folder in the shared drive" '.kind == "folder"' "$(admin drive folders create --data "$(jq -cn --arg d "$(jq -r .id <<<"$shared")" '{name: "Trial data", drive_id: $d}')")"

  step "Public links"
  local made token answer
  made=$(admin drive links create "$(jq -r .id <<<"$folder")" --data '{"role": "view", "password": "Correct-Horse-7", "name": "for the auditor"}')
  expect "a public link with a password" '.has_password and (.url | test("/drive/s/"))' "$made"
  token=$(jq -r '.url | split("/drive/s/")[1]' <<<"$made")
  answer=$(timeout 60 curl -sk "$BASE/api/v1/drive/public/$token")
  expect "without the password it asks for one" '.error.code == "drive_password_required"' "$answer"
  answer=$(timeout 60 curl -sk -H "X-Drive-Password: Correct-Horse-7" "$BASE/api/v1/drive/public/$token")
  expect "with the password it lists the folder" '[.items[].name] | index("Archive") != null' "$answer"
  admin drive links delete "$(jq -r .id <<<"$folder")" "$(jq -r .id <<<"$made")" >/dev/null
  answer=$(timeout 60 curl -sk -H "X-Drive-Password: Correct-Horse-7" "$BASE/api/v1/drive/public/$token")
  expect "a deleted link stops working" '.error.code == "drive_link_expired"' "$answer"

  step "Comments, quota, sync apps"
  expect "a comment" '.body == "Checked against the field sheets."' "$(admin drive comments create "$id" --data '{"body": "Checked against the field sheets."}')"
  expect "comments list" '.items | length == 1' "$(admin drive comments list "$id")"
  expect "quota" '.used >= 0' "$(admin drive quota get)"
  tokens=$(admin drive app-tokens create --data '{"label": "live check", "expires_in_days": 1}')
  expect "an app token for command-line sync" '.token | length > 10' "$tokens"
  echo "$tokens" >"$WORK/app-token.json"
  expect "app tokens list hides the token" 'all(.items[]; .token == null)' "$(admin drive app-tokens list)"
  sync_check "$(jq -r .token <<<"$tokens")"
  admin drive app-tokens delete "$(admin drive app-tokens list | jq -r '.items[] | select(.label == "live check") | .id' | head -n 1)" >/dev/null && pass "delete the app token"
  admin drive drives delete "$(jq -r .id <<<"$shared")" >/dev/null && pass "delete the shared drive"
}

# WebDAV through the Drive host with the app token, as opencloudcmd signs in.
sync_check() {
  local token=$1 sync user out
  sync=$(admin drive sync get)
  user=$(jq -r .username <<<"$sync")
  local url port
  url=$(jq -r .url <<<"$sync")
  port=$(sed -E 's#^https://[^:/]+:?([0-9]*).*#\1#' <<<"$url")
  out=$(timeout 30 curl -sk -o /dev/null -w '%{http_code}' -u "$user:$token" -X PROPFIND -H 'Depth: 0' "$url/remote.php/dav/files/$user/" || true)
  if [[ "$out" == "207" ]]; then
    pass "WebDAV through the Drive host with the app token"
  elif [[ -n "${OMZ_BOX_SSH:-}" ]]; then
    out=$($OMZ_BOX_SSH "timeout 30 curl -sk -o /dev/null -w '%{http_code}' -u '$user:$token' -X PROPFIND -H 'Depth: 0' https://127.0.0.1:${port:-443}/remote.php/dav/files/$user/" || true)
    [[ "$out" == "207" ]] && pass "WebDAV through the Drive host with the app token (from the host)" || fail "WebDAV through the Drive host answered $out"
  else
    fail "WebDAV through the Drive host answered $out (set OMZ_BOX_SSH when the host's port is closed from here)"
  fi
  out=$(timeout 15 curl -sk -o /dev/null -w '%{http_code}' "$url/" || true)
  if [[ "$out" != "404" && -n "${OMZ_BOX_SSH:-}" ]]; then
    out=$($OMZ_BOX_SSH "timeout 15 curl -sk -o /dev/null -w '%{http_code}' https://127.0.0.1:${port:-443}/" || true)
  fi
  [[ "$out" == "404" ]] && pass "the engine's own web pages are not served" || fail "the Drive host served / with $out"
}

big() {
  step "A 64 MiB file in 8 MiB chunks"
  local size upload id offset part link sum got
  head -c $((64 * 1024 * 1024)) /dev/urandom >"$WORK/big.bin"
  size=$(stat -c %s "$WORK/big.bin")
  upload=$(admin drive uploads create --data "$(jq -cn --argjson s "$size" '{name: "big ünïcødé.bin", size: $s, replace: true}')")
  id=$(jq -r .id <<<"$upload")
  offset=0
  split -b $((8 * 1024 * 1024)) -d "$WORK/big.bin" "$WORK/part."
  for part in "$WORK"/part.*; do
    upload=$(admin drive uploads put "$id" --offset "$offset" --file "chunk=@$part")
    offset=$(jq -r .offset <<<"$upload")
  done
  expect "the upload finished" ".done and .offset == $size and .item.size == $size" "$upload"
  link=$(admin drive files link "$(jq -r .item.id <<<"$upload")" --data '{}' | jq -r .url)
  sum=$(sha256sum "$WORK/big.bin" | cut -d' ' -f1)
  got=$(timeout 300 curl -sk "$link" | sha256sum | cut -d' ' -f1)
  [[ "$sum" == "$got" ]] && pass "the download has the same SHA-256" || fail "SHA-256 differs"
  got=$(timeout 60 curl -sk -r 1048576-1048591 "$link" | od -An -tx1 | tr -d ' \n')
  [[ "$got" == "$(dd if="$WORK/big.bin" bs=1 skip=1048576 count=16 status=none | od -An -tx1 | tr -d ' \n')" ]] && pass "a range from the middle" || fail "range bytes differ"
  rm -f "$WORK"/part.*
}

mcp_calls() {
  step "Drive as an agent over MCP"
  local tools made id up chunk
  tools=$(mcp tools/list)
  expect "75 drive tools" '[.tools[].name | select(startswith("drive_"))] | length == 75' "$tools"
  printf 'agent notes: the marsupial census\n' >"$WORK/agent.txt"
  made=$(mcp drive_files_upload "$(jq -cn --arg c "$(base64 -w0 "$WORK/agent.txt")" '{files: [{field: "file", filename: "agent ünïcødé.txt", content_base64: $c}], replace: "true"}')")
  id=$(jq -r .id <<<"$made")
  expect "an agent uploads a file" '.name == "agent ünïcødé.txt"' "$made"
  expect "an agent reads it as text" '.text | test("marsupial")' "$(mcp drive_files_text "$(jq -cn --arg id "$id" '{id: $id}')")"
  head -c $((3 * 1024 * 1024)) /dev/urandom >"$WORK/agent.bin"
  up=$(mcp drive_uploads_create "$(jq -cn '{body: {name: "agent-chunks.bin", size: 3145728, replace: true}}')")
  for offset in 0 2097152; do
    dd if="$WORK/agent.bin" of="$WORK/agent.part" bs=1048576 skip=$((offset / 1048576)) count=2 status=none
    base64 -w0 "$WORK/agent.part" >"$WORK/agent.b64"
    jq -cn --arg id "$(jq -r .id <<<"$up")" --arg o "$offset" --rawfile c "$WORK/agent.b64" '{upload: $id, offset: $o, files: [{field: "chunk", filename: "chunk", content_base64: $c}]}' >"$WORK/agent.args"
    chunk=$(mcp_file drive_uploads_put "$WORK/agent.args")
  done
  expect "an agent uploads in 2 MiB chunks" '.done and .item.size == 3145728' "$chunk"
  expect "an agent lists the drive" '.items | length > 0' "$(mcp drive_items_list '{}')"
  expect "an agent gets a download link" '.url | test("/dl/")' "$(mcp drive_files_link "$(jq -cn --arg id "$id" '{id: $id}')")"
  expect "an agent deletes the file" '. == null or . == "" or . == "null"' "$(mcp drive_items_delete "$(jq -cn --arg id "$id" '{id: $id}')")"
}

# A person with a password and a CLI profile of their own.
person() {
  local name=$1 email=$2 password=$3 profile=$4 made
  made=$(admin people get "$email" 2>/dev/null || true)
  if ! jq -e '.id' >/dev/null 2>&1 <<<"$made"; then
    made=$(admin people create --data "$(jq -cn --arg n "$name" --arg e "$email" --arg p "$password" '{name: $n, email: $e, password: $p, roles: ["member"]}')")
  fi
  OMZ_PASSWORD="$password" timeout 60 "$OMZERO" login --url "$BASE" --fingerprint "$FINGERPRINT" --email "$email" --profile "$profile" >/dev/null
  jq -r .id <<<"$made"
}

people() {
  step "Sharing with a member"
  local ben dee folder share shared root first files
  ben=$(person "Ben Example" "ben.$RUN@example.com" "Ben-Example-Pass-7" drive-ben)
  folder=$(admin drive folders create --data "$(jq -cn --arg n "Board pack $RUN" '{name: $n}')")
  printf 'agenda: budget, hiring, roadmap\n' >"$WORK/agenda.txt"
  admin drive files upload --file "file=@$WORK/agenda.txt" --parent_id "$(jq -r .id <<<"$folder")" >/dev/null
  share=$(admin drive shares create "$(jq -r .id <<<"$folder")" --data "$(jq -cn --arg p "$ben" '{person_id: $p, role: "viewer"}')")
  expect "share with a person" ".target.id == \"$ben\" and .role == \"viewer\"" "$share"
  shared=$(as drive-ben drive shared list)
  expect "the member sees it under shared with me" "[.items[].item.name] | index(\"Board pack $RUN\") != null" "$shared"
  files=$(as drive-ben drive items list --parent_id "$(jq -r .id <<<"$folder")")
  expect "the member reads the folder by its id" '[.items[].name] == ["agenda.txt"]' "$files"
  refused "a viewer cannot add files" 'drive_denied|forbidden' as drive-ben drive folders create --data "$(jq -cn --arg p "$(jq -r .id <<<"$folder")" '{name: "x", parent_id: $p}')"
  expect "the member was told" '[.items[] | select(.data.module == "drive")] | length >= 1' "$(as drive-ben notify inbox 2>/dev/null || echo '{"items": []}')"

  step "Deleting a person hands their files over"
  dee=$(person "Dee Example" "dee.$RUN@example.com" "Dee-Example-Pass-7" drive-dee)
  printf 'client list\n' >"$WORK/clients.txt"
  local clients handbooks link token me
  clients=$(as drive-dee drive files upload --file "file=@$WORK/clients.txt" | jq -r .id)
  handbooks=$(as drive-dee drive folders create --data '{"name": "Handbooks"}' | jq -r .id)
  link=$(as drive-dee drive links create "$clients" --data '{"role": "view"}')
  token=$(jq -r '.url | split("/drive/s/")[1]' <<<"$link")
  me=$(admin api GET /api/me | jq -r .id)
  as drive-dee drive shares create "$handbooks" --data "$(jq -cn --arg p "$me" '{person_id: $p, role: "viewer"}')" >/dev/null
  admin people delete "$dee" --receiver "$ben" >/dev/null && pass "people.delete with a receiver"
  expect "the leaver's public link still works" '.name == "clients.txt"' "$(admin drive public get "$token")"
  expect "the leaver's share still works" '[.items[].item.name] | index("Handbooks") != null' "$(admin drive shared list)"
  root=$(as drive-ben drive items list)
  first=$(jq -c '.items[0]' <<<"$root")
  expect "the hand-over folder comes first in the receiver's drive" '.name == "Dee Example" and .handover.from_name == "Dee Example"' "$first"
  expect "it holds the leaver's files" '[.items[].name] | sort == ["Handbooks", "clients.txt"]' "$(as drive-ben drive items list --parent_id "$(jq -r .id <<<"$first")")"
  expect "hand-overs list" '.items | length == 1' "$(as drive-ben drive handovers list)"
  as drive-ben drive items delete "$(jq -r .id <<<"$first")" >/dev/null && pass "the receiver deletes the folder"
  expect "the hand-over is closed" '.items == []' "$(as drive-ben drive handovers list)"
  refused "an invalid receiver is refused" 'drive_receiver_invalid' admin people delete "$ben" --receiver "$ben"
  admin people delete "$ben" >/dev/null && pass "delete the member (files to the admin)"
}

# Waits until Drive answers `.ready` the way `want` says (true or false).
drive_ready() {
  local want=$1
  for _ in $(seq 1 60); do
    admin drive admin status | jq -e ".busy == false and (.ready == $want)" >/dev/null && return 0
    sleep 5
  done
  return 1
}

pending() {
  step "Deleting a person without a receiver while Drive is off keeps their files"
  local fay answer waiting given folder inside
  fay=$(person "Fay Example" "fay.$RUN@example.com" "Fay-Example-Pass-7" drive-fay)
  printf 'site survey\n' >"$WORK/survey.txt"
  as drive-fay drive files upload --file "file=@$WORK/survey.txt" >/dev/null
  admin drive admin disable >/dev/null
  drive_ready false || fail "Drive did not stop"
  # `omzero api` prints `null` for an answer without a body and exits 0 only on success.
  answer=$(admin api DELETE "/api/v1/people/$fay" 2>&1; echo "exit=$?")
  expect "the delete answers as v0.2.5 (success, no body)" 'test("^(null\\s*)?exit=0$")' "$(jq -Rn --arg a "$answer" '$a | gsub("\\s+$"; "")')"
  admin drive admin enable >/dev/null
  drive_ready true || fail "Drive did not start again"
  # Through `api`: a CLI that fetched the API description before this build does not know `--status` yet.
  waiting=$(admin api GET "/api/v1/drive/handovers?status=pending")
  expect "the files wait as a pending hand-over" "[.items[] | select(.leaver_id == \"$fay\") | .reason] == [\"Drive was turned off.\"]" "$waiting"
  given=$(admin api POST "/api/v1/drive/handovers/$(jq -r --arg f "$fay" '.items[] | select(.leaver_id == $f) | .id' <<<"$waiting")/assign" --data "$(jq -cn --arg r "$(admin api GET /api/me | jq -r .id)" '{receiver: $r}')")
  expect "an admin hands them over later" '.status == "open" and .folder_name == "Fay Example"' "$given"
  folder=$(admin drive items list | jq -r '.items[] | select(.name == "Fay Example" and .handover != null) | .id')
  inside=$(admin drive items list --parent_id "$folder")
  expect "the folder holds her files" '[.items[].name] == ["survey.txt"]' "$inside"
  admin drive handovers delete "$(jq -r .id <<<"$given")" >/dev/null && pass "the receiver deletes them"
}

backup() {
  step "services.backup of Drive's files"
  local file after
  file=$(admin services backup --id drive | jq -r '.file // .path // .name')
  pass "backup $file"
  printf 'made after the backup\n' >"$WORK/after.txt"
  after=$(admin drive files upload --file "file=@$WORK/after.txt" --name "after-backup.txt" | jq -r .id)
  admin services restore --id drive --data "$(jq -cn --arg f "$file" '{file: $f}')" | jq -c . >/dev/null
  for _ in $(seq 1 60); do
    admin drive admin status | jq -e '.ready' >/dev/null && break
    sleep 5
  done
  if admin drive items get "$after" >/dev/null 2>&1; then fail "the file made after the backup survived the restore"; else pass "the restore took Drive back to the backup"; fi
}

purge() {
  step "drive.admin_purge"
  expect "purge" '.phase == "absent"' "$(admin drive admin purge --data '{"confirm": "drive"}')"
  if [[ -n "${OMZ_BOX_SSH:-}" ]]; then
    local left
    left=$($OMZ_BOX_SSH "sudo timeout 60 k3s kubectl -n $NAMESPACE get deploy,svc,pvc,secret -l omzero.io/service=omz-drive -o name" || true)
    [[ -z "$left" ]] && pass "no Drive object is left on K3s" || fail "left on K3s: $left"
  fi
}

case "$COMMAND" in
  install) install ;;
  api) api ;;
  big) big ;;
  mcp) mcp_calls ;;
  people) people ;;
  pending) pending ;;
  backup) backup ;;
  purge) purge ;;
  all) install && api && big && mcp_calls && people && pending && backup ;;
  *) die "unknown command $COMMAND" ;;
esac
echo
[[ $FAILS -eq 0 ]] && echo "drive live $COMMAND: PASS" || die "$FAILS check(s) failed"
