#!/usr/bin/env bash
# Live check of the Sign module on a server that tests/runtime/live.sh set up on K3s.
# It installs Sign through omzero.
# Then it puts documents out for signature over the CLI (`omzero sign ...`) and MCP (`omzero mcp`).
# It checks that every completed document's signed PDF carries a valid digital signature.
# It backs the engine's database up and restores it.
# Signing itself happens in a browser at the links these commands print.
#
#   tests/sign/live.sh install   # sign.admin_install until installed; prints public_url and the certificate.
#   tests/sign/live.sh cli       # a sequential document over the CLI: upload, recipients, fields, send, links.
#   tests/sign/live.sh mcp       # a document over MCP, from an uploaded PDF to its signing links.
#   tests/sign/live.sh status    # every document with each recipient's status.
#   tests/sign/live.sh verify    # pdfsig on the signed PDF of every completed document.
#   tests/sign/live.sh backup    # services.backup, a new draft, services.restore: the draft is gone.
#   tests/sign/live.sh down      # sign.admin_remove.
#
# Uses the same variables as tests/runtime/live.sh (OMZ_LIVE_NAME, OMZ_LIVE_PORT, OMZ_LIVE_NAMESPACE, XDG_STATE_HOME, ...).
# Needs jq, python3 and pdfsig (poppler-utils).
set -euo pipefail

COMMAND=${1:?usage: live.sh install|cli|mcp|status|verify|backup|down}
KIND=k3s
NAME=${OMZ_LIVE_NAME:-omz-live}-$KIND
STATE=${XDG_STATE_HOME:-$HOME/.local/state}/omz-live/$KIND
CLI="$STATE/omzero"
WORK="$STATE/sign"
export XDG_CONFIG_HOME="$STATE/config"
unset OMZ_PROFILE OMZ_URL OMZ_API_KEY OMZ_FINGERPRINT
mkdir -p "$WORK"

die() {
  echo "sign live: $*" >&2
  exit 1
}

step() { printf '\n==> %s\n' "$*"; }

pass() { printf 'ok   %s\n' "$*"; }

admin() { OMZ_PROFILE=$NAME timeout 600 "$CLI" --json "$@"; }

# A small PDF with `pages` pages, written with nothing but python3.
pdf() {
  local path=$1 title=$2 pages=${3:-1}
  python3 - "$path" "$title" "$pages" <<'PY'
import sys
path, title, pages = sys.argv[1], sys.argv[2], int(sys.argv[3])
objs = ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
kids = []
root = 2 + 2 * pages
for n in range(pages):
    text = f"BT /F1 20 Tf 60 740 Td ({title}) Tj ET BT /F1 11 Tf 60 715 Td (Page {n + 1} of {pages}) Tj ET"
    objs.append(f"<< /Length {len(text)} >>\nstream\n{text}\nendstream")
    objs.append(f"<< /Type /Page /Parent {root} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 1 0 R >> >> /Contents {len(objs)} 0 R >>")
    kids.append(len(objs))
objs.append("<< /Type /Pages /Kids [" + " ".join(f"{k} 0 R" for k in kids) + f"] /Count {pages} >>")
objs.append(f"<< /Type /Catalog /Pages {root} 0 R >>")
out, offsets = b"%PDF-1.7\n", []
for n, body in enumerate(objs):
    offsets.append(len(out))
    out += f"{n + 1} 0 obj\n{body}\nendobj\n".encode()
xref = len(out)
out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode() + b"".join(f"{o:010d} 00000 n \n".encode() for o in offsets)
out += f"trailer\n<< /Size {len(objs) + 1} /Root {len(objs)} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
open(path, "wb").write(out)
PY
}

# One MCP tool call over `omzero mcp` on stdio; prints the tool's JSON answer.
mcp() {
  local tool=$1 args=${2:-'{}'} line answer
  local init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"sign-live","version":"1"}}}'
  coproc MCP { OMZ_PROFILE="$NAME" timeout 300 "$CLI" mcp 2>>"$WORK/mcp.log"; }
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

install() {
  step "sign.admin_install"
  admin sign admin install | jq -c '{phase, step}'
  for _ in $(seq 1 120); do
    admin sign admin status | jq -e '.phase == "installed" and .health == "ready"' >/dev/null && break
    admin sign admin status | jq -e '.phase == "failed"' >/dev/null && die "$(admin sign admin status | jq -r .error)"
    sleep 5
  done
  admin sign admin status | jq -c '{phase, health, image, public_url, hook_url, people, certificate: .certificate.subject, problem}'
  admin sign info | jq -c '{status, public_url, email, you, can}'
}

cli() {
  step "A sequential document over the CLI"
  pdf "$WORK/cli.pdf" "Supply Agreement (CLI)" 2
  local id
  id=$(admin sign documents-create --file "file=@$WORK/cli.pdf" --title "Supply Agreement (CLI)" | jq -r .id)
  pass "uploaded document $id"
  admin sign recipients-set "$id" --data '{"recipients": [
    {"name": "Nia Ross", "email": "nia@example.net", "role": "signer", "order": 1},
    {"name": "Oto Vargas", "email": "oto@example.net", "role": "approver", "order": 2},
    {"name": "Pam Ito", "email": "pam@example.net", "role": "cc", "order": 3}]}' | jq -c '[.recipients[] | {name, role, order}]'
  admin sign fields-set "$id" --data '{"fields": [
    {"recipient_email": "nia@example.net", "type": "signature", "page": 2, "x": 10, "y": 80, "width": 30, "height": 6},
    {"recipient_email": "nia@example.net", "type": "date", "page": 2, "x": 60, "y": 80, "width": 22, "height": 4},
    {"recipient_email": "nia@example.net", "type": "text", "page": 1, "x": 10, "y": 30, "width": 30, "height": 4, "label": "PO number"},
    {"recipient_email": "oto@example.net", "type": "initials", "page": 2, "x": 80, "y": 90, "width": 10, "height": 4}]}' | jq -c '[.fields[] | .type]'
  admin sign documents-update "$id" --data '{"signing_order": "sequential"}' | jq -c '{signing_order}'
  admin sign documents-send "$id" --data '{}' | jq -c '{status, recipients: [.recipients[] | {name, status}]}'
  step "Signing links to paste anywhere"
  admin sign documents-links "$id" | jq -r '.items[] | "\(.name)\t\(.status)\t\(.url)"' | tee "$WORK/cli-links.tsv"
  admin sign documents-audit "$id" | jq -r '.items[] | "\(.at)  \(.summary)"'
  echo "$id" >"$WORK/cli-id"
}

mcp_doc() {
  step "A document over MCP"
  pdf "$WORK/mcp.pdf" "Change Order 8 (MCP)" 1
  local b64 id
  b64=$(base64 -w0 "$WORK/mcp.pdf")
  mcp sign_info | jq -c '{status, public_url}'
  id=$(mcp sign_documents_create "$(jq -cn --arg c "$b64" '{files: [{field: "file", filename: "change-order-8.pdf", content_base64: $c}], title: "Change Order 8 (MCP)"}')" | jq -r .id)
  pass "uploaded document $id over MCP"
  mcp sign_recipients_set "$(jq -cn --arg id "$id" '{id: $id, body: {recipients: [{name: "Quy Lam", email: "quy@example.net", role: "signer"}, {name: "Rex Bao", email: "rex@example.net", role: "signer"}]}}')" | jq -c '[.recipients[] | .name]'
  mcp sign_fields_set "$(jq -cn --arg id "$id" '{id: $id, body: {fields: [
    {recipient_email: "quy@example.net", type: "signature", page: 1, x: 10, y: 80, width: 30, height: 6},
    {recipient_email: "quy@example.net", type: "checkbox", page: 1, x: 10, y: 40, width: 30, height: 5, options: ["Approved as priced"]},
    {recipient_email: "rex@example.net", type: "signature", page: 1, x: 55, y: 80, width: 30, height: 6},
    {recipient_email: "rex@example.net", type: "radio", page: 1, x: 55, y: 40, width: 30, height: 8, options: ["Ship now", "Hold"]}]}}')" | jq -c '[.fields[] | .type]'
  mcp sign_documents_send "$(jq -cn --arg id "$id" '{id: $id, body: {}}')" | jq -c '{status, links: [.recipients[] | {name, signing_url}]}'
  mcp sign_documents_links "$(jq -cn --arg id "$id" '{id: $id}')" | jq -r '.items[] | "\(.name)\t\(.status)\t\(.url)"' | tee "$WORK/mcp-links.tsv"
  echo "$id" >"$WORK/mcp-id"
}

status() {
  admin sign documents-list --limit 100 | jq -r '.items[] | "\(.id)\t\(.status)\t\(.source)\t\(.title)\t\([.recipients[] | "\(.name)=\(.status)"] | join(", "))"'
}

verify() {
  step "pdfsig on every completed document"
  local ids id good=0 bad=0
  ids=$(admin sign documents-list --status completed --limit 100 | jq -r '.items[].id')
  for id in $ids; do
    OMZ_PROFILE=$NAME timeout 600 "$CLI" sign documents-file "$id" --kind signed >"$WORK/signed-$id.pdf"
    OMZ_PROFILE=$NAME timeout 600 "$CLI" sign documents-file "$id" --kind certificate >"$WORK/certificate-$id.pdf"
    if pdfsig "$WORK/signed-$id.pdf" 2>/dev/null | grep -q "Signature is Valid" &&
      pdfsig "$WORK/signed-$id.pdf" 2>/dev/null | grep -q "Total document signed"; then
      good=$((good + 1))
      printf 'ok   %s  %s bytes, certificate %s bytes\n' "$id" "$(stat -c %s "$WORK/signed-$id.pdf")" "$(stat -c %s "$WORK/certificate-$id.pdf")"
    else
      bad=$((bad + 1))
      printf 'BAD  %s\n' "$id"
      pdfsig "$WORK/signed-$id.pdf" 2>&1 | tail -n 12
    fi
  done
  echo "valid signatures: $good, invalid: $bad"
  [[ $bad -eq 0 ]] || die "invalid signatures"
}

backup() {
  step "services.backup of the engine's database"
  local file draft
  file=$(admin services backup --id sign | jq -r '.file // .path // .name')
  pass "backup $file"
  pdf "$WORK/after.pdf" "After the backup" 1
  draft=$(admin sign documents-create --file "file=@$WORK/after.pdf" --title "After the backup" | jq -r .id)
  pass "draft $draft made after the backup"
  admin services restore --id sign --data "$(jq -cn --arg f "$file" '{file: $f}')" | jq -c .
  for _ in $(seq 1 60); do
    admin sign admin status | jq -e '.health == "ready"' >/dev/null && break
    sleep 5
  done
  if admin sign documents-get "$draft" >/dev/null 2>&1; then
    die "the draft made after the backup survived the restore"
  fi
  pass "the restore took the engine back to the backup: draft $draft is gone"
  status | head -n 5
}

down() {
  admin sign admin remove | jq -c '{phase, health}'
}

case "$COMMAND" in
  install) install ;;
  cli) cli ;;
  mcp) mcp_doc ;;
  status) status ;;
  verify) verify ;;
  backup) backup ;;
  down) down ;;
  *) die "unknown command $COMMAND" ;;
esac
