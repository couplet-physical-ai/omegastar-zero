# The extra test certificates of http.test.ts (test use only): a root of their own and two leaves it signed
# for localhost and 127.0.0.1. One leaf is long expired, and one is for another name. Regenerate with `bash mk.sh`
# in an empty directory and copy root.pem, expired.pem and wronghost.pem (certificate, then key) here.
set -e
key() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1.key" 2>/dev/null; }
key root
openssl req -x509 -new -key root.key -subj "/CN=test root" -days 36500 -sha256 -out root.pem \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
mkdir -p db && : > db/index.txt && echo 1000 > db/serial
printf '[ca]\ndefault_ca=d\n[d]\ndatabase=db/index.txt\nserial=db/serial\nnew_certs_dir=db\ndefault_md=sha256\npolicy=p\ncopy_extensions=none\nunique_subject=no\n[p]\ncommonName=supplied\n' > ca.cnf
leaf() { # name start end extensions
  key "$1"
  printf "%b" "$4" > "$1.ext"
  openssl req -new -key "$1.key" -subj "/CN=test" -out "$1.csr" 2>/dev/null
  openssl ca -batch -config ca.cnf -cert root.pem -keyfile root.key -in "$1.csr" -out "$1.crt" -notext \
    -startdate "$2" -enddate "$3" -extfile "$1.ext" 2>/dev/null
  cat "$1.crt" "$1.key" > "$1.pem"
}
leaf expired 20200101000000Z 20210101000000Z 'basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n'
leaf wronghost 20250101000000Z 21250101000000Z 'basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:other.test\n'
