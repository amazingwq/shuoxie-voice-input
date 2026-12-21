#!/bin/bash
# 打包成 Mac 应用，并安装到「应用程序」文件夹。
# 用法：bash scripts/package.sh                       打包 + 安装 + 启动（本机用）
#       NO_INSTALL=1 bash scripts/package.sh          只打包，放在 dist/ 里
#       ARCH=x64 bash scripts/package.sh              打包 Intel 芯片的版本（只打包，不会装到本机）
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

APP_ID="local.shuoxie.app"
DISPLAY_NAME="说写"
VERSION=$(node -p "require('./package.json').version")

# arm64 = Apple 芯片（M1 及以后）；x64 = Intel 芯片
ARCH="${ARCH:-arm64}"
case "$(uname -m)" in
  arm64) HOST_ARCH="arm64" ;;
  *) HOST_ARCH="x64" ;;
esac

echo "① 编译小助手"
bash scripts/build-helper.sh >/dev/null
[ -f assets/icon.icns ] || bash scripts/build-icons.sh >/dev/null

echo "② 准备签名"
bash scripts/setup-signing.sh >/dev/null
KC="$ROOT/.signing/signing.keychain-db"
HASH=$(cat "$ROOT/.signing/identity-hash")
codesign --force --sign "$HASH" --keychain "$KC" --identifier "local.shuoxie.helper" native/bin/shuoxie-helper 2>/dev/null

echo "③ 打包（$ARCH）"
rm -rf dist
mkdir -p build
# 第一次打包某种芯片的版本时要下载对应的 Electron（约 100MB），走系统代理
export ELECTRON_GET_USE_PROXY=1
if ! ./node_modules/.bin/electron-packager . ShuoXie \
  --platform=darwin --arch="$ARCH" --out=dist --overwrite \
  --app-bundle-id="$APP_ID" --app-version="$VERSION" \
  --icon=assets/icon.icns \
  --extra-resource=native/bin/shuoxie-helper \
  --ignore='^/(native|scripts|dist|build|release|node_modules|\.signing|\.claude)($|/)' \
  --ignore='^/README\.md$' \
  --ignore='^/src/dev(shots|e2e)\.js$' \
  > build/packager.log 2>&1; then
  echo "打包失败，最后的输出："
  tail -20 build/packager.log
  exit 1
fi

APP="dist/ShuoXie-darwin-$ARCH/ShuoXie.app"
PLIST="$APP/Contents/Info.plist"
plutil -replace CFBundleDisplayName -string "$DISPLAY_NAME" "$PLIST"
# 注意：CFBundleName 不能改。Electron 靠它去找内部的「ShuoXie Helper」程序，改了应用会启动失败。
plutil -replace LSUIElement -bool true "$PLIST"
plutil -replace NSMicrophoneUsageDescription -string "说写需要使用麦克风来听你说话，并把语音转成文字。" "$PLIST"

echo "④ 签名"
codesign --force --deep --sign "$HASH" --keychain "$KC" "$APP" 2>/dev/null
codesign --verify --deep --strict "$APP"

FINAL="dist/$DISPLAY_NAME.app"
rm -rf "$FINAL"
mv "$APP" "$FINAL"
rm -rf "dist/ShuoXie-darwin-$ARCH"
echo "打包完成：$ROOT/$FINAL"

if [ "${NO_INSTALL:-}" = "1" ]; then
  exit 0
fi
if [ "$ARCH" != "$HOST_ARCH" ]; then
  echo "这是给另一种芯片用的版本，不安装到本机。用 scripts/make-release.sh dist/$DISPLAY_NAME.app 做成安装包。"
  exit 0
fi

echo "⑤ 安装到「应用程序」"
DEST="/Applications/$DISPLAY_NAME.app"
if pgrep -x ShuoXie >/dev/null 2>&1; then
  pkill -x ShuoXie || true
  sleep 1.5
fi
rm -rf "$DEST"
ditto "$FINAL" "$DEST"
# 只保留「应用程序」里的那一份，避免电脑上有两个说写
rm -rf dist
echo "已安装：$DEST"

if [ "${NO_OPEN:-}" != "1" ]; then
  open "$DEST"
  echo "已启动"
fi
