#!/usr/bin/env bash
# A client certificate and key for db-tls.test.ts (test use only): a self-signed P-256 certificate, CN client.
set -euo pipefail
cd "$(dirname "$0")"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout client.key -out client.pem \
  -days 36500 -subj "/CN=client" 2>/dev/null
