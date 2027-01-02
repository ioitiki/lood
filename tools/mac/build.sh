#!/usr/bin/env bash
# Builds lood.app for Apple silicon and leaves it in ~/lood on a Mac. Run it on Linux, inside `nix develop`.
#   [LOOD_AT=FOLDER] tools/mac/build.sh USER@MAC [window]
#
# The page takes some 16 GB to compile, so that happens here: Blood compiles for the Mac anywhere, only the link needs
# Apple's tools. capture-cc stands in for the C compiler and keeps what is to be linked. lood-net is made the same way,
# since it is built from the engine too. The window is small and has Objective-C in it, so the Mac builds it. The Mac
# needs Apple's command line tools and nothing else.
# `window` leaves the page program and lood-net that are there. LOOD_AT is another folder in the home directory of the
# Mac than `lood`, to try something without touching the app that is in use. Both have the same tabs and sign-ins, and
# both use the lood-net of the one that was opened first: close that one and wait ten seconds before you open the other.
# To keep them apart, start the one on trial with LOOD_SESSION naming a file in another folder. Another file in the same
# folder isn't enough: sign-ins are in profiles/ beside the file, and go with the folder.
# The app is signed for that Mac alone; sign.sh, which comes to lie beside it, does it properly.
set -euo pipefail
cd "$(dirname "$0")/../.."; root=$PWD; mac=$1; what=${2:-all}; at=${LOOD_AT:-lood}
case $what in all|window) ;; *) echo "unknown: $what" >&2; exit 2;; esac
# It becomes part of commands on the Mac, some of which delete.
[[ $at =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { echo "LOOD_AT is the name of a folder, not: $at" >&2; exit 2; }
version=0.0.27 sum=cc95dee3f8a31e936fe7514a99278d6b0498cbb72079a117b37cb08515e1ce2a
on() { ssh -x -o BatchMode=yes "$mac" "$@"; }
put() { rsync -az --delete --exclude .blood "$1" "$mac:$2"; }

[ -d shell/vendor ] || tools/vendor.sh window
tools/vendor.sh check window
if [ "$what" = all ]; then [ -d engine/vendor ] || tools/vendor.sh engine; tools/vendor.sh check engine; fi
# Asked before the engine compiles, which takes minutes: what is committed meanwhile is not in it.
built=$(tools/built.sh) number=$(tools/built.sh number)
on "mkdir -p ~/$at/build"
if [ "$what" = window ]; then
  on "cd ~/$at/build && [ -x lood-page ] && [ -x lood-net ]" ||
    { echo "~/$at has no page program or no lood-net yet. Run this without \`window\` once." >&2; exit 1; }
else
  copy=$root/.cache/build/mac-$$; trap 'rm -rf -- "$copy"' EXIT; mkdir -p "$copy/engine"
  cp -r engine/{package.lock,workspace.blood,page,link,keeper,vendor} "$copy/engine/"
  # It ends with an error, because there is no codesign here. What counts is whether the link was written down.
  compile() { # entry program
    (cd "$copy/engine" && REAL_CC=$BLOOD_CC BLOOD_CC=$root/tools/mac/capture-cc CAPTURE=$copy/link/$2 \
      blood-engine build "$1" --target macos-arm64 -o "$2") || true
    [ -s "$copy/link/$2/args" ] || { echo "$2 was not compiled." >&2; exit 1; }
  }
  compile keeper.main lood-net; compile page.main lood-page # The quick one first: what fails there fails soon.
  put "$copy/link/" "$at/build/link/"
fi
put shell/ "$at/build/shell/"; put tools/mac/ "$at/build/mac/"
on "cat > ~/$at/build/shell/app/built.blood" <<< "$built"
on "AT=$at VERSION=$version SUM=$sum WHAT=$what BUILT=$number bash -s" <<'MAC'
set -euo pipefail
cd ~/"$AT"/build
if [ ! -x blood27/blood ]; then
  f=blood-$VERSION-macos-arm64.tar.gz; mkdir -p dl blood27
  curl -fsSL -o dl/$f https://github.com/anomalyco/blood/releases/download/v$VERSION/$f
  echo "$SUM  dl/$f" | shasum -a 256 -c - && tar -xzf dl/$f -C blood27 && rm dl/$f
fi
if [ "$WHAT" = all ]; then
  mkdir -p linked
  for p in lood-page lood-net; do
    (cd link/$p; a=(); while IFS= read -r l; do [ "$l" = OUT ] && l=../../linked/$p; a+=("$l"); done < args
      clang "${a[@]}")
  done
  # Only two of one build are sure to understand each other. Wherever this stops, `window` finds such a pair or none.
  rm -f lood-net; mv linked/lood-page lood-page; mv linked/lood-net lood-net
fi
(cd shell && BLOOD_TOOLCHAIN_AUTO=0 nice ../blood27/blood build lood.main -o ../lood)
app=lood.app.new; rm -rf $app; mkdir -p $app/Contents/MacOS $app/Contents/Resources/fonts
cp lood lood-page lood-net $app/Contents/MacOS/; cp shell/assets/fonts/* $app/Contents/Resources/fonts/
cp mac/Info.plist $app/Contents/
[ -z "$BUILT" ] || plutil -replace CFBundleVersion -string "$BUILT" $app/Contents/Info.plist
cp mac/lood.icns $app/Contents/Resources/; cp mac/sign.sh ../sign.sh
for p in lood-page lood-net; do codesign --force --sign - $app/Contents/MacOS/$p; done
codesign --force --sign - $app; codesign --verify --strict $app
# The one in use is deleted only when the new one is in its place.
old=lood.app.old; if [ -e ../lood.app ]; then rm -rf $old; mv ../lood.app $old; fi
mv $app ../lood.app || { mv $old ../lood.app; exit 1; }
rm -rf $old; echo "~/$AT/lood.app is ready"
MAC
