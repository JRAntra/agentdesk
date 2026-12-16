#!/bin/bash
# Creates a local, self-signed code-signing identity named "AgentDesk Local" in the login keychain.
# mac/build.sh signs with it, so macOS keeps folder permissions across rebuilds instead of asking again.
set -euo pipefail

name="AgentDesk Local"
if security find-identity -p codesigning | grep -qF "\"$name\""; then
    printf '"%s" already exists.\n' "$name"
    exit 0
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/cert.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
CNF
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$work/cert.cnf" \
    -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
pass="agentdesk-$RANDOM$RANDOM"
/usr/bin/openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" -name "$name" \
    -out "$work/identity.p12" -passout "pass:$pass"
security import "$work/identity.p12" -k "$HOME/Library/Keychains/login.keychain-db" -P "$pass" -T /usr/bin/codesign
printf 'Created "%s". Now run: npm run mac\n' "$name"
