#!/usr/bin/env bash
# Builds lood.app for Apple silicon and leaves it in ~/lood on a Mac. Run it on Linux, inside `nix develop`.
#   tools/mac/build.sh USER@MAC [window]
#
# The page takes some 16 GB to compile, so that happens here: Blood compiles for the Mac anywhere, only the link needs
# Apple's tools. capture-cc stands in for the C compiler and keeps what is to be linked. The window is small and has
# Objective-C in it, so the Mac builds it. The Mac needs Apple's command line tools and nothing else.
# `window` leaves the page program that is there. The app is signed for that Mac alone; ~/lood/sign.sh does it properly.
set -euo pipefail
cd "$(dirname "$0")/../.."; root=$PWD; mac=$1; what=${2:-all}
version=0.0.27 sum=cc95dee3f8a31e936fe7514a99278d6b0498cbb72079a117b37cb08515e1ce2a
on() { ssh -x -o BatchMode=yes "$mac" "$@"; }
put() { rsync -az --delete --exclude .blood "$1" "$mac:$2"; }

[ -d shell/vendor ] || tools/vendor.sh window
tools/vendor.sh check window
if [ "$what" = all ]; then [ -d engine/vendor ] || tools/vendor.sh engine; tools/vendor.sh check engine; fi
on 'mkdir -p ~/lood/build'
if [ "$what" = all ]; then
  copy=$root/.cache/build/mac-$$; trap 'rm -rf -- "$copy"' EXIT; mkdir -p "$copy/engine"
  cp -r engine/package.lock engine/workspace.blood engine/page engine/vendor "$copy/engine/"
  # It ends with an error, because there is no codesign here. What counts is whether the link was written down.
  (cd "$copy/engine" && REAL_CC=$BLOOD_CC BLOOD_CC=$root/tools/mac/capture-cc CAPTURE=$copy/link \
    blood-engine build page.main --target macos-arm64 -o lood-page) || true
  [ -s "$copy/link/args" ] || { echo "The page was not compiled." >&2; exit 1; }
  put "$copy/link/" lood/build/link/
fi
put shell/ lood/build/shell/; put tools/mac/ lood/build/mac/
on "VERSION=$version SUM=$sum WHAT=$what bash -s" <<'MAC'
set -euo pipefail
cd ~/lood/build
if [ ! -x blood27/blood ]; then
  f=blood-$VERSION-macos-arm64.tar.gz; mkdir -p dl blood27
  curl -fsSL -o dl/$f https://github.com/anomalyco/blood/releases/download/v$VERSION/$f
  echo "$SUM  dl/$f" | shasum -a 256 -c - && tar -xzf dl/$f -C blood27 && rm dl/$f
fi
if [ "$WHAT" = all ]; then (cd link; a=(); while IFS= read -r l; do [ "$l" = OUT ] && l=../lood-page; a+=("$l"); done < args; clang "${a[@]}"); fi
(cd shell && BLOOD_TOOLCHAIN_AUTO=0 nice ../blood27/blood build lood.main -o ../lood)
app=lood.app.new; rm -rf $app; mkdir -p $app/Contents/MacOS $app/Contents/Resources/fonts
cp lood lood-page $app/Contents/MacOS/; cp shell/assets/fonts/* $app/Contents/Resources/fonts/
cp mac/Info.plist $app/Contents/; cp mac/lood.icns $app/Contents/Resources/; cp mac/sign.sh ../sign.sh
codesign --force --sign - $app/Contents/MacOS/lood-page; codesign --force --sign - $app; codesign --verify --strict $app
rm -rf ../lood.app; mv $app ../lood.app; echo "~/lood/lood.app is ready"
MAC
