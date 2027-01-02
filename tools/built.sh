#!/usr/bin/env bash
# Says which build of lood the one is that is made from this folder now: writes what shell/app/built.blood is to be in the
# copy that is built. The number is that of the commits. A "+" after it: something wasn't committed.
#   tools/built.sh [number]
# number: only the number, without the "+"; nothing where git can't tell.
set -euo pipefail
cd "$(dirname "$0")/.."
no= from= on=
# A clone that has only the last commits would count those.
if [ -e .git ] && [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = false ] && git rev-parse -q --verify HEAD > /dev/null; then
  no=$(git rev-list --count HEAD); from=$(git rev-parse --short=7 HEAD)
  on=$(LC_ALL=C git show -s --format=%cd --date=format:'%-d %b %Y' HEAD)
fi
if [ "${1-}" = number ]; then echo "$no"; exit; fi
if [ -n "$no" ] && [ -n "$(git status --porcelain)" ]; then no=$no+; fi
cat <<END
namespace lood
const BUILT_NO: str = "$no"
const BUILT_FROM: str = "$from"
const BUILT_ON: str = "$on"
END
