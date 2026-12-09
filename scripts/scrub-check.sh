#!/usr/bin/env bash
# Fails when a tracked file or its path holds a denylisted word. LICENSE is skipped.
# The denylist stores SHA-256 digests of lowercase words, so the words never appear in the repository.
# Every word is checked, plus each pair of neighbouring words joined with "" and with ".".
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
exec python3 - scripts/scrub-denylist.sha256 <<'PY'
import hashlib
import re
import subprocess
import sys

with open(sys.argv[1], encoding="utf-8") as listing:
    deny = {line.strip() for line in listing if line.strip() and not line.startswith("#")}

WORD = re.compile(r"[a-z0-9]+")
HOST = re.compile(r"[a-z0-9-]+\.(?:apps|docs)\.([a-z0-9-]+)\.com")


def forbidden(line):
    lower = line.lower()
    words = WORD.findall(lower)
    tokens = set(words)
    for first, second in zip(words, words[1:]):
        tokens.add(first + second)
        tokens.add(first + "." + second)
    tokens.update(HOST.findall(lower))
    return any(hashlib.sha256(t.encode()).hexdigest() in deny for t in tokens)


listed = subprocess.run(["git", "ls-files", "-z"], check=True, capture_output=True).stdout
hits = 0
for path in filter(None, listed.decode().split("\0")):
    if forbidden(path):
        print(f"{path}: forbidden word in the path")
        hits += 1
    if path == "LICENSE":
        continue
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except FileNotFoundError:
        continue
    if b"\0" in data[:8192]:
        continue
    for number, line in enumerate(data.decode("utf-8", "replace").splitlines(), 1):
        if forbidden(line):
            print(f"{path}:{number}: forbidden word")
            hits += 1

if hits:
    print(f"scrub-check: {hits} hit(s)", file=sys.stderr)
    sys.exit(1)
print("scrub-check: clean")
PY
