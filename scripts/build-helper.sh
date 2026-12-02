#!/usr/bin/env bash
# Builds offlane-helper (see native/helper), the program that gives the app
# macOS's own text recognition, subject lifting, speech, translation and
# on-device model, as one binary for Apple silicon and Intel that starts on
# macOS 12. Frameworks newer than that are linked weakly, and every use of
# them is behind an availability check. Needs Xcode (for the macOS 26 SDK
# and its Swift). The binary is committed, as the launcher's native parts
# are; the packaged app signs it with the rest.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
src="$root/native/helper/Sources"
out="$root/src/main/helper/bin"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"
for arch in arm64 x86_64; do
  xcrun swiftc -O -parse-as-library -target "$arch-apple-macos12.0" \
    -Xlinker -weak_framework -Xlinker FoundationModels \
    -Xlinker -weak_framework -Xlinker Translation \
    -Xlinker -weak_framework -Xlinker Speech \
    "$src"/*.swift -o "$work/offlane-helper-$arch"
done
lipo -create "$work/offlane-helper-arm64" "$work/offlane-helper-x86_64" \
  -output "$out/offlane-helper"
strip -x "$out/offlane-helper"
codesign --force --sign - "$out/offlane-helper"
echo "Built $out/offlane-helper"
