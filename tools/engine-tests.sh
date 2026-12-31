#!/usr/bin/env bash
# Runs the tests of the engine's packages on the engine as we patched it: upstream's own, which tools/vendor.sh leaves out
# of engine/vendor/, and ours, which are the files lood_*_tests.blood in there.
#   tools/engine-tests.sh [PACKAGE...]     inside `nix develop`; a folder in a package works too, as in engine/js
# Exit 1 when a test fails that engine/tests.known doesn't list, or when the tests of a package can't be loaded.
#
# Without arguments it runs the packages in `quick`, all in about three minutes. Left out:
#   engine/web: more than 1100 tests, most of them with a page of their own. With engine/js they took 29 minutes on
#     a busy machine, and up to 10 GB. Name it when you changed something in there.
#   base: has no tests, and what we take from Blood besides image we use as it is.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD; known=$root/engine/tests.known; upstream=$root/.cache/upstream
# The longest first, so that none of them is left for the end.
quick=(engine/js layout netio print extract css paint fonts raster net image tls12 webgl avif html dom webcrypto unorm vp8)
at_once=3 # Each run uses several cores by itself, and up to 3 GB.

[ -d engine/vendor ] && [ -d "$upstream/engine" ] || { echo "The engine's sources are missing: tools/vendor.sh engine fetches them." >&2; exit 2; }
if [ $# = 0 ]; then set -- "${quick[@]}"; fi
for p in "$@"; do [ -d "engine/vendor/$p" ] || { echo "unknown package: $p" >&2; exit 2; }; done

mkdir -p .cache
tmp=$(mktemp -d "$root/.cache/engine-tests.XXXXXX")
# shellcheck disable=SC2046
trap 'kill $(jobs -p) 2>/dev/null || true; wait; rm -rf -- "$tmp"' EXIT
trap 'exit 130' INT TERM

# Makes a workspace with the tests of one package. Each package gets its own: two runs in one folder cancel each other, and
# a run loads the whole workspace, so a file of another package that can't be loaded would refuse this one too.
workspace() { # package folder
    local p=$1 to=$2 from f
    mkdir -p "$to"
    cp -r --reflink=auto engine/{package.lock,workspace.blood,page} "$to/"
    rsync -a --exclude=.blood engine/vendor "$to/"
    # Some tests read sources and examples from where upstream has them.
    ln -s vendor "$to/pkg"; ln -s "$upstream/engine/tests" "$to/tests"
    # The packages come from two repositories; no name is in both.
    from=$upstream/engine/pkg; [ -d "$from/${p%%/*}" ] || from=$upstream/blood/pkg
    (cd "$from" && find "$p" -name '*_tests.blood') | while read -r f; do
        # tools/vendor.sh drops some folders whole; their tests have nothing to test.
        if [ -d "$to/vendor/$(dirname "$f")" ] && [ ! -e "$to/vendor/$f" ] && ! grep -qF "skip $f  " "$known"; then
            cp "$from/$f" "$to/vendor/$f"
        fi
    done
}

# Tells what became of one package, from the answer of `blood test --json`. Exit 1 when something new is wrong.
report() { # package answer messages
    perl -MJSON::PP -CS -e '
        use strict; use warnings;
        my ($package, $answer, $messages, $known) = @ARGV;
        sub slurp { open(my $f, "<:$_[1]", $_[0]) or die "$_[0]: $!"; local $/; my $x = <$f>; return $x // "" }
        sub indent { my $x = shift; $x =~ s/\s+\z//; $x =~ s/^/    /mg; return "$x\n" }
        my $run = eval { decode_json(slurp($answer, "raw")) };
        if (!$run) { print "$package: the tests did not run\n", indent(slurp($messages, "utf8") . slurp($answer, "utf8")); exit 1 }
        # A name that is missing refuses the whole run; a type that differs refuses only the test it is in.
        my %refused = map { $_->{name} => $_->{why} } @{$run->{refusals}};
        if (%refused && !$run->{picked}) {
            print "$package: refused, no test ran\n", map { indent($_) } values %refused; exit 1;
        }
        my %known = map { /^fails (.*?)  / ? ($1 => 1) : () } split /\n/, slurp($known, "utf8");
        my ($passed, $expected, @bad, @mended) = (0, 0);
        for my $test (@{$run->{choices}}) {
            my ($name, $seen) = ($test->{name}, $test->{observation} // {});
            my $stop = $seen->{stop} // "no result";
            if ($stop eq "Complete" && !$refused{$name}) { $passed++; push @mended, $name if $known{$name} }
            elsif ($known{$name}) { $expected++ }
            else { push @bad, "  $name\n" . indent($refused{$name} || $seen->{detail} || $stop) }
        }
        print "$package: $passed passed, $expected known to fail", (@bad ? ", " . @bad . " failed" : ""), "\n";
        print "  now passes: $_\n" for @mended;
        print @bad;
        # Counted by the compiler and by us: a new word for success or failure must not go unseen.
        if (!$run->{picked} || $passed != $run->{passed} || $passed + $expected + @bad != $run->{picked}) {
            print "  counts differ: ", join(", ", map { "$_ $run->{$_}" } qw(picked passed failed skipped refused)), "\n";
            exit 1;
        }
        exit(@bad ? 1 : 0);
    ' "$1" "$2" "$3" "$known"
}

declare -A package_of
status=0; running=0; n=0
finish_one() {
    local pid
    wait -n -p pid || true
    running=$((running - 1))
    local at=${package_of[$pid]}
    report "${at#* }" "$tmp/${at%% *}.json" "$tmp/${at%% *}.log" || status=1
    rm -rf -- "${tmp:?}/${at%% *}"
}
for p in "$@"; do
    if [ $running = $at_once ]; then finish_one; fi
    n=$((n + 1)); workspace "$p" "$tmp/$n"
    (cd "$tmp/$n" && exec blood-engine test "vendor/$p" --json) > "$tmp/$n.json" 2> "$tmp/$n.log" &
    package_of[$!]="$n $p"; running=$((running + 1))
done
while [ $running -gt 0 ]; do finish_one; done
exit $status
