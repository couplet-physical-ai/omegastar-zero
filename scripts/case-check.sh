#!/usr/bin/env bash
# Fails when tracked paths collide on a file system that ignores letter case, as on macOS and Windows.
# The iPhone and Mac apps are built on macOS.
# Two paths or two directories may not differ only in case.
# Two scripts in one directory may not have names that differ only in case without their extensions.
# There, `import "./GoogleLock"` finds googleLock.ts first.
#
#   scripts/case-check.sh [tree-ish]      default HEAD
set -euo pipefail
export LC_ALL=C
cd "$(dirname "${BASH_SOURCE[0]}")/.."
paths=$(git ls-tree -r --name-only "${1:-HEAD}")
clash() { sort -u | sort -f | uniq -di; }
files=$(clash <<<"$paths")
dirs=$(sed -n 's|/[^/]*$||p' <<<"$paths" | clash)
modules=$(grep -E '\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$' <<<"$paths" | sed -E 's/\.(d\.)?(ts|tsx|mts|cts|js|jsx|mjs|cjs)$//' | clash || true)
if [[ -n "$files$dirs$modules" ]]; then
  echo "case-check: tracked paths that differ only in letter case collide on macOS and Windows:" >&2
  for name in $files $dirs $modules; do
    grep -i -E "^$(sed 's/[][\.*^$+?(){}|]/\\&/g' <<<"$name")(\.[A-Za-z.]+)?(/|$)" <<<"$paths" | sed 's/^/  /' >&2
  done
  exit 1
fi
echo "case-check: no paths differ only in letter case"
