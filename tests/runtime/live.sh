#!/usr/bin/env bash
# Live check of the bundled services on one runtime, podman or K3s.
# It sets the server up against a native PostgreSQL database, then checks sign-in, the chat realm and health.
# It also checks restarts and an image rollout that keeps the data.
#
# Runs on the Linux machine itself, as a user with sudo, with podman or K3s installed.
# PostgreSQL runs natively: `sudo -u postgres psql` must work.
# Each runtime gets its own daemon, database, role and directory, so podman and K3s can run side by side.
#
#   tests/runtime/live.sh relay <address>
#   tests/runtime/live.sh up <podman|k3s> [omzero]
#   tests/runtime/live.sh check <podman|k3s>
#   tests/runtime/live.sh restart <podman|k3s>
#   tests/runtime/live.sh upgrade <podman|k3s> <omzero>
#   tests/runtime/live.sh down <podman|k3s>
#   tests/runtime/live.sh unrelay
#
# `relay` serves the native PostgreSQL on <address>:5432 to containers and pods, and `unrelay` removes it.
# `up` runs setup until done.
# `check` signs in, then reads the chat realm, the health of every service and server.runtime.show.
# `restart` restarts the daemon, and k3s.service on K3s.
# `upgrade` starts a build with other pinned images and proves that the rollout kept the data written before it.
# `down` removes everything.
#
# See tests/runtime/README.md for the variables.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
COMMAND=${1:?usage: live.sh relay|up|check|restart|upgrade|down|unrelay …}
KIND=${2:-}
RELAY=omz-live-pgrelay

die() {
  echo "live.sh: $*" >&2
  exit 1
}

step() { printf '\n==> %s\n' "$*"; }

relay_up() {
  local address=${1:?relay needs the address containers and pods reach this machine at}
  sudo tee "/etc/systemd/system/$RELAY.socket" >/dev/null <<EOF
[Unit]
Description=PostgreSQL on $address:5432 for the live runtime test

[Socket]
ListenStream=$address:5432
FreeBind=true

[Install]
WantedBy=sockets.target
EOF
  sudo tee "/etc/systemd/system/$RELAY.service" >/dev/null <<EOF
[Unit]
Description=PostgreSQL relay for the live runtime test
Requires=$RELAY.socket
After=$RELAY.socket

[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:5432
EOF
  sudo systemctl daemon-reload
  sudo systemctl enable --now "$RELAY.socket"
  step "PostgreSQL answers on $address:5432"
  pg_isready -h "$address" -p 5432
}

relay_down() {
  sudo systemctl disable --now "$RELAY.socket" "$RELAY.service" 2>/dev/null || true
  sudo rm -f "/etc/systemd/system/$RELAY.socket" "/etc/systemd/system/$RELAY.service"
  sudo systemctl daemon-reload
}

case "$COMMAND" in
  relay) relay_up "${2:-}"; exit 0 ;;
  unrelay) relay_down; exit 0 ;;
esac

case "$KIND" in
  podman) DEFAULT_PORT=17443 ;;
  k3s) DEFAULT_PORT=17444 ;;
  *) die "the runtime is podman or k3s, not '$KIND'" ;;
esac

NAME=${OMZ_LIVE_NAME:-omz-live}-$KIND
ROOT=${OMZ_LIVE_ROOT:-/var/lib/omz-live}/$KIND
PORT=${OMZ_LIVE_PORT:-$DEFAULT_PORT}
DB=${OMZ_LIVE_DB:-omz_live_$KIND}
DB_HOST=${OMZ_LIVE_DB_HOST:-127.0.0.1}
NAMESPACE=${OMZ_LIVE_NAMESPACE:-omz-live}
INTERNAL_PORT=${OMZ_LIVE_INTERNAL_PORT:-}
ADDRESS=${OMZ_LIVE_ADDRESS:-$(ip -4 route get 192.0.2.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')}
ADMIN_EMAIL=${OMZ_LIVE_ADMIN_EMAIL:-admin@example.com}
STATE=${XDG_STATE_HOME:-$HOME/.local/state}/omz-live/$KIND
BASE="https://127.0.0.1:$PORT"
UNIT=$NAME.service
mkdir -p "$STATE"
chmod 700 "$STATE"
export XDG_CONFIG_HOME="$STATE/config"
unset OMZ_PROFILE OMZ_URL OMZ_API_KEY OMZ_FINGERPRINT
# The daemon runs the copy in $ROOT; the CLI the copy in $STATE, as this user.
OMZERO="$ROOT/omzero"
CLI="$STATE/omzero"

secret() {
  [[ -f "$STATE/$1" ]] || openssl rand -hex 16 >"$STATE/$1"
  cat "$STATE/$1"
}

omz() { OMZ_PROFILE=$NAME timeout 1900 "$CLI" --json "$@"; }

kubectl() { sudo k3s kubectl --namespace "$NAMESPACE" "$@"; }

psql_admin() { sudo -u postgres psql -v ON_ERROR_STOP=1 -qAt "$@"; }

login() {
  timeout 60 curl -sS -k --max-time 50 -H 'Content-Type: application/json' \
    --data "$(jq -n --arg e "$ADMIN_EMAIL" --arg p "$(secret admin-password)" '{email: $e, password: $p}')" \
    "$BASE/api/auth/login"
}

session() { login | jq -r '.session // empty'; }

api() {
  local token=$1 method=$2 path=$3
  shift 3
  timeout 120 curl -sS -k --max-time 110 -X "$method" -H "Authorization: Bearer $token" "$@" "$BASE$path"
}

conf() { sudo sed -n "/^\[$1\]/,/^\[/s/^$2 = \"\(.*\)\"$/\1/p" "$ROOT/server.toml" | head -n 1; }

service_url() {
  local section=$1 default=$2 url
  url=$(conf "$section" url)
  echo "${url:-$default}"
}

wait_need() {
  local want=$1 state
  for _ in $(seq 1 360); do
    state=$(OMZ_PROFILE=$NAME timeout 1900 "$CLI" --json setup status --wait --timeout 1800 2>/dev/null | tail -n 1 || true)
    if jq -e '[.steps[]? | select(.status == "failed")] | length > 0' >/dev/null 2>&1 <<<"$state"; then
      jq -c '[.steps[] | select(.status == "failed") | {id, detail}]' <<<"$state"
      die "setup failed"
    fi
    jq -e --arg w "$want" '(.needs == $w) or ($w == "done" and .done == true)' >/dev/null 2>&1 <<<"$state" && return 0
    sleep 5
  done
  die "setup never got to '$want': $state"
}

wait_ready() {
  for _ in $(seq 1 180); do
    if [[ -n "$(session 2>/dev/null)" ]]; then
      return 0
    fi
    sleep 5
  done
  die "the admin cannot sign in at $BASE"
}

install_binary() {
  local binary=${1:-$REPO/target/debug/omzero}
  [[ -x "$binary" ]] || die "no omzero at $binary; cargo build -p omzero first"
  sudo install -m 0755 "$binary" "$OMZERO"
  install -m 0755 "$binary" "$CLI"
  "$CLI" version
}

write_unit() {
  sudo tee "/etc/systemd/system/$UNIT" >/dev/null <<EOF
[Unit]
Description=Omegastar Zero live runtime test ($KIND)
After=network-online.target podman.socket k3s.service

[Service]
Environment=OMZ_PUBLIC_IP=$ADDRESS
ExecStart=$OMZERO serve --config $ROOT/server.toml
Restart=always
RestartSec=2
KillMode=process
LimitNOFILE=65536
EOF
  sudo systemctl daemon-reload
}

write_config() {
  local runtime="kind = \"$KIND\""
  if [[ "$KIND" == k3s ]]; then
    runtime+=$'\n'"namespace = \"$NAMESPACE\""
  fi
  sudo tee "$ROOT/server.toml" >/dev/null <<EOF
listen = "0.0.0.0:$PORT"
data_dir = "$ROOT/data"

[runtime]
$runtime
EOF
  if [[ -n "$INTERNAL_PORT" ]]; then
    printf '\n[services]\ninternal_port = %s\n' "$INTERNAL_PORT" | sudo tee -a "$ROOT/server.toml" >/dev/null
  fi
  sudo chmod 600 "$ROOT/server.toml"
}

make_database() {
  local password
  password=$(secret db-password)
  step "Database $DB with its own role on the native PostgreSQL"
  if [[ -z "$(psql_admin -c "select 1 from pg_roles where rolname = '$DB'")" ]]; then
    psql_admin -c "create role $DB login password '$password'"
  fi
  # CREATEROLE gives each service module a login of its own; Tasks needs CREATEDB too, for its engine's database.
  psql_admin -c "alter role $DB createrole createdb"
  if [[ -z "$(psql_admin -c "select 1 from pg_database where datname = '$DB'")" ]]; then
    psql_admin -c "create database $DB owner $DB encoding 'UTF8' locale 'C.UTF-8' template template0"
  fi
  psql_admin -d "$DB" -c "select current_database(), pg_encoding_to_char(encoding) from pg_database where datname = '$DB'"
}

up() {
  sudo mkdir -p "$ROOT/data"
  sudo chmod 700 "$ROOT" "$ROOT/data"
  install_binary "${1:-}"
  make_database
  write_config
  write_unit
  step "Starting $UNIT on port $PORT"
  sudo systemctl restart "$UNIT"
  local code=""
  for _ in $(seq 1 60); do
    code=$(sudo cat "$ROOT/data/pairing.txt" 2>/dev/null | grep -o 'OMZ1-[A-Za-z0-9_-]*' | head -n 1 || true)
    [[ -n "$code" ]] && break
    sleep 2
  done
  [[ -n "$code" ]] || die "no pairing code in $ROOT/data/pairing.txt"
  step "Setup"
  OMZ_PROFILE=$NAME timeout 60 "$CLI" setup pair "$code" --profile "$NAME"
  omz setup database "postgres://$DB:$(secret db-password)@$DB_HOST:5432/$DB" | tail -n 1
  wait_need domain
  omz setup domain --skip | tail -n 1
  wait_need sso
  omz setup sso --skip | tail -n 1
  wait_need admin
  OMZ_PASSWORD=$(secret admin-password) OMZ_PROFILE=$NAME timeout 120 "$CLI" setup admin \
    --name "Ada Example" --email "$ADMIN_EMAIL" | tail -n 2
  wait_need done
  OMZ_PROFILE=$NAME "$CLI" setup status | tail -n 14
}

check() {
  local token keycloak vault zulip
  step "Sign in through Keycloak: POST /api/auth/login"
  token=$(session)
  [[ -n "$token" ]] || { login; die "sign-in failed"; }
  api "$token" GET /api/me | jq -c '{email, roles}'
  step "The chat realm and the admin's chat account"
  api "$token" GET /api/v1/chat-info | jq -c .
  keycloak=$(conf runtime keycloak_health_url)
  keycloak=${keycloak:-http://127.0.0.1:9180/kc/health/ready}
  vault=$(service_url vault http://127.0.0.1:8280/vault)
  zulip=$(service_url zulip http://127.0.0.1:8380)
  step "Health at the configured URLs"
  printf 'keycloak  %s  ' "$keycloak"
  curl -sS --max-time 10 "$keycloak" | jq -c .status
  printf 'vault     %s  ' "$vault/alive"
  curl -sS --max-time 10 -o /dev/null -w '%{http_code}\n' "$vault/alive"
  printf 'zulip     %s  ' "$zulip/health"
  curl -sS --max-time 10 -o /dev/null -w '%{http_code}\n' -H 'Host: localhost' "$zulip/health"
  step "Zulip reaches the push bouncer with its own org id and key"
  # shellcheck disable=SC2016 # expanded inside the container
  local ask='id=$(sed -n "s/^zulip_org_id = //p" /etc/zulip/zulip-secrets.conf)
key=$(sed -n "s/^zulip_org_key = //p" /etc/zulip/zulip-secrets.conf)
echo "$SETTING_ZULIP_SERVICES_URL"
curl -sS -m 10 -u "$id:$key" "$SETTING_ZULIP_SERVICES_URL/api/v1/remotes/server/analytics/status"'
  if [[ "$KIND" == k3s ]]; then
    kubectl exec deploy/omz-chat -c zulip -- sh -c "$ask"
    echo
    kubectl exec deploy/omz-chat -c zulip -- sh -c 'echo "LOADBALANCER_IPS=$LOADBALANCER_IPS"'
  else
    sudo podman exec omz-zulip sh -c "$ask"
    echo
    sudo podman exec omz-zulip sh -c 'echo "LOADBALANCER_IPS=$LOADBALANCER_IPS"'
  fi
  step "server.runtime.show"
  api "$token" GET /api/v1/server/runtime |
    jq -c '{kind, namespace, rollout: .rollout.status, services: [.services[] | {id, name, health}]}'
  if [[ "$KIND" == k3s ]]; then
    step "K3s namespace $NAMESPACE"
    kubectl get deployments,services,pvc -o wide
  else
    step "podman"
    sudo podman ps --filter name=omz- --format '{{.Names}}  {{.Image}}  {{.Status}}'
  fi
}

restart() {
  step "Restarting $UNIT"
  sudo systemctl restart "$UNIT"
  if [[ "$KIND" == k3s ]]; then
    step "Restarting k3s.service"
    sudo systemctl restart k3s
    sudo k3s kubectl wait --for=condition=Ready node --all --timeout=300s
    for deployment in $(kubectl get deployments -o name); do
      kubectl rollout status "$deployment" --timeout=900s
    done
  else
    step "Stopping omz-vaultwarden; the daemon starts it again"
    sudo podman stop omz-vaultwarden
    sudo systemctl restart "$UNIT"
  fi
  wait_ready
  for _ in $(seq 1 180); do
    api "$(session)" GET /api/v1/server/runtime |
      jq -e '.rollout.status == "done" and ([.services[] | select(.health != "ready")] | length == 0)' >/dev/null && break
    sleep 5
  done
  check
}

# A marker file in Vaultwarden's volume and the realm's people; both must survive the rollout.
upgrade() {
  local binary=${1:?upgrade needs the omzero build with the new images} token before after
  token=$(session)
  step "Before: a marker in Vaultwarden's volume, the container or pod id, the chat realm"
  if [[ "$KIND" == k3s ]]; then
    kubectl exec deploy/omz-vaultwarden -c vaultwarden -- sh -c 'date +%s > /data/live-marker; cat /data/live-marker'
    before=$(kubectl get pods -l omzero.io/service=omz-vaultwarden -o jsonpath='{.items[0].metadata.uid}')
  else
    sudo podman exec omz-vaultwarden sh -c 'date +%s > /data/live-marker; cat /data/live-marker'
    before=$(sudo podman inspect omz-vaultwarden --format '{{.Id}}')
  fi
  api "$token" GET /api/v1/chat-info | jq -c .
  echo "before: $before"
  step "Installing the new build and restarting $UNIT"
  install_binary "$binary"
  sudo systemctl restart "$UNIT"
  wait_ready
  for _ in $(seq 1 360); do
    api "$(session)" GET /api/v1/server/runtime | jq -e '.rollout.status == "done"' >/dev/null && break
    sleep 5
  done
  api "$(session)" GET /api/v1/server/runtime | jq -c '{rollout, images: [.services[] | {id, health, images: [.containers[].image]}]}'
  step "After: a new container or pod, the same data"
  if [[ "$KIND" == k3s ]]; then
    after=$(kubectl get pods -l omzero.io/service=omz-vaultwarden -o jsonpath='{.items[0].metadata.uid}')
    kubectl get deploy omz-vaultwarden -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
    kubectl exec deploy/omz-vaultwarden -c vaultwarden -- cat /data/live-marker
  else
    after=$(sudo podman inspect omz-vaultwarden --format '{{.Id}}')
    sudo podman inspect omz-vaultwarden --format '{{.ImageName}}'
    sudo podman exec omz-vaultwarden cat /data/live-marker
  fi
  echo "after:  $after"
  [[ "$before" != "$after" ]] || die "the service was not replaced"
  check
}

down() {
  step "Removing $UNIT, the services, the database and $ROOT"
  sudo systemctl disable --now "$UNIT" 2>/dev/null || true
  sudo rm -f "/etc/systemd/system/$UNIT"
  sudo systemctl daemon-reload
  if [[ "$KIND" == k3s ]]; then
    sudo k3s kubectl delete namespace "$NAMESPACE" --ignore-not-found --wait=true --timeout=300s
  else
    sudo podman pod rm --force --ignore omz-chat
    sudo podman rm --force --ignore omz-keycloak omz-vaultwarden
    sudo podman volume rm --force omz-vault-data omz-zulip-data 2>/dev/null || true
  fi
  psql_admin -c "drop database if exists $DB with (force)" -c "drop role if exists $DB"
  sudo rm -rf "$ROOT"
  rm -rf "$STATE"
}

case "$COMMAND" in
  up) up "${3:-}" ;;
  check) check ;;
  restart) restart ;;
  upgrade) upgrade "${3:-}" ;;
  down) down ;;
  *) die "unknown command $COMMAND" ;;
esac
