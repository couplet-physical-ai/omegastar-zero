#!/bin/bash
# Gives Omegastar Zero read-only access to this Proxmox VE node and its cluster, or takes it away with --remove.
# Run as root on any node: curl ... | bash -s -- <code> [--url https://<address of this node>:8006]
# Running it again makes a new token; the old one stops working.
set -euo pipefail

OMZ_URL='@OMZ_URL@'
OMZ_PIN='@OMZ_PIN@'
ROLE=OMZMonitor
USER_ID=omz@pve
TOKEN=omz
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

drop_token() {
	pveum acl delete / --tokens "$USER_ID!$TOKEN" --roles "$ROLE" >/dev/null 2>&1 || true
	pveum user token remove "$USER_ID" "$TOKEN" >/dev/null 2>&1 || true
}

if [ -n "$remove" ]; then
	drop_token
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

pveum role add "$ROLE" --privs "$PRIVS" >/dev/null 2>&1 || pveum role modify "$ROLE" --privs "$PRIVS"
pveum user add "$USER_ID" --comment "Omegastar Zero monitoring, read only" >/dev/null 2>&1 ||
	pveum user modify "$USER_ID" --enable 1
pveum acl modify / --users "$USER_ID" --roles "$ROLE"
drop_token
made=$(pveum user token add "$USER_ID" "$TOKEN" --privsep 1 --comment "Omegastar Zero" --output-format json)
secret=$(printf '%s' "$made" | sed -n 's/.*"value" *: *"\([^"]*\)".*/\1/p')
[ -n "$secret" ] || fail "pveum made no token secret"
pveum acl modify / --tokens "$USER_ID!$TOKEN" --roles "$ROLE"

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

json_or_null() {
	if [ -n "$1" ]; then printf '"%s"' "$1"; else printf 'null'; fi
}

body=$(printf '{"code":"%s","url":%s,"token_id":"%s","token_secret":"%s","fingerprint":"%s","node":"%s","cluster":%s,"nodes":[%s]}' \
	"$code" "$(json_or_null "$url")" "$USER_ID!$TOKEN" "$secret" "$fingerprint" "$node" "$(json_or_null "$cluster")" "$certs")

post() {
	if [ -n "$OMZ_PIN" ]; then
		curl -sS -k --pinnedpubkey "$OMZ_PIN" "$@"
	else
		curl -sS "$@"
	fi
}

if ! answer=$(post --fail-with-body -X POST -H 'content-type: application/json' --data-binary @- \
	"$OMZ_URL/api/v1/proxmox/enroll" <<<"$body"); then
	reason=$(printf '%s' "$answer" | sed -n 's/.*"message" *: *"\([^"]*\)".*/\1/p')
	fail "${reason:-Omegastar Zero at $OMZ_URL did not answer}"
fi

nodes=$(printf '%s' "$answer" | sed -n 's/.*"nodes" *: *\[\([^]]*\)\].*/\1/p' | tr -d '"' | sed 's/,/, /g')
if [ -n "$cluster" ]; then
	echo "Added $node ($cluster) to Omegastar Zero"
else
	echo "Added $node to Omegastar Zero"
fi
[ -z "$nodes" ] || echo "Monitoring nodes: $nodes"
