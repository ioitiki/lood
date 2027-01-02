#!/usr/bin/env bash
# Builds the three programs into out/: the window, the page and the network that all pages share. Run it inside
# `nix develop`.
#   tools/build.sh [window|page|net] [--dev]
set -euo pipefail
cd "$(dirname "$0")/.."
what=all; dev=
for a in "$@"; do case $a in window|page|net) what=$a;; --dev) dev=--dev;; *) echo "unknown: $a" >&2; exit 2;; esac; done
mkdir -p out

# Sources from before an update would only fail after minutes, with errors that don't tell why.
case $what in all|window) [ -d shell/vendor ] || tools/vendor.sh window; tools/vendor.sh check window;; esac
if [ $what != window ]; then [ -d engine/vendor ] || tools/vendor.sh engine; tools/vendor.sh check engine; fi

# The window is built in a copy as well, since only there it is told its number. That copy is small and stays, so that the
# next build takes only seconds.
window() {
  copy=.cache/build/window; mkdir -p $copy/app
  [ -f shell/package.lock ] || (cd shell && blood pkg lock) || return
  rsync -a --checksum --delete --exclude .blood --exclude /app/built.blood shell/ $copy/ || return
  tools/built.sh > $copy/built.new || return
  # Left alone when it says the same, and then nothing is compiled anew.
  if cmp -s $copy/built.new $copy/app/built.blood; then rm $copy/built.new; else mv $copy/built.new $copy/app/built.blood; fi
  (cd $copy && blood build lood.main $dev -o ../../../out/lood.new) && mv out/lood.new out/lood
}
# What belongs to the engine is built in a fresh copy: with the store of an earlier build and changed vendored files
# this compiler can run on for ever, at 10 GB, instead of finishing. The copy (some GB) goes away afterwards.
engine() ( # entry program
  root=$PWD; copy=$root/.cache/build/$2-$BASHPID
  trap 'rm -rf -- "$copy"' EXIT
  mkdir -p "$copy"
  cp -r engine/{package.lock,workspace.blood,page,link,keeper,vendor} "$copy/"
  cd "$copy"
  blood-engine build "$1" $dev -o "$root/out/$2.new"
  mv "$root/out/$2.new" "$root/out/$2"
)
page() { engine page.main lood-page; }
net() { engine keeper.main lood-net; }

case $what in
window) window;;
page) page;;
net) net;;
# All are waited for, so that one that failed leaves no other running. The small ones come one after the other.
all) page & p=$!; w=0; window || w=$?; net || w=$?; wait $p || w=$?; exit $w;;
esac
