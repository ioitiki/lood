#!/usr/bin/env bash
# Fetches other people's sources at pinned commits and patches them. Run it again any time: vendor/ is rebuilt.
#   tools/vendor.sh [engine|window]
#   tools/vendor.sh check engine|window
# engine: the browser engine and the Blood packages it needs, into engine/vendor/, with engine/patches/.
# window: Blood's ui package, into shell/vendor/, with shell/patches/.
# check: whether the folder that is there was made from the commits named below; the other tools ask that before they
# use it. Exit 1 when it wasn't. When only the patches are others by now, it says so and that is all.
#
# The engine is a workspace of its own and not a library, so its packages become members of ours.
set -euo pipefail
cd "$(dirname "$0")/.."
only_check=; if [ "${1-}" = check ]; then only_check=1; shift; fi
what=${1:-all}; case $what in all|engine|window) ;; *) echo "unknown: $what" >&2; exit 2;; esac
shopt -s nullglob

engine_url=https://github.com/context-dot-dev/blood-browser
engine_rev=f0302b6f00984a7d9acc06bffe0abf56ca9d5ffa
blood_url=https://github.com/anomalyco/blood
blood_rev=37743b769c9addf5c6ed0357caede6d6e8979992 # v0.0.21
ui_rev=635fdfc3b31d20361847ba01d5da6d3fd8193937 # v0.0.27, as in shell/package.lock

engine_pkgs=(avif base css dom engine extract fonts html jsjit layout net netio paint print raster tls12 unorm vp8 webcrypto webgl)
blood_pkgs=(brotli color http image md ansi regex schedule tls verify xml)

# What a folder was made from stands in a file in it: the commits, and a checksum of the patches.
note=.made-from
pins() { if [ "$1" = engine ]; then echo "$engine_rev $blood_rev"; else echo "$ui_rev"; fi; }
patches() { cat "$1"/patches/*.patch < /dev/null | git hash-object --stdin; }
write_note() { printf 'commits %s\npatches %s\n' "$(pins "$1")" "$(patches "$2")" > "$2/vendor.new/$note"; }

check() { # engine|window folder
    local at=$2/vendor is=""
    if [ -f "$at/$note" ]; then is=$(< "$at/$note"); fi
    if [ "${is%%$'\n'*}" != "commits $(pins "$1")" ]; then
        echo "$at/ is from before the last update: it wasn't made from the sources that are named in tools/vendor.sh." >&2
        echo "Run tools/vendor.sh $1, which makes it anew. If you changed something in there, move it aside first." >&2
        return 1
    fi
    if [ "${is#*$'\n'}" != "patches $(patches "$2")" ]; then
        echo "Note: $2/patches/ has changed since $at/ was made, and what is new there isn't in the folder." >&2
        echo "tools/vendor.sh $1 brings it in, but drops what you changed in there and haven't saved as patches." >&2
    fi
}
if [ -n "$only_check" ]; then
    case $what in engine) check engine engine;; window) check window shell;; *) echo "check what?" >&2; exit 2;; esac
    exit
fi

fetch() { # name url rev
    local dir=.cache/upstream/$1
    if test "$(git -C "$dir" rev-parse HEAD 2>/dev/null)" != "$3"; then
        rm -rf "$dir"; mkdir -p "$dir"
        git -C "$dir" init -q
        git -C "$dir" fetch -q --depth 1 "$2" "$3"
        git -C "$dir" checkout -q FETCH_HEAD
    fi
}

window() (
    fetch blood-ui "$blood_url" "$ui_rev"
    rm -rf shell/vendor.new; mkdir -p shell/vendor.new
    cp -r .cache/upstream/blood-ui/pkg/ui shell/vendor.new/
    cp .cache/upstream/blood-ui/LICENSE shell/vendor.new/LICENSE.blood
    cd shell/vendor.new
    # Other systems, examples and tests.
    rm -rf ui/{android,desktop,examples,ios,terminal,web,win}
    find . -name '*_tests.blood' -delete
    find . -name package.blood -exec sed -i -E '/^    test_(caps|deps): \[.*\]$/d; s#\{ name: "(abi|color|gpu|motion)" \}#{ name: "\1", source: .Blood }#' {} +
    cd ../..
    for p in shell/patches/*.patch; do patch -s -E -p1 -d shell/vendor.new < "$p"; done
    write_note window shell
    rm -rf shell/vendor; mv shell/vendor.new shell/vendor
    echo "shell/vendor/: $(find shell/vendor -name '*.blood' | wc -l) Blood files, $(du -sh shell/vendor | cut -f1)"
)
if [ "$what" != engine ]; then window; fi
if [ "$what" = window ]; then exit; fi

fetch engine "$engine_url" "$engine_rev" &
fetch blood "$blood_url" "$blood_rev" &
wait

rm -rf engine/vendor.new; mkdir -p engine/vendor.new
for p in "${engine_pkgs[@]}"; do cp -r ".cache/upstream/engine/pkg/$p" engine/vendor.new/; done
for p in "${blood_pkgs[@]}"; do cp -r ".cache/upstream/blood/pkg/$p" engine/vendor.new/; done
cp .cache/upstream/engine/LICENSE engine/vendor.new/LICENSE.blood-browser
cp .cache/upstream/engine/THIRD-PARTY.md engine/vendor.new/THIRD-PARTY.blood-browser.md
cp .cache/upstream/blood/LICENSE engine/vendor.new/LICENSE.blood

cd engine/vendor.new
# Not ours to test, and not needed to build.
rm -rf image/cabi http/h3 http/tls avif/probe raster/probe tls12/probe
find . -name '*_tests.blood' -delete
# Manifests name files from the root of the workspace, and siblings instead of downloads.
find . -name package.blood -exec sed -i 's#"pkg/#"vendor/#g; s#, source: \.Blood##g' {} +
# Batches and test dependencies name the tests that are gone; both are optional.
find . -name package.blood -exec perl -0pi -e 's/^    (batches|test_deps): \[.*?\](?=\n(    \w|\}))\n//msg' {} +
cd ../..

for p in engine/patches/*.patch; do patch -s -E -p1 -d engine/vendor.new < "$p"; done
write_note engine engine
rm -rf engine/vendor; mv engine/vendor.new engine/vendor
echo "engine/vendor/: $(find engine/vendor -name '*.blood' | wc -l) Blood files, $(du -sh engine/vendor | cut -f1)"
