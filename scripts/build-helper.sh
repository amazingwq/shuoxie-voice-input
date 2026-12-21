#!/bin/bash
# 编译原生小助手（监听快捷键 + 粘贴文字 + 录音时静音）。
# 同时编译 Apple 芯片和 Intel 芯片两个版本，合并成一个通用文件，两种电脑都能用。
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p native/bin
swiftc -O -target arm64-apple-macos13.0 -o native/bin/helper-arm64 native/helper.swift
swiftc -O -target x86_64-apple-macos13.0 -o native/bin/helper-x64 native/helper.swift
lipo -create -output native/bin/shuoxie-helper native/bin/helper-arm64 native/bin/helper-x64
rm -f native/bin/helper-arm64 native/bin/helper-x64
echo "小助手编译完成: native/bin/shuoxie-helper（$(lipo -archs native/bin/shuoxie-helper)）"
