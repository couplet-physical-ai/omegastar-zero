# Used by capture.sh: runs a program in a minimal environment and appends
# its stdout, stderr and exit code as one JSON line to $CASES. The caller sets ORACLE, WORK,
# EMPTY_HOME and CASES, declares `SEEN` (an associative array) and `COUNT`.

# record TTY [NAME=VALUE...] -- ARG...
# Runs the oracle with only HOME (an empty directory), PATH and the given variables. With TTY=1
# both streams are terminals (TERM=xterm-256color unless given): stdout and stderr are each
# captured in a run of their own under script(1), without the pty's CRLF translation.
record() {
  local tty=$1
  shift
  local envs=()
  while [ "$1" != "--" ]; do
    envs+=("$1")
    shift
  done
  shift
  local args=("$@")
  local key="$tty|${envs[*]-}|${args[*]-}"
  if [ -n "${SEEN[$key]-}" ]; then return; fi
  SEEN[$key]=1
  local base=(env -i "HOME=$EMPTY_HOME" PATH=/usr/bin:/bin)
  local code=0
  if [ "$tty" = 1 ]; then
    local term=(TERM=xterm-256color)
    local e
    for e in "${envs[@]}"; do
      case $e in TERM=* | TERM-) term=() ;; esac
    done
    local runenv=()
    for e in "${envs[@]}"; do
      [ "$e" != TERM- ] && runenv+=("$e")
    done
    local quoted
    quoted=$(printf '%q ' "$ORACLE" "${args[@]}")
    "${base[@]}" "${term[@]}" "${runenv[@]}" script -qec "stty -onlcr; exec timeout 10 $quoted 2>/dev/null" /dev/null >"$WORK/out" || code=$?
    local code2=0
    "${base[@]}" "${term[@]}" "${runenv[@]}" script -qec "stty -onlcr; exec timeout 10 $quoted 2>&1 >/dev/null" /dev/null >"$WORK/err" || code2=$?
    if [ "$code" != "$code2" ]; then
      echo "exit codes differ between runs: ${args[*]}" >&2
      exit 1
    fi
  else
    "${base[@]}" "${envs[@]}" timeout 10 "$ORACLE" "${args[@]}" >"$WORK/out" 2>"$WORK/err" || code=$?
  fi
  if [ "$code" != 0 ] && [ "$code" != 2 ]; then
    echo "case ran a command (exit $code): ${envs[*]-} ${args[*]-}" >&2
    cat "$WORK/err" >&2
    exit 1
  fi
  if [ "$code" = 0 ] && [ -s "$WORK/err" ]; then
    echo "exit 0 with stderr: ${args[*]-}" >&2
    exit 1
  fi
  local envjson
  envjson=$(json_list "${envs[@]}" | jq -c 'map(select(. != "TERM-")) | map(split("=") | {key: .[0], value: (.[1:] | join("="))}) | from_entries')
  if [ "$tty" = 1 ]; then
    local hasterm=0 e
    for e in "${envs[@]}"; do case $e in TERM=* | TERM-) hasterm=1 ;; esac; done
    [ $hasterm = 0 ] && envjson=$(jq -nc --argjson e "$envjson" '$e + {TERM: "xterm-256color"}')
  fi
  local argv
  argv=$(json_list "${args[@]}")
  jq -nc --argjson argv "$argv" --argjson env "$envjson" --argjson tty "$([ "$tty" = 1 ] && echo true || echo false)" \
    --rawfile stdout "$WORK/out" --rawfile stderr "$WORK/err" --argjson code "$code" \
    '{argv: $argv, env: $env, tty: $tty, code: $code, stdout: $stdout, stderr: $stderr}' >>"$CASES"
  COUNT=$((COUNT + 1))
}

# A JSON array of the arguments (through stdin: jq reads flags such as --help among --args).
json_list() {
  if [ $# = 0 ]; then
    echo '[]'
  else
    printf '%s\0' "$@" | jq -Rsc 'split("\u0000") | .[:-1]'
  fi
}

plain() { record 0 -- "$@"; }
styled() { record 1 -- "$@"; }
