# Test certificates used by http.test.ts, webpki.test.ts and db.test.ts.
# Run `bash mk.sh` in an empty directory to regenerate them.
# Copy root.pem, rsaroot.pem and the combined <name>.pem files into this directory.
set -e
ec() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1.key" 2>/dev/null; }
rsa() { openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:$2 -out "$1.key" 2>/dev/null; }
root() { # name cn keytype
  if [ "$3" = rsa ]; then rsa "$1" 2048; else ec "$1"; fi
  openssl req -x509 -new -key "$1.key" -subj "/CN=$2" -days 36500 -sha256 -out "$1.pem" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,digitalSignature,keyCertSign,cRLSign" 2>/dev/null
}
root root "test root" ec
root other "other root" ec
root rsaroot "test rsa root" rsa
mkdir -p db && : > db/index.txt && echo 1000 > db/serial
cat > ca.cnf <<CNF
[ca]
default_ca = d
[d]
database = db/index.txt
serial = db/serial
new_certs_dir = db
default_md = sha256
policy = p
copy_extensions = none
unique_subject = no
[p]
commonName = supplied
CNF
SAN='basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n'
leaf() { # name issuer start end ext [md] [keytype]
  if [ "${7:-ec}" = ec ]; then ec "$1"; else rsa "$1" "$7"; fi
  openssl req -new -key "$1.key" -subj "/CN=${8:-test}" -out "$1.csr" 2>/dev/null
  printf "%b" "$5" > "$1.ext"
  openssl ca -batch -config ca.cnf -md "${6:-sha256}" -cert "$2.pem" -keyfile "$2.key" -in "$1.csr" -out "$1.pem" -startdate "$3" -enddate "$4" -extfile "$1.ext" -notext 2>/dev/null
}
GOOD_FROM=250101000000Z; GOOD_TO=21250101000000Z
leaf good root $GOOD_FROM $GOOD_TO "$SAN"
leaf expired root 200101000000Z 210101000000Z "$SAN"
leaf notyet root 21000101000000Z 21010101000000Z "$SAN"
leaf wrongname root $GOOD_FROM $GOOD_TO 'basicConstraints=CA:FALSE\nsubjectAltName=DNS:other.test,IP:10.1.2.3\n'
leaf nosan root $GOOD_FROM $GOOD_TO 'basicConstraints=CA:FALSE\n' sha256 ec localhost
leaf unknown other $GOOD_FROM $GOOD_TO "$SAN"
leaf caleaf root $GOOD_FROM $GOOD_TO 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyCertSign\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n'
leaf clientauth root $GOOD_FROM $GOOD_TO "${SAN}extendedKeyUsage=clientAuth\n"
leaf serverauth root $GOOD_FROM $GOOD_TO "${SAN}extendedKeyUsage=serverAuth,clientAuth\n"
leaf sha1 rsaroot $GOOD_FROM $GOOD_TO "$SAN" sha1 2048
leaf rsa1024 rsaroot $GOOD_FROM $GOOD_TO "$SAN" sha256 1024
leaf rsagood rsaroot $GOOD_FROM $GOOD_TO "$SAN" sha256 2048
ec self; openssl req -x509 -new -key self.key -subj "/CN=test" -days 36500 -out self.pem -addext "basicConstraints=CA:FALSE" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" 2>/dev/null
for n in good expired notyet wrongname nosan unknown caleaf clientauth sha1 rsa1024 rsagood self; do cat "$n.pem" "$n.key" > "combined-$n.pem"; done
