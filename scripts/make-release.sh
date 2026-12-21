#!/bin/bash
# 制作发给别人用的安装包（DMG）。里面是：说写.app、通往「应用程序」的快捷方式、安装说明。
# 用法：bash scripts/make-release.sh            用「应用程序」里现在装着的说写（Apple 芯片版）
#       bash scripts/make-release.sh <应用路径>   用指定的 .app
#
# Intel 芯片的版本：先 ARCH=x64 bash scripts/package.sh，再 bash scripts/make-release.sh dist/说写.app
set -euo pipefail
cd "$(dirname "$0")/.."

APP="${1:-/Applications/说写.app}"
GUIDE="release/安装说明.html"
[ -d "$APP" ] || { echo "找不到应用：$APP"; exit 1; }
[ -f "$GUIDE" ] || { echo "找不到安装说明：$GUIDE"; exit 1; }

VERSION=$(plutil -extract CFBundleShortVersionString raw "$APP/Contents/Info.plist")
case "$(lipo -archs "$APP/Contents/MacOS/ShuoXie")" in
  arm64) CHIP="Apple芯片" ;;
  x86_64) CHIP="Intel芯片" ;;
  *) CHIP="通用" ;;
esac
STAGE="release/.stage"
DMG="release/说写-$VERSION-$CHIP.dmg"

echo "① 检查应用签名（$CHIP）"
codesign --verify --deep --strict "$APP"

echo "② 准备安装包内容"
rm -rf "$STAGE"
mkdir -p "$STAGE"
ditto "$APP" "$STAGE/说写.app"
ln -s /Applications "$STAGE/应用程序"
cp "$GUIDE" "$STAGE/安装说明.html"

echo "③ 生成 DMG"
rm -f "$DMG"
hdiutil create -volname "说写 $VERSION" -srcfolder "$STAGE" -ov -format UDZO "$DMG" >/dev/null 2>&1
rm -rf "$STAGE"

echo "完成：$PWD/$DMG"
ls -lh "$DMG" | awk '{print "大小：" $5}'
