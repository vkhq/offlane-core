#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds file_index.node (from src/native/file_index.mm), which only the file
# index's own process loads: reading folders in bulk, hearing of changes
# through FSEvents, and putting its disk use behind everything else. It is
# built on a Mac, for Apple silicon and Intel in one file, for macOS 12 and
# later, against Node-API alone, so the same file loads in plain Node and in
# the app's Electron. It is left unsigned: the app signs it with its own
# identity when it is packaged.
#
# Usage: scripts/build-file-index.sh [output folder]   (default: src/native,
# where src/native/fileIndex.ts loads it from while the core runs from source)

set -eu

if [ "$(uname -s)" != "Darwin" ]; then
  echo "The file index's native part is built on a Mac." >&2
  exit 1
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/src/native}"
# Node-API's headers come with Node itself, so no package is needed for them.
headers="$(node -p "require('path').join(require('path').dirname(process.execPath), '..', 'include', 'node')")"
if [ ! -f "$headers/node_api.h" ]; then
  echo "Node's headers aren't where Node is installed: $headers" >&2
  exit 1
fi

mkdir -p "$out"
xcrun clang++ \
  -std=c++17 -x objective-c++ -O2 -Wall -Wextra \
  -arch arm64 -arch x86_64 -mmacosx-version-min=12.0 \
  -DNAPI_VERSION=8 -I"$headers" \
  -bundle -undefined dynamic_lookup \
  -framework Foundation -framework CoreServices \
  -o "$out/file_index.node" \
  "$root/src/native/file_index.mm"

# Both architectures must be in the file, or one kind of Mac would look
# through every folder the slow way, at every start.
archs="$(lipo -archs "$out/file_index.node")"
for arch in arm64 x86_64; do
  case " $archs " in
    *" $arch "*) ;;
    *)
      echo "file_index.node has no $arch build (it has: $archs)." >&2
      exit 1
      ;;
  esac
done
echo "Built file_index.node for $archs."
