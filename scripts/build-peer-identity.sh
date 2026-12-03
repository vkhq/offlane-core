#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds the peer identity addon, which tells the core whose code is on the
# other end of its socket. It is built on a Mac, for Apple silicon and Intel
# in one file, for macOS 13 and later, against Node-API alone, so the same
# file loads in plain Node and in the app's Electron. It is left unsigned: the
# app signs it with its own identity when it is packaged.
#
# Usage: scripts/build-peer-identity.sh [output folder]   (default: native-out)

set -eu

if [ "$(uname -s)" != "Darwin" ]; then
  echo "The peer identity addon is built on a Mac." >&2
  exit 1
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/native-out}"
# Node-API's headers come with Node itself, so no package is needed for them.
headers="$(node -p "require('path').join(require('path').dirname(process.execPath), '..', 'include', 'node')")"
if [ ! -f "$headers/node_api.h" ]; then
  echo "Node's headers aren't where Node is installed: $headers" >&2
  exit 1
fi

mkdir -p "$out"
xcrun clang++ \
  -std=c++17 -x objective-c++ -O2 -Wall -Wextra -Werror \
  -arch arm64 -arch x86_64 -mmacosx-version-min=13.0 \
  -DNAPI_VERSION=8 -I"$headers" \
  -bundle -undefined dynamic_lookup \
  -framework Security -framework CoreFoundation -lbsm \
  -o "$out/peer_identity.node" \
  "$root/src/native/peer_identity.mm"

# Both architectures must be in the file, or one kind of Mac would run a core
# that can't tell who connects and so lets no one in.
archs="$(lipo -archs "$out/peer_identity.node")"
for arch in arm64 x86_64; do
  case " $archs " in
    *" $arch "*) ;;
    *)
      echo "peer_identity.node has no $arch build (it has: $archs)." >&2
      exit 1
      ;;
  esac
done
echo "Built peer_identity.node for $archs."
