#!/usr/bin/env bash
# Records the Rust `omzero` output for help, version, and usage errors.
# Saves stdout, stderr, and exit codes for each case in `golden.json`.
# `commands.test.ts` replays each case through `runCli`.
# It checks exit codes, streams, parsing, help selection, version bytes, and wording.
#
# Each case must exit in clap before a command runs.
# Accepted exit codes are 0 and 2.
# Exit 0 must not write to stderr.
#
#   ORACLE=/path/to/omzero server/src/cli/testdata/help/capture.sh
set -euo pipefail

ORACLE=${ORACLE:?set ORACLE to the Rust omzero binary}
DIR=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
EMPTY_HOME=$WORK/home
mkdir -p "$EMPTY_HOME"
CASES=$WORK/cases.jsonl
: >"$CASES"
declare -A SEEN=()
COUNT=0

# shellcheck source=record.sh
. "$DIR/record.sh"

# The visible subcommands of a command, from its help ("help" left out).
subcommands_of() {
  env -i "HOME=$EMPTY_HOME" PATH=/usr/bin:/bin timeout 10 "$ORACLE" "$@" --help |
    awk '/^Commands:/ {f = 1; next} f && /^$/ {exit} f {print $1}' | grep -vx help || true
}

# The usage line of a command's help.
usage_of() {
  env -i "HOME=$EMPTY_HOME" PATH=/usr/bin:/bin timeout 10 "$ORACLE" "$@" --help | grep '^Usage:'
}

# The value-taking options of a command (`--name <VALUE>` lines of its help).
options_of() {
  env -i "HOME=$EMPTY_HOME" PATH=/usr/bin:/bin timeout 10 "$ORACLE" "$@" --help |
    awk '/^Options:/ {f = 1; next} f && /^$/ {exit} f' | grep -oE -- '--[a-z0-9-]+ <' | sed 's/ <$//' || true
}

# Every command path, depth first; the hidden `update-finish` too.
PATHS=()
walk() {
  PATHS+=("$*")
  local sub
  for sub in $(subcommands_of "$@"); do
    walk "$@" "$sub"
  done
}
walk
PATHS+=("update-finish")

for path in "${PATHS[@]}"; do
  read -r -a words <<<"$path"
  plain "${words[@]}" --help
  plain "${words[@]}" -h
  plain help "${words[@]}"
  if [ ${#words[@]} -ge 2 ]; then
    plain "${words[0]}" help "${words[@]:1}"
  fi
  subs=$(subcommands_of "${words[@]}")
  usage=$(usage_of "${words[@]}")
  if [ -n "$subs" ]; then
    plain "${words[@]}" help
    if [[ $usage == *"<COMMAND>"* ]]; then
      # A required subcommand: help on stderr without arguments, an error with flags only.
      plain "${words[@]}"
      plain "${words[@]}" --json
      plain --local "${words[@]}" --json
    fi
    first=$(head -n1 <<<"$subs")
    # Unknown words are generated API commands at the top and under `server`.
    if [ ${#words[@]} -ge 1 ] && [ "${words[0]}" != server ] || [ ${#words[@]} -ge 2 ]; then
      plain "${words[@]}" "${first%?}"
      plain "${words[@]}" zzz
      plain "${words[@]}" -- "$first"
    fi
  else
    plain "${words[@]}" --nope
    plain "${words[@]}" --jsn
    plain "${words[@]}" --json=1
    plain "${words[@]}" -x
    for option in $(options_of "${words[@]}"); do
      plain "${words[@]}" "$option"
    done
    # Without arguments only where the usage shows something required.
    rest=${usage#*"omzero ${path}"}
    if [[ $rest == *"<"* ]]; then
      plain "${words[@]}"
    fi
  fi
done

# The top level.
plain
plain --version
plain -V
plain -V --nope
plain --version extra
plain -hV
plain version extra
plain version
plain version --json
plain --nope
plain -x
plain --yse login
plain --emial login
plain --jsno account
plain --json=true
plain --local --json=1
plain --json --json version
plain --json --local
plain help nope
plain help account nope
plain help --help
plain help help
plain help help help
plain account help nope
plain help update-finish
plain help server update settings set

# Global flags before and after the command.
plain --json login
plain login --json
plain --json --local account passkeys
plain --local server update --json
plain account --json passkeys --local
plain --json setup sso --local
plain account --json --json show

# login: a required group, conflicts, `required_unless_present_any`.
plain login --passkey
plain login --google
plain login --passkey --email a
plain login https://x --passkey --google
plain login a --url b
plain login a b
plain login --email=a --email=b
plain login --url u --yes=x
plain login --yse
plain login -- --url
plain login a --profile

# account, admin, profile.
plain account password --remove --current x
plain account password --new x --remove
plain account passkeys rename a
plain account passkeys rename a b c
plain account show extra
plain account passkey
plain admin reset-password a --permanent=yes
plain admin reset-pasword
plain profile use a b
plain profile shw

# setup: `required_unless_present`, `requires`, conflicts with a positional.
plain setup domain
plain setup sso
plain setup domain --skip x
plain setup domain x --skip --no-meetings
plain setup domain --no-meetings
plain setup sso --google-client-id x
plain setup sso --skip --google-client-id x
plain setup sso --google-client-secret s --skip
plain setup admin --name n --email e
plain setup admin --name n
plain setup status --timeout -5
plain setup status --timeout abc
plain setup status --timeout 99999999999999999999
plain setup status --timeout=
plain setup pair a b

# server: ranges, bool-ish values, conflicts, paths.
plain server domain set x --no-meetings --meetings
plain server domain set x --timeout=
plain server domain set x --timeout -1
plain server domain set x --timeout +x
plain server certificate set --cert a
plain server certificate set --cert= --key k
plain server hostnames set erp --prefix p --upstream u --port 70000
plain server hostnames set erp --upstream u
plain server update settings set --check-every-hours 25
plain server update settings set --check-every-hours 0
plain server update settings set --check-every-hours=+5 --window
plain server update settings set --check maybe
plain server update settings set --check=
plain server update settings set --check
plain server update settings set --auto-install Yes --check-every-hours -3
plain server update settings sett
plain server update sttus
plain server update apply --timeout x
plain server update apply --timeout 18446744073709551616

# modules.
plain modules logs x --lines -1
plain modules logs x --lines abc
plain modules logs x --lines 99999999999
plain modules logs x --lines=+5x
plain modules secret a
plain modules remove x --purge=1
plain modules instal

# api: positionals, conflicts with repeated options.
plain api GET
plain api --data x
plain api GET /x --data a --file b
plain api GET /x --field f=v --data a
plain api GET /x --file

# install: ports and IP addresses.
plain install --port 70000
plain install --port abc
plain install --port=
plain install --port -1
plain install --public-ip nope
plain install --public-ip 1.2.3
plain install --public-ip 01.2.3.4
plain install --public-ip 256.1.1.1
plain install --public-ip 1.2.3.4.5
plain install --public-ip ::ffff:1.2.3.4 --plain=
plain install --public-ip fe80::1%eth0
plain install --public-ip 2001:db8::1 --port 99999
plain install --public-ip 1:2:3:4:5:6:7:8:9
plain install --public-ip ::1.2.3.4 --yes=no
plain install --runtime k3s
plain install --k3s-config=

# serve, update-finish, self-update, mcp, status.
plain serve --config=
plain serve extra
plain update-finish --job=
plain self-update --chek
plain mcp config extra
plain mcp confg
plain status --watch=1
record 0 OMZ_CONFIG= -- serve
record 0 OMZ_CONFIG=/srv/omz/server.toml -- serve --help
record 0 OMZ_CONFIG=/srv/omz/server.toml -- serve -h
record 0 OMZ_PASSWORD=secret -- account password --remove
record 0 OMZ_GOOGLE_CLIENT_SECRET=s -- setup sso --skip
record 0 OMZ_PASSWORD=secret -- setup admin --name n
record 0 OMZ_PASSWORD=secret OMZ_NEW_PASSWORD=new -- login --help

# Terminal styling: colors on a terminal, and the variables that turn them on or off.
for args in "--help" "login --help" "serve --help" "server update settings set --help" "help account" \
  "account" "--json" "login" "login --nope" "login --emial" "account shw" "setup domain --skip x" \
  "install --port 70000" "api GET /x --data a --file b" "-V" "server update settings set --check" \
  "--local --json=1" "account -- show" "modules logs x --lines -1" "--emial login" "help nope" \
  "setup sso --google-client-id x" "login --email=a --email=b"; do
  read -r -a words <<<"$args"
  styled "${words[@]}"
done
record 1 NO_COLOR=1 -- login --help
record 1 NO_COLOR=1 -- login --nope
record 1 NO_COLOR= -- login --nope
record 1 CLICOLOR=0 -- --help
record 1 CLICOLOR=0 CLICOLOR_FORCE=1 -- --help
record 1 TERM=dumb -- login --nope
record 1 TERM- -- login --nope
record 1 TERM- CI=1 -- login --nope
record 1 TERM- CLICOLOR=1 -- account shw
record 0 CLICOLOR_FORCE=1 -- login --help
record 0 CLICOLOR_FORCE=1 -- login --nope
record 0 CLICOLOR_FORCE=1 NO_COLOR=1 -- login --nope
record 0 CLICOLOR=1 TERM=xterm-256color -- login --nope

jq -s --arg oracle "$("$ORACLE" --version)" '{oracle: $oracle, cases: .}' "$CASES" >"$DIR/golden.json"
echo "recorded $COUNT cases into $DIR/golden.json"
