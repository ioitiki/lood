#!/usr/bin/env bash
# Opens lood with its real page program and its real lood-net on a display nobody sees, and uses it with the keyboard as
# someone would: signs in, opens a second tab, closes it all and comes back, loses lood-net, signs out. Takes about 50
# seconds.
#   tools/window-checks.sh [--lood PATH] [--page PATH] [--net PATH] [--keep]
#
# --lood --page --net   the programs, those in out/ if they aren't given
# --keep                leaves the pictures also when all is well
#
# It needs sway, wtype and grim, and node, which `nix develop` has:
#   nix shell nixpkgs#sway nixpkgs#wtype nixpkgs#grim --command tools/window-checks.sh
# and Vulkan, which outside of NixOS lood finds only through a wrapper, as the README tells. Put that in front of all.
# WLR_RENDERER=pixman is for a machine where sway finds no graphics card.
#
# Everything is in a folder of its own, which goes away at the end. Nothing is opened on your screen, your own lood is
# left alone, and only what was started here is ended. Each step builds on the one before, so it stops at the first that
# fails, exits with 1, and leaves the folder with the pictures and with what the programs said.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); out=$here/../out; keep=
lood=$out/lood page=$out/lood-page net=$out/lood-net
while [ $# -gt 0 ]; do
  case $1 in
    --lood|--page|--net) [ -n "${2:-}" ] || { echo "$1 what?" >&2; exit 2; }; printf -v "${1#--}" %s "$2"; shift;;
    --keep) keep=yes;;
    *) echo "unknown: $1" >&2; exit 2;;
  esac; shift
done
missing=
for p in sway wtype grim; do command -v $p > /dev/null || missing="$missing $p"; done
if [ -n "$missing" ]; then
  echo "Not in PATH:$missing. To have all three: nix shell nixpkgs#sway nixpkgs#wtype nixpkgs#grim" >&2; exit 2
fi
command -v node > /dev/null || { echo "Not in PATH: node. \`nix develop\` has it." >&2; exit 2; }
for p in lood page net; do
  [ -x "${!p}" ] || { echo "There is no ${!p}. \`tools/build.sh\` makes it." >&2; exit 2; }
  printf -v $p %s "$(readlink -f "${!p}")"
done

# A short path: that of a socket may have some 100 letters at most.
dir=$(mktemp -d /tmp/lood-window.XXXXXX); mkdir -m 700 "$dir/run"; mkdir "$dir/home"
export HOME=$dir/home XDG_RUNTIME_DIR=$dir/run XDG_STATE_HOME=$dir/state XDG_CACHE_HOME=$dir/cache
export XDG_CONFIG_HOME=$dir/config XDG_DATA_HOME=$dir/data LOOD_SESSION=$dir/state/lood/session.json
# No bus either: whoever asks there reaches the desktop.
export DBUS_SESSION_BUS_ADDRESS=unix:path=$dir/run/no-bus
unset DISPLAY WAYLAND_DISPLAY WAYLAND_SOCKET SWAYSOCK I3SOCK LOOD_ASSETS LOOD_FONTS
profile=$dir/state/lood/profiles/main started=$dir/started requests=$dir/requests; touch "$started" "$requests"

# They leave their number and become the program. lood-net stays for 10 s when nobody is there, which is long to wait.
printf '#!/bin/sh\necho "page $$ $*" >> "%s"\nexec "%s" "$@"\n' "$started" "$page" > "$dir/page"
printf '#!/bin/sh\necho "net $$ $*" >> "%s"\nexec "%s" "$@" --linger 1500\n' "$started" "$net" > "$dir/net"
chmod +x "$dir/page" "$dir/net"; export LOOD_PAGE=$dir/page LOOD_NET=$dir/net

window= second= sway= keyboard= site= done=
# The numbers of all `page` or `net` that are still there. A number that someone else has by now isn't ours.
there() {
  local p
  for p in $(grep "^$1 " "$started" | cut -d' ' -f2); do
    [ "$(readlink "/proc/$p/exe")" != "${!1}" ] || echo "$p"
  done
}
alive() { [ -n "$1" ] && kill -0 "$1" 2> /dev/null; }
# Waits until the rest is true, for so many seconds at most.
till() { local end=$((SECONDS + $1)); shift; until "$@"; do [ $SECONDS -lt $end ] || return 1; sleep .05; done; }
none() { [ -z "$(there page)$(there net)" ]; }
leave() {
  local code=$? p; trap - EXIT; trap '' INT TERM
  [ -n "$done" ] || code=$((code ? code : 1))
  for p in $window $second $(there page) $(there net); do kill "$p" 2> /dev/null; done
  till 3 none || for p in $(there page) $(there net); do kill -9 "$p" 2> /dev/null; done
  for p in $window $second; do alive "$p" && { sleep .3; kill -9 "$p" 2> /dev/null; }; done
  for p in $keyboard $site $sway; do kill "$p" 2> /dev/null; done
  wait 2> /dev/null
  if [ $code = 0 ] && [ -z "$keep" ]; then rm -rf -- "$dir"; else echo "Pictures and what was said: $dir"; fi
  exit $code
}
trap leave EXIT; trap 'exit 130' INT; trap 'exit 143' TERM

shots=0
# Without a window there is nothing to see.
shot() {
  shots=$((shots + 1))
  ! alive "$window" || grim "$dir/$(printf %02d $shots)-${1// /-}.png" 2>> "$dir/grim.log"
}
# One step: what it is, and what has to be true, within 15 s.
step() {
  local what=$1; shift
  if till 15 "$@"; then sleep .4; shot "$what"; echo "ok     $what"; return; fi
  shot "$what"; echo "WRONG  $what: waited for \`$*\`"
  echo "The sites were asked:"; tail -n +$((mark + 1)) "$requests" | sed 's/^/       /'
  exit 1
}
mark=0
# From here on, for `asked` and `as_nobody`.
now() { mark=$(wc -l < "$requests"); }
asked() { tail -n +$((mark + 1)) "$requests" | grep -Fxq "$1"; }
# Asked as nobody, and never as someone.
as_nobody() { asked "$1 as nobody" && ! tail -n +$((mark + 1)) "$requests" | grep -F "${1%% *} " | grep -q ' as Ada$'; }
in_storage() { grep -rqF "$1" "$profile/storage" 2> /dev/null; }
gone() { ! alive "$1"; }
sign_ins() { [ "$(grep -c '"session"' "$profile/cookies")" = "$1" ]; }

open_window() { "$lood" "$@" > "$dir/window-$shots.log" 2>&1 & window=$!; }
# As its button does.
close_window() { swaymsg -q kill; step "$1" closed; window=; }
closed() { gone "$window" && none; }
# What is typed there, how often down, and Enter.
bar() {
  local i
  wtype -M ctrl t -m ctrl; sleep .8; wtype "$1"; sleep .8
  for ((i = 0; i < $2; i++)); do wtype -k Down; sleep .1; done; sleep .2; wtype -k Return
}
sign_in() { step "$1 shows its form" asked "$1 says ready"; wtype Ada -k Tab 'open sesame' -k Return; }

printf 'xwayland disable\noutput * mode 1440x900\ndefault_border none\nfocus_follows_mouse no\n' > "$dir/sway.conf"
export WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1
sway --unsupported-gpu -c "$dir/sway.conf" > "$dir/sway.log" 2>&1 & sway=$!
display() { WAYLAND_DISPLAY=$(cd "$dir/run" && ls | grep -m1 '^wayland-[0-9]*$'); }
till 20 display || { echo 'sway has opened no display:' >&2; tail -5 "$dir/sway.log" >&2; exit 1; }
export WAYLAND_DISPLAY; SWAYSOCK=$(ls "$dir"/run/sway-ipc.*.sock); export SWAYSOCK
# There is a keyboard only while someone types, and a window that has lost it forgets who had it.
wtype -s 3000000 -k Shift_L & keyboard=$!
node "$here/window-site.mjs" "$dir/port" "$requests" & site=$!
till 20 [ -s "$dir/port" ] || { echo 'The sites did not start.' >&2; exit 1; }
post=http://post.localhost:$(cat "$dir/port") news=http://news.localhost:$(cat "$dir/port")

# Signing in, and that other tabs know of it.
open_window "$post/mail"
sign_in post; step 'typing signs in' asked 'post GET /mail 200 as Ada'
bar "$post/calendar" 0; step 'a second tab is signed in' asked 'post GET /calendar 200 as Ada'
all_told() { ! grep '^page ' "$started" | grep -vq -- ' --net '; }
step 'every page was told of lood-net' all_told
now; bar "$news/today" 0; sign_in news; step 'another site has a sign-in of its own' asked 'news GET /today 200 as Ada'
step 'both are on the disk' sign_ins 2

# The next day.
close_window 'closing ends everything'
now; open_window; step 'the tab is still signed in the next time' asked 'news GET /today 200 as Ada'
now; wtype -M ctrl -M shift -k Tab -m shift -m ctrl
step 'and so is the one above it' asked 'post GET /calendar 200 as Ada'

# lood-net falls.
before=$(there net) pages=$(there page); kill -9 $before
another() { local n; n=$(there net); [ -n "$n" ] && [ "$n" != "$before" ]; }
step 'another lood-net is there when one is killed' another
now; wtype -M ctrl r -m ctrl; step 'the page goes on with it' asked 'post GET /calendar 200 as Ada'
same_pages() { [ "$(there page)" = "$pages" ]; }
step 'no page was lost' same_pages

# Signing out of the site on show, and in again: what its other tab gets meanwhile mustn't spoil the form.
now; bar "$post/notes" 0; step 'a tab beside it' asked 'post GET /notes 200 as Ada'
now; bar 'sign out of' 1; step 'its tab is signed out of a site' as_nobody 'post GET /notes 302'
step 'and its sign-in is gone from the disk' sign_ins 1
step 'the other tab is signed out too' as_nobody 'post GET /calendar 302'
visitors() { [ "$(tail -n +$((mark + 1)) "$requests" | grep -Fxc "$1 has a visitor")" = "$2" ]; }
step 'the site has seen one visitor and not two' visitors post 1
sign_in post; step 'one can sign in again' asked 'post GET /notes 200 as Ada'

# And out of all, in both windows. Then one signs in again where one signed out.
now; bar "$news/tomorrow" 0; step 'the other site is still signed in' asked 'news GET /tomorrow 200 as Ada'
"$lood" "$news/evening" > "$dir/window-second.log" 2>&1 & second=$!
step 'a second window is signed in too' asked 'news GET /evening 200 as Ada'
swaymsg -q "[pid=$window] focus"; sleep .5
now; bar 'sign out everywhere' 1; sleep 1; shot 'the question'; wtype -k Tab; sleep .3; wtype -k Return
step 'the other site is signed out with all' as_nobody 'news GET /tomorrow 302'
step 'also in the second window' as_nobody 'news GET /evening 302'
step 'and nothing is left on the disk' sign_ins 0
step 'the other site has seen one visitor and not two' visitors news 1
sign_in news; step 'one can sign in again there too' asked 'news GET /tomorrow 200 as Ada'
kill "$second"; step 'the second window closes' gone "$second"; second=
swaymsg -q "[pid=$window] focus"; sleep .5

# A tab that writes at the last moment. Nobody asks a page that was never used whether it may go, so something is typed.
bar "$post/last" 0; step 'the page that writes at the end is there' asked 'post says ready'
writer=$(there page | tail -1); wtype x; step 'and hears what is typed' asked 'post says typed'
wtype -M ctrl w -m ctrl; step 'its tab closes' gone "$writer"
step 'what it wrote last is kept' in_storage 'THE END'

close_window 'nobody is left behind'
quiet() { ! grep -q . "$dir"/window-*.log; }
step 'the window had nothing to complain of' quiet
done=yes; echo "All is well, after $SECONDS s."
