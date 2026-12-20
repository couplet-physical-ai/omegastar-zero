#!/usr/bin/env bash
# Test certificate fixtures for webpki.test.ts.
# Regenerate the fixtures with `bash mk.sh`.
# The script uses a temporary directory and writes output here.
# Each root is named `<name>-root.pem` and contains one certificate.
# Each chain file contains the leaf certificate, intermediates, and leaf key when served.
set -euo pipefail
out="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"

key() { # name kind: rsa<bits> | p256 | p384 | p521 | ed25519
  case "$2" in
    rsa*) openssl genpkey -algorithm RSA -pkeyopt "rsa_keygen_bits:${2#rsa}" -out "$1.key" 2>/dev/null ;;
    p256) openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1.key" 2>/dev/null ;;
    p384) openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out "$1.key" 2>/dev/null ;;
    p521) openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-521 -out "$1.key" 2>/dev/null ;;
    ed25519) openssl genpkey -algorithm ED25519 -out "$1.key" 2>/dev/null ;;
  esac
}
CA='basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n'
SAN='basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n'
root() { # name kind digest
  key "$1" "$2"
  openssl req -x509 -new -key "$1.key" -subj "/CN=webpki $1" -days 36500 ${3:+-$3} -out "$1.crt" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
}
issue() { # name kind issuer ext digest [extra signing options...]
  local name="$1" kind="$2" issuer="$3" ext="$4" digest="$5"
  shift 5
  key "$name" "$kind"
  openssl req -new -key "$name.key" -subj "/CN=webpki $name" -out "$name.csr" 2>/dev/null
  printf "%b" "$ext" > "$name.ext"
  openssl x509 -req -in "$name.csr" -CA "$issuer.crt" -CAkey "$issuer.key" -set_serial "0x$(openssl rand -hex 8)" \
    -days 36500 ${digest:+-$digest} "$@" -extfile "$name.ext" -out "$name.crt" 2>/dev/null
}

root rsa-root rsa2048 sha256
root sha1-root rsa2048 sha1
root rsa1024-root rsa1024 sha256
root ec-root p256 sha256
root p384-root p384 sha384

issue rsa-inter rsa2048 rsa-root "$CA" sha256
issue sha1-inter rsa2048 rsa-root "$CA" sha1
issue rsa1024-inter rsa1024 rsa-root "$CA" sha256
issue ec-inter p256 ec-root "$CA" sha256
issue p384-inter p384 p384-root "$CA" sha384
issue ed25519-inter ed25519 ec-root "$CA" sha256
issue under-sha1-root-inter rsa2048 sha1-root "$CA" sha256
issue under-rsa1024-root-inter rsa2048 rsa1024-root "$CA" sha256

issue rsa rsa2048 rsa-inter "$SAN" sha256
issue rsa1024 rsa1024 rsa-inter "$SAN" sha256
issue sha1-inter-leaf rsa2048 sha1-inter "$SAN" sha256
issue rsa1024-inter-leaf p256 rsa1024-inter "$SAN" sha256
issue ec p256 ec-inter "$SAN" sha256
issue ecdsa-sha512 p256 ec-inter "$SAN" sha512
issue p521 p521 ec-inter "$SAN" sha256
issue p384 p384 p384-inter "$SAN" sha384
issue ed25519 ed25519 ed25519-inter "$SAN" ""
issue under-sha1-root p256 under-sha1-root-inter "$SAN" sha256
issue under-rsa1024-root p256 under-rsa1024-root-inter "$SAN" sha256
issue pss rsa2048 rsa-inter "$SAN" sha256 -sigopt rsa_padding_mode:pss -sigopt rsa_pss_saltlen:32
issue pss-salt20 rsa2048 rsa-inter "$SAN" sha256 -sigopt rsa_padding_mode:pss -sigopt rsa_pss_saltlen:20

# A self-signed server certificate, trusted as its own root: with SHA-256 and with SHA-1.
key self-ec p256
openssl req -x509 -new -key self-ec.key -subj "/CN=webpki self-ec" -days 36500 -sha256 -out self-ec.crt \
  -addext "basicConstraints=CA:FALSE" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" 2>/dev/null
key self-sha1 rsa2048
openssl req -x509 -new -key self-sha1.key -subj "/CN=webpki self-sha1" -days 36500 -sha1 -out self-sha1.crt \
  -addext "basicConstraints=CA:FALSE" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" 2>/dev/null

# An intermediate uses one of the eight public keys distrusted by rustls-webpki 0.103.17.
# Source: src/data/distrusted/EMDVTLSCAG3B.spki.der.
# The private key is unavailable, so the intermediate signs no certificates.
cat > distrusted.pub <<'PUB'
-----BEGIN PUBLIC KEY-----
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE557ZwEqXc8RzXlERHahawr1eZKs3S4Dh
LLwgOOweTw47gS/JhZ4eZ6+wTi+LyX90hbplqpEe6KTkW2LVzAPVa+Z4s8OMtNyT
fKJGDiOEU8iSk10p1E+R4VYGtjzO2rRo
-----END PUBLIC KEY-----
PUB
openssl req -new -key ec-inter.key -subj "/CN=webpki distrusted-inter" -out distrusted-inter.csr 2>/dev/null
printf "%b" "$CA" > distrusted-inter.ext
openssl x509 -req -in distrusted-inter.csr -CA ec-root.crt -CAkey ec-root.key -force_pubkey distrusted.pub \
  -set_serial "0x$(openssl rand -hex 8)" -days 36500 -sha256 -extfile distrusted-inter.ext -out distrusted-inter.crt 2>/dev/null

for r in rsa-root sha1-root rsa1024-root ec-root p384-root; do cp "$r.crt" "$out/$r.pem"; done
chain() { # file leaf intermediates... (the leaf's key follows when the leaf has one)
  local file="$1" leaf="$2"
  shift 2
  cat "$leaf.crt" > "$out/$file.pem"
  for c in "$@"; do cat "$c.crt" >> "$out/$file.pem"; done
  if [ -f "$leaf.key" ]; then cat "$leaf.key" >> "$out/$file.pem"; fi
}
chain rsa rsa rsa-inter
chain rsa1024 rsa1024 rsa-inter
chain sha1-inter sha1-inter-leaf sha1-inter
chain rsa1024-inter rsa1024-inter-leaf rsa1024-inter
chain ec ec ec-inter
chain ecdsa-sha512 ecdsa-sha512 ec-inter
chain p521 p521 ec-inter
chain p384 p384 p384-inter
chain ed25519 ed25519 ed25519-inter
chain under-sha1-root under-sha1-root under-sha1-root-inter
chain under-rsa1024-root under-rsa1024-root under-rsa1024-root-inter
chain pss pss rsa-inter
chain pss-salt20 pss-salt20 rsa-inter
chain self-ec self-ec
chain self-sha1 self-sha1
cat distrusted-inter.crt > "$out/distrusted-inter.pem"
