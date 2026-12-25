#!/bin/bash
# Runs the cloud environment's entrypoint (docker-hosted-entrypoint.sh) against a temporary HOME and a
# temporary browser seed, and asserts what it does with Playwright's browsers: the image's linked
# into ~/.cache/ms-playwright, the ones an earlier image kept in galopin's state moved there once with
# nothing overwritten, and no failure to move or link stopping the start.
# Usage: hosted_entrypoint_test.sh <docker-hosted-entrypoint.sh>
set -euo pipefail
script=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*" >&2; [ -f "$t/out" ] && { echo "--- output"; cat "$t/out"; }; exit 1; }
has() { grep -qF -- "$2" "$1" || fail "expected '$2' in $1"; }

unset XDG_CONFIG_HOME HTTPS_PROXY https_proxy GALOPIN_ENROL_CODE GALOPIN_CEREA_URL PLAYWRIGHT_BROWSERS_PATH
export GALOPIN_BROWSERS_SEED=$t/seed
mkdir -p "$t/seed/chromium-2/chrome-linux" "$t/seed/ffmpeg-1" "$t/stubs"
echo image > "$t/seed/chromium-2/chrome-linux/chrome"
printf '#!/bin/sh\necho "galopin $* PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH"\n' > "$t/stubs/galopin"
chmod +x "$t/stubs/galopin"
export PATH=$t/stubs:$PATH

fresh() {
	export HOME=$t/home-$1
	mkdir -p "$HOME"
	new=$HOME/.cache/ms-playwright
	old=$HOME/.config/galopin/browser/ms-playwright
}
# Not enrolled and no code: the script ends right after its preparations, with 3.
start() {
	rc=0
	bash "$script" > "$t/out" 2>&1 || rc=$?
}
unenrolled() {
	start
	[ "$rc" -eq 3 ] || fail "expected to reach the enrolment check, got $rc"
	has "$t/out" "no enrolment code"
}

fresh empty
unenrolled
[ "$(readlink "$new/chromium-2")" = "$t/seed/chromium-2" ] || fail "the image's Chromium is not linked"
[ "$(readlink "$new/ffmpeg-1")" = "$t/seed/ffmpeg-1" ] || fail "ffmpeg is not linked"
[ ! -e "$old" ] || fail "the old folder was made"
echo "ok 1: an empty home gets the links"

fresh old
mkdir -p "$old/firefox-9" "$old/.links" "$old/__dirlock"
echo mine > "$old/firefox-9/marker"
echo /app/node_modules/playwright-core > "$old/.links/abc"
# The links as images up to 0.99.0 made them: to a folder this image does not have.
was=/opt/galopin-seed/galopin/browser/ms-playwright
ln -s "$was/chromium-1" "$old/chromium-1"
ln -s "$was/chromium-2" "$old/chromium-2"
unenrolled
[ "$(cat "$new/firefox-9/marker")" = mine ] && [ ! -L "$new/firefox-9" ] || fail "the download was not moved"
has "$new/.links/abc" playwright-core
[ "$(readlink "$new/chromium-2")" = "$t/seed/chromium-2" ] || fail "the image's Chromium is not linked"
[ ! -e "$new/chromium-1" ] && [ ! -L "$new/chromium-1" ] || fail "an old link was moved"
[ ! -e "$old" ] || fail "the emptied old folder is still there: $(ls -A "$old")"
unenrolled
[ "$(cat "$new/firefox-9/marker")" = mine ] || fail "a second start lost the download"
echo "ok 2: an old layout is moved over once"

fresh clash
mkdir -p "$old/firefox-9" "$old/chromium-2" "$old/.links" "$new/firefox-9" "$new/.links"
echo old > "$old/firefox-9/marker"; echo new > "$new/firefox-9/marker"
echo own > "$old/chromium-2/marker"
echo a > "$old/.links/a"; echo b > "$old/.links/b"; echo kept > "$new/.links/b"
unenrolled
[ "$(cat "$new/firefox-9/marker")" = new ] || fail "a browser was overwritten"
[ "$(cat "$old/firefox-9/marker")" = old ] || fail "the one not moved was lost"
[ "$(cat "$new/chromium-2/marker")" = own ] && [ ! -L "$new/chromium-2" ] || fail "the agent's Chromium"
[ ! -e "$new/chromium-2/chromium-2" ] || fail "linked inside a real folder"
[ "$(cat "$new/.links/a")" = a ] && [ "$(cat "$new/.links/b")" = kept ] && [ -f "$old/.links/b" ] || fail ".links"
has "$t/out" "stays where it is"
echo "ok 3: nothing is overwritten"

fresh nodir
: > "$HOME/.cache" # a file where the folder should be: mkdir fails
mkdir -p "$old/firefox-9"
unenrolled
[ -d "$old/firefox-9" ] || fail "the download was lost"
has "$t/out" "could not create"
echo "ok 4: a folder that cannot be made does not stop the start"

fresh noln
mkdir -p "$t/noln"; printf '#!/bin/sh\nexit 1\n' > "$t/noln/ln"; chmod +x "$t/noln/ln"
PATH=$t/noln:$PATH unenrolled
has "$t/out" "could not link"
echo "ok 5: a link that cannot be made does not stop the start"

fresh links
mkdir -p "$old/.links" "$new/.links"
echo a > "$old/.links/a"; echo b > "$old/.links/b"; echo c > "$new/.links/c"
unenrolled
[ ! -e "$old" ] || fail "the old folder is still there: $(ls -AR "$old")"
[ "$(cat "$new/.links/a")$(cat "$new/.links/b")$(cat "$new/.links/c")" = abc ] || fail ".links not merged"
unenrolled
[ "$(wc -l < "$t/out")" -eq 1 ] || fail "a second start logged something"
echo "ok 6: the .links of both folders are merged and the old folder goes"

fresh ownlinks
mkdir -p "$old" "$new" "$t/own/webkit-1"
ln -s "$t/own/webkit-1" "$old/webkit-1"
ln -s "$t/own/webkit-1" "$old/ffmpeg-1"
ln -s "$t/own/webkit-1" "$new/chromium-2"
unenrolled
[ "$(readlink "$new/webkit-1")" = "$t/own/webkit-1" ] || fail "the agent's own link was not moved"
[ "$(readlink "$new/ffmpeg-1")" = "$t/own/webkit-1" ] || fail "the agent's own link was replaced by the image's"
[ "$(readlink "$new/chromium-2")" = "$t/own/webkit-1" ] || fail "a link already there was replaced"
[ ! -e "$old" ] || fail "the old folder is still there"
echo "ok 7: links that do not point into the seed are kept"

fresh enrolled
mkdir -p "$HOME/.config/galopin"; echo '{}' > "$HOME/.config/galopin/credentials.json"
start
[ "$rc" -eq 0 ] || fail "an enrolled start failed ($rc)"
has "$t/out" "galopin run PLAYWRIGHT_BROWSERS_PATH=$new"
echo "ok 8: the agent gets the folder of links"
