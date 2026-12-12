#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds offlane-raw (native/raw), the Media toolkit's camera RAW reader:
# LibRaw, taken under LGPL-2.1, and libjpeg-turbo for lossy DNGs, each from
# its pinned source release and linked in, so the program needs only what
# macOS has. No HEVC code: LibRaw has none, and the previews some cameras
# save in it are never taken out.
#
# Usage: scripts/build-raw-mac.sh [--fuzz]
#   OFFLANE_LIBRAW=<folder>  builds that LibRaw instead of the pinned one
# Output: vendor/.raw/{offlane-raw,licenses/}; with --fuzz, vendor/.raw-fuzz/
#         offlane-raw is the fuzzer, with Clang's sanitizers.
# Needs: CMake, Ninja, and Xcode's command line tools. It also builds on
# Linux, for tests and fuzzing (with Clang and zlib's headers).
set -euo pipefail

LIBRAW_VERSION=0.22.3
LIBRAW_URL=https://github.com/LibRaw/LibRaw/archive/cf02d66eb5c19d4e46df7aee0582e47a4918509a.tar.gz
LIBRAW_SHA256=f2d01366f36640e8a5079b2ea8e3ec64d4c4a844e005257fca2f65c95b87670d
JPEG_VERSION=3.2.1
JPEG_URL=https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.2.1/libjpeg-turbo-3.2.1.tar.gz
JPEG_SHA256=c27ad72a68da151177929aa969ae773a2da5ac2af9ce946079314fdac8cece7f
MACOS_MIN=12.0

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$ROOT/vendor/.cache/raw"
fuzz=0
case "${1:-}" in
  '') ;;
  --fuzz) fuzz=1 ;;
  *) echo "Usage: $0 [--fuzz]" >&2; exit 2 ;;
esac
OUT="$ROOT/vendor/.raw"
[[ $fuzz == 0 ]] || OUT="$ROOT/vendor/.raw-fuzz"
mkdir -p "$WORK"

sha256() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | cut -d' ' -f1; }

# Downloads $2 as $1 unless it is there, checks it against $3, and unpacks
# it into the folder $4.
source_of() {
  local file="$WORK/$1"
  [[ -f "$file" ]] || { curl -fL --retry 3 --connect-timeout 20 -o "$file.part" "$2" && mv "$file.part" "$file"; }
  if [[ "$(sha256 "$file")" != "$3" ]]; then
    rm -f "$file"
    echo "Checksum mismatch for $1" >&2
    exit 1
  fi
  rm -rf "$4"
  mkdir -p "$4"
  tar -xzf "$file" -C "$4" --strip-components 1
}

source_of "libjpeg-turbo-$JPEG_VERSION.tar.gz" "$JPEG_URL" "$JPEG_SHA256" "$WORK/libjpeg-turbo"
libraw="${OFFLANE_LIBRAW:-$WORK/LibRaw}"
[[ -n "${OFFLANE_LIBRAW:-}" ]] ||
  source_of "LibRaw-$LIBRAW_VERSION.tar.gz" "$LIBRAW_URL" "$LIBRAW_SHA256" "$libraw"

# No CMAKE_FIND_ROOT: only the one library built here is looked for by path.
settings=(-G Ninja -DCMAKE_BUILD_TYPE=Release)
if [[ "$(uname)" == Darwin ]]; then
  settings+=(-DCMAKE_OSX_ARCHITECTURES=arm64 "-DCMAKE_OSX_DEPLOYMENT_TARGET=$MACOS_MIN")
fi
prefix="$WORK/jpeg"
rm -rf "$prefix" "$WORK/build-jpeg" "$WORK/build$fuzz"
cmake -S "$WORK/libjpeg-turbo" -B "$WORK/build-jpeg" "${settings[@]}" \
  "-DCMAKE_INSTALL_PREFIX=$prefix" -DCMAKE_INSTALL_LIBDIR=lib -DENABLE_SHARED=OFF \
  -DWITH_TURBOJPEG=OFF -DWITH_TOOLS=OFF -DWITH_TESTS=OFF -DREQUIRE_SIMD=OFF >/dev/null
cmake --build "$WORK/build-jpeg" --target install >/dev/null

extra=()
if [[ $fuzz == 1 ]]; then
  # LibRaw's decoders let numbers shift and overflow, as dcraw's did, and
  # read them from odd addresses: no fault here. What reads or writes out
  # of bounds always is.
  extra=(-DFUZZ=ON "-DFUZZ_ALLOW=alignment,shift,signed-integer-overflow,float-cast-overflow,float-divide-by-zero,enum,bool")
fi
cmake -S "$ROOT/native/raw" -B "$WORK/build$fuzz" "${settings[@]}" ${extra[@]+"${extra[@]}"} \
  "-DLIBRAW=$libraw" "-DJPEG_INCLUDE_DIR=$prefix/include" "-DJPEG_LIBRARY=$prefix/lib/libjpeg.a" >/dev/null
cmake --build "$WORK/build$fuzz"

rm -rf "$OUT"
mkdir -p "$OUT/licenses"
cp "$WORK/build$fuzz/offlane-raw" "$OUT/offlane-raw"
cp "$ROOT/LICENSE" "$OUT/licenses/offlane-raw-LICENSE"
cp "$ROOT/native/raw/REBUILDING.txt" "$OUT/licenses/offlane-raw-REBUILDING.txt"
cp "$libraw/LICENSE.LGPL" "$OUT/licenses/LibRaw-LICENSE.LGPL"
cp "$libraw/COPYRIGHT" "$OUT/licenses/LibRaw-COPYRIGHT"
cp "$WORK/libjpeg-turbo/LICENSE.md" "$OUT/licenses/libjpeg-turbo-LICENSE.md"
cp "$WORK/libjpeg-turbo/README.ijg" "$OUT/licenses/libjpeg-turbo-README.ijg"
cat > "$OUT/licenses/offlane-raw-SOURCES.txt" <<EOF
offlane-raw was built from these sources, unchanged, by
scripts/build-raw-mac.sh in https://github.com/vkhq/offlane-core

LibRaw $LIBRAW_VERSION (LGPL-2.1)
  $LIBRAW_URL
  SHA-256 $LIBRAW_SHA256
libjpeg-turbo $JPEG_VERSION (IJG, BSD-3-Clause)
  $JPEG_URL
  SHA-256 $JPEG_SHA256
EOF

if [[ "$(uname)" == Darwin && $fuzz == 0 ]]; then
  strip -x "$OUT/offlane-raw"
  codesign --force --sign - --identifier app.offlane.raw "$OUT/offlane-raw"
  # Only macOS's own libraries may be linked, and only arm64, macOS 12 up.
  if otool -L "$OUT/offlane-raw" | tail -n +2 | grep -vE '^\s*/(usr/lib|System/Library)/'; then
    echo "offlane-raw links to more than macOS has." >&2
    exit 1
  fi
  [[ "$(lipo -archs "$OUT/offlane-raw")" == arm64 ]]
  [[ "$(otool -l "$OUT/offlane-raw" | awk '/minos/ {print $2; exit}')" == "$MACOS_MIN" ]]
fi
echo "→ ${OUT#"$ROOT"/}/offlane-raw"
