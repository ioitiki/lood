#!/usr/bin/env bash
# Builds both programs into out/: the window and the page. Run it inside `nix develop`.
#   tools/build.sh [window|page] [--dev]
set -euo pipefail
cd "$(dirname "$0")/.."
what=all; dev=
for a in "$@"; do case $a in window|page) what=$a;; --dev) dev=--dev;; *) echo "unknown: $a" >&2; exit 2;; esac; done
mkdir -p out

# Sources from before an update would only fail after minutes, with errors that don't tell why.
if [ $what != page ]; then [ -d shell/vendor ] || tools/vendor.sh window; tools/vendor.sh check window; fi
if [ $what != window ]; then [ -d engine/vendor ] || tools/vendor.sh engine; tools/vendor.sh check engine; fi

window() { (cd shell && { [ -f package.lock ] || blood pkg lock; } && blood build lood.main $dev -o ../out/lood.new) && mv out/lood.new out/lood; }
# The page is built in a fresh copy: with the store of an earlier build and changed vendored files this
# compiler can run on for ever, at 10 GB, instead of finishing. The copy (some GB) goes away afterwards.
page() (
  root=$PWD; copy=$root/.cache/build/page-$BASHPID
  trap 'rm -rf -- "$copy"' EXIT
  mkdir -p "$copy"
  cp -r engine/package.lock engine/workspace.blood engine/page engine/vendor "$copy/"
  cd "$copy"
  blood-engine build page.main $dev -o "$root/out/lood-page.new"
  mv "$root/out/lood-page.new" "$root/out/lood-page"
)

case $what in
window) window;;
page) page;;
# Both are waited for, so that a failed window build leaves no page build running.
all) page & p=$!; w=0; window || w=$?; wait $p; exit $w;;
esac
