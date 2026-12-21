#!/bin/bash
# 准备一个只在这台电脑上使用的签名证书。
# 作用：让每次重新打包出来的「说写」在系统眼里都是同一个应用，
# 这样麦克风、辅助功能等权限只需要授权一次，更新后不用重新授权。
# 证书和钥匙串都放在项目的 .signing 文件夹里，不会改动系统钥匙串。
set -euo pipefail
cd "$(dirname "$0")/.."

S="$PWD/.signing"
KC="$S/signing.keychain-db"
PASS="shuoxie-local"
NAME="ShuoXie Local Signing"

mkdir -p "$S"
chmod 700 "$S"

if [ ! -f "$KC" ]; then
  cat > "$S/cert.conf" <<'EOF'
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = ShuoXie Local Signing
[v3]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -keyout "$S/key.pem" -out "$S/cert.pem" -days 3650 -config "$S/cert.conf" >/dev/null 2>&1
  /usr/bin/openssl pkcs12 -export -inkey "$S/key.pem" -in "$S/cert.pem" -out "$S/id.p12" -passout "pass:$PASS" -name "$NAME"
  security create-keychain -p "$PASS" "$KC"
  security set-keychain-settings "$KC"
  security unlock-keychain -p "$PASS" "$KC"
  security import "$S/id.p12" -k "$KC" -P "$PASS" -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$PASS" "$KC" >/dev/null 2>&1
fi

# 私钥已经在钥匙串文件里了，散落的副本不需要保留
rm -f "$S/key.pem" "$S/id.p12" "$S/cert.conf"

security unlock-keychain -p "$PASS" "$KC"
security find-certificate -c "$NAME" -Z "$KC" | awk '/SHA-1/{print $NF}' > "$S/identity-hash"
echo "签名证书就绪"
