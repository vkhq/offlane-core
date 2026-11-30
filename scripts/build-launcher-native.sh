#!/usr/bin/env bash
# Builds the launcher's launcher_native.node (see the .mm beside it), for
# Apple silicon and Intel. It uses only Node-API, whose binary interface is
# stable, so it needs no rebuild for a new Electron. Needs Xcode's command
# line tools, and Node installed with its headers (as nvm does).
set -euo pipefail
cd "$(dirname "$0")/../src/main/launcher/native_modules"
headers="$(node -p 'require("node:path").resolve(process.execPath, "../../include/node")')"
clang++ -std=c++17 -fobjc-arc -O2 -arch arm64 -arch x86_64 \
  -mmacosx-version-min=12.0 -bundle -undefined dynamic_lookup \
  -framework AppKit -framework ApplicationServices -framework Carbon -I "$headers" \
  launcher_native.mm -o launcher_native.node
