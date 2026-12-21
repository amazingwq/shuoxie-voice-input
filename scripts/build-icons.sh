#!/bin/bash
# 生成应用图标（assets/icon.icns）和菜单栏图标（assets/trayTemplate*.png）
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p assets build
swiftc -O -o build/make-icons scripts/make-icons.swift
./build/make-icons assets
iconutil -c icns assets/icon.iconset -o assets/icon.icns
rm -rf assets/icon.iconset
echo "图标生成完成"
