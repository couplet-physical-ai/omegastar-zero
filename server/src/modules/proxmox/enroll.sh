#!/bin/bash
# Gives Omegastar Zero read-only access to this Proxmox VE node and its cluster, or takes it away with --remove.
# Run as root on any node, as the page prints it.
# s=$(curl ...) && bash -c "$s" enroll.sh <code> [--url https://<address of this node>:8006]
# Running it again makes a new token; the old one stops working once Omegastar Zero has taken the new one.
# Nothing on the node changes until Omegastar Zero answers at its address and with its pinned certificate.
# A failed run keeps the older tokens: an enrolled node stays enrolled.
# It removes what it made, except a token Omegastar Zero may have saved.
set -euo pipefail

# Bash reads this whole group before it runs any of it, so a download cut short runs nothing.
{
OMZ_URL='@OMZ_URL@'
OMZ_PIN='@OMZ_PIN@'
ROLE=OMZMonitor
USER_ID=omz@pve
PRIVS=Sys.Audit,Sys.Syslog,VM.Audit,Datastore.Audit,Pool.Audit,SDN.Audit

fail() {
	echo "error: $*" >&2
	exit 1
}

usage() {
	echo "usage: enroll.sh <code> [--url https://<host>:8006]" >&2
	echo "       enroll.sh --remove" >&2
	exit 2
}

code=
url=
remove=
while [ $# -gt 0 ]; do
	case "$1" in
	--remove) remove=1 ;;
	--url)
		[ $# -ge 2 ] || usage
		url=$2
		shift
		;;
	-*) usage ;;
	*) code=$1 ;;
	esac
	shift
done

[ "$(id -u)" -eq 0 ] || fail "run this as root on a Proxmox VE node"
command -v pveum >/dev/null 2>&1 || fail "pveum not found: run this on a Proxmox VE node"
[ -e /etc/pve/local ] || fail "/etc/pve is not mounted; start pve-cluster first"
node=$(basename "$(readlink -f /etc/pve/local)")

# The tokens this script made: `omz` by version 0.2.5, `omz-<random hex>` since.
tokens() {
	pveum user token list "$USER_ID" --output-format json 2>/dev/null |
		grep -o '"tokenid" *: *"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/' | grep -E '^omz(-[0-9a-f]+)?$' || true
}

drop_token() {
	pveum acl delete / --tokens "$USER_ID!$1" --roles "$ROLE" >/dev/null 2>&1 || true
	pveum user token remove "$USER_ID" "$1" >/dev/null 2>&1 || true
}

if [ -n "$remove" ]; then
	for old in $(tokens); do
		drop_token "$old"
	done
	pveum acl delete / --users "$USER_ID" --roles "$ROLE" >/dev/null 2>&1 || true
	pveum user delete "$USER_ID" >/dev/null 2>&1 || true
	pveum role delete "$ROLE" >/dev/null 2>&1 || true
	echo "Removed the Omegastar Zero user, token and role from $node"
	exit 0
fi
[ -n "$code" ] || usage

cert_of() {
	if [ -f "/etc/pve/nodes/$1/pveproxy-ssl.pem" ]; then
		echo "/etc/pve/nodes/$1/pveproxy-ssl.pem"
	else
		echo "/etc/pve/nodes/$1/pve-ssl.pem"
	fi
}

fingerprint_of() {
	openssl x509 -in "$1" -noout -fingerprint -sha256 | cut -d= -f2
}

fingerprint=$(fingerprint_of "$(cert_of "$node")")
certs=
for dir in /etc/pve/nodes/*/; do
	name=$(basename "$dir")
	cert=$(cert_of "$name")
	[ -f "$cert" ] || continue
	certs="$certs${certs:+,}{\"name\":\"$name\",\"fingerprint\":\"$(fingerprint_of "$cert")\"}"
done
cluster=$(awk '$1 == "cluster_name:" { print $2; exit }' /etc/pve/corosync.conf 2>/dev/null || true)

if [ -z "$url" ]; then
	omz_host=$(printf '%s' "$OMZ_URL" | sed -e 's#^https://##' -e 's#[:/].*$##')
	omz_ip=$(getent ahostsv4 "$omz_host" 2>/dev/null | awk 'NR == 1 { print $1 }' || true)
	if [ -n "$omz_ip" ]; then
		src=$(ip -4 route get "$omz_ip" 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' || true)
		[ -z "$src" ] || url="https://$src:8006"
	fi
fi

fetch() {
	if [ -n "$OMZ_PIN" ]; then
		curl -sS -k --pinnedpubkey "$OMZ_PIN" --connect-timeout 20 "$@"
	else
		curl -sS --connect-timeout 20 "$@"
	fi
}

# The same address, pin and trust the post-back uses below, before any user, role, ACL or token changes.
if fetch -f -o /dev/null "$OMZ_URL/api/v1/proxmox/enroll.sh"; then
	:
else
	case $? in
	35 | 51 | 60 | 90) fail "this node does not trust the certificate of Omegastar Zero at $OMZ_URL, so nothing changed on $node" ;;
	*) fail "Omegastar Zero at $OMZ_URL did not answer, so nothing changed on $node" ;;
	esac
fi

# From here a run that stops early removes what it made. Older tokens stay until Omegastar Zero takes the new one.
token=
made_role=
made_user=
undo=1
# shellcheck disable=SC2317 # The EXIT trap below runs it.
take_back() {
	[ -n "$undo" ] || return 0
	[ -z "$token" ] || drop_token "$token"
	if [ -n "$made_user" ]; then
		pveum acl delete / --users "$USER_ID" --roles "$ROLE" >/dev/null 2>&1 || true
		pveum user delete "$USER_ID" >/dev/null 2>&1 || true
	fi
	if [ -n "$made_role" ]; then
		pveum role delete "$ROLE" >/dev/null 2>&1 || true
	fi
	echo "$node is back as it was before this run" >&2
}
trap take_back EXIT
trap 'exit 1' INT TERM HUP

if pveum role add "$ROLE" --privs "$PRIVS" >/dev/null 2>&1; then
	made_role=1
else
	pveum role modify "$ROLE" --privs "$PRIVS"
fi
if pveum user add "$USER_ID" --comment "Omegastar Zero monitoring, read only" >/dev/null 2>&1; then
	made_user=1
else
	pveum user modify "$USER_ID" --enable 1
fi
pveum acl modify / --users "$USER_ID" --roles "$ROLE"
new=omz-$(openssl rand -hex 4)
made=$(pveum user token add "$USER_ID" "$new" --privsep 1 --comment "Omegastar Zero" --output-format json)
token=$new
secret=$(printf '%s' "$made" | sed -n 's/.*"value" *: *"\([^"]*\)".*/\1/p')
[ -n "$secret" ] || fail "pveum made no token secret"
pveum acl modify / --tokens "$USER_ID!$token" --roles "$ROLE"

json_or_null() {
	if [ -n "$1" ]; then printf '"%s"' "$1"; else printf 'null'; fi
}

body=$(printf '{"code":"%s","url":%s,"token_id":"%s","token_secret":"%s","fingerprint":"%s","node":"%s","cluster":%s,"nodes":[%s]}' \
	"$code" "$(json_or_null "$url")" "$USER_ID!$token" "$secret" "$fingerprint" "$node" "$(json_or_null "$cluster")" "$certs")

# Omegastar Zero may have saved the new token even when its answer got lost, so only a refusal, or a post that never
# left this node, removes it.
undo=
reply=$(fetch -X POST -H 'content-type: application/json' --data-binary @- -w '\n%{http_code} %{size_upload}' \
	"$OMZ_URL/api/v1/proxmox/enroll" <<<"$body") || true
answer=${reply%$'\n'*}
read -r status sent <<<"${reply##*$'\n'}" || true
case $status in
2??) ;;
*)
	reason=$(printf '%s' "$answer" | sed -n 's/.*"message" *: *"\([^"]*\)".*/\1/p')
	if [ -n "$reason" ] || [ "${sent:-0}" = 0 ]; then
		undo=1
		fail "${reason:-Omegastar Zero at $OMZ_URL did not answer}"
	fi
	echo "error: Omegastar Zero at $OMZ_URL did not answer" >&2
	echo "The new token $USER_ID!$token stays in case Omegastar Zero saved it, and older tokens still work." >&2
	echo "Run the command again with a new code." >&2
	exit 1
	;;
esac

for old in $(tokens); do
	[ "$old" = "$token" ] || drop_token "$old"
done

nodes=$(printf '%s' "$answer" | sed -n 's/.*"nodes" *: *\[\([^]]*\)\].*/\1/p' | tr -d '"' | sed 's/,/, /g')
if [ -n "$cluster" ]; then
	echo "Added $node ($cluster) to Omegastar Zero"
else
	echo "Added $node to Omegastar Zero"
fi
[ -z "$nodes" ] || echo "Monitoring nodes: $nodes"
exit
}
