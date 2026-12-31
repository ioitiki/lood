#!/usr/bin/env bash
# Puts lood in the launcher, for this user only: links in ~/.local to what is in out/ and shell/assets/.
#   tools/install.sh [--remove]
set -euo pipefail
cd "$(dirname "$0")/.."
here=$PWD; data=${XDG_DATA_HOME:-$HOME/.local/share}; bin=$HOME/.local/bin
links=("$here/out/lood:$bin/lood"
  "$here/shell/assets/lood.desktop:$data/applications/lood.desktop"
  "$here/shell/assets/lood.svg:$data/icons/hicolor/scalable/apps/lood.svg")
for l in "${links[@]}"; do
  to=${l%%:*}; at=${l#*:}
  if [ -e "$at" ] && [ ! -L "$at" ]; then echo "left alone, not a link of ours: $at" >&2; continue; fi
  if [ "${1:-}" = --remove ]; then rm -f "$at"; else mkdir -p "$(dirname "$at")"; ln -sfn "$to" "$at"; fi
done
case ":$PATH:" in *":$bin:"*) ;; *) [ "${1:-}" = --remove ] || echo "$bin is not in your PATH: add it and log in again, or the launcher won't show lood." >&2;; esac
