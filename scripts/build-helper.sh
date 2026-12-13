#!/usr/bin/env bash
# Builds offlane-helper (see native/helper), the program that gives the app
# macOS's own text recognition, subject lifting, speech, translation and
# on-device model, as one binary for Apple silicon and Intel that starts on
# macOS 12. Frameworks newer than that are linked weakly, and every use of
# them is behind an availability check. Needs Xcode (for the macOS 26 SDK
# and its Swift). The release builds it on a Mac and ships it in dist/native;
# the packaged app signs it with the rest.
#
# Usage: scripts/build-helper.sh [output folder]   (default: src/native, where
# the core looks for it while it runs from source)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
src="$root/native/helper/Sources"
out="${1:-$root/src/native}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
for arch in arm64 x86_64; do
  xcrun swiftc -O -parse-as-library -target "$arch-apple-macos12.0" \
    -Xlinker -weak_framework -Xlinker FoundationModels \
    -Xlinker -weak_framework -Xlinker Translation \
    -Xlinker -weak_framework -Xlinker Speech \
    -Xlinker -weak_framework -Xlinker ScreenCaptureKit \
    "$src"/*.swift -o "$work/offlane-helper-$arch"
done
lipo -create "$work/offlane-helper-arm64" "$work/offlane-helper-x86_64" \
  -output "$out/offlane-helper"
strip -x "$out/offlane-helper"
codesign --force --sign - "$out/offlane-helper"
echo "Built $out/offlane-helper"
