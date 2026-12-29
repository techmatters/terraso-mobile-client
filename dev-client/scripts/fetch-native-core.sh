#!/usr/bin/env bash
# Drop into terraso-mobile-client as dev-client/scripts/fetch-native-core.sh and
# run it from `postinstall` (and a CI step before prebuild). It downloads the
# pinned native-color-core artifacts into a gitignored vendor dir, so the native
# build links the prebuilt instead of compiling the core.
#
# "prebuilt-else-source": if vendor/ already holds a SOURCE checkout (submodule),
# or NATIVE_CORE_SRC=1 is set, it does nothing — the build falls back to compiling
# from that source. That one mechanism works both locally and in CI.
set -euo pipefail

REPO="${NATIVE_CORE_REPO:-techmatters/native-color-core}"   # set when hosted
HERE="$(cd "$(dirname "$0")/.." && pwd)"                    # dev-client/
VER="$(cat "$HERE/native-core.version")"                   # e.g. v0.1.0
VENDOR="$HERE/vendor/native-color-core"
STAMP="$VENDOR/.version"

# Source-checkout / forced-source → leave it to the build's source fallback.
if [ -n "${NATIVE_CORE_SRC:-}" ] || [ -d "$VENDOR/cpp" ] && [ ! -f "$STAMP" ]; then
  echo "[native-core] source mode — skipping artifact fetch"; exit 0
fi
# Already have the right version.
if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$VER" ]; then
  echo "[native-core] $VER already vendored"; exit 0
fi

echo "[native-core] fetching $REPO@$VER"
rm -rf "$VENDOR"; mkdir -p "$VENDOR"
base="https://github.com/$REPO/releases/download/$VER"
# gh respects auth for private repos; fall back to curl for public.
dl () { gh release download "$VER" -R "$REPO" -p "$1" -D "$VENDOR" 2>/dev/null \
        || curl -fsSL "$base/$1" -o "$VENDOR/$1"; }

dl "ColorCore-$VER.xcframework.zip" && (cd "$VENDOR" && unzip -q "ColorCore-$VER.xcframework.zip")
dl "colorcore-android-$VER.zip"     && (cd "$VENDOR" && unzip -q "colorcore-android-$VER.zip")
dl "dng-cli-cpp-macos-arm64" || true   # optional; soil-color-measurement is the main CLI user

# Platform-neutral header dir (the pure-C/C++ core headers are identical across
# platforms). The iOS podspec and Android CMake both point their include path
# here, so neither has to reach into the android/ transport dir or an xcframework
# slice.
if [ -d "$VENDOR/android/include" ]; then
  rm -rf "$VENDOR/include"; cp -R "$VENDOR/android/include" "$VENDOR/include"
fi

# CocoaPods only honours `vendored_frameworks` paths INSIDE the pod root, so drop
# the iOS xcframework into the dng-decoder module dir (gitignored). Android and
# the mac CLI keep using the vendor/ copy; this is purely where the podspec can
# see it.
POD_DIR="$HERE/modules/dng-decoder"
if [ -d "$VENDOR/ColorCore.xcframework" ] && [ -d "$POD_DIR" ]; then
  rm -rf "$POD_DIR/ColorCore.xcframework"
  cp -R "$VENDOR/ColorCore.xcframework" "$POD_DIR/ColorCore.xcframework"
fi

# Stage the C ABI header inside the pod too. CocoaPods only maps public headers
# that live within the pod root into the pod's Swift module, so the Swift shim
# can only see the extern "C" decls if the header is in-root (same rule as
# vendored_frameworks above). These are gitignored.
CORE_HEADERS="$POD_DIR/ios/core-headers"
if [ -d "$VENDOR/include" ] && [ -d "$POD_DIR" ]; then
  rm -rf "$CORE_HEADERS"; mkdir -p "$CORE_HEADERS"
  cp "$VENDOR/include/"*.h "$VENDOR/include/"*.hpp "$CORE_HEADERS/" 2>/dev/null || true
fi

printf '%s\n' "$VER" > "$STAMP"
echo "[native-core] vendored $VER → $VENDOR"
