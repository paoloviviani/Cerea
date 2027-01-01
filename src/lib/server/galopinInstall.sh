# The body of install.sh (POSIX sh), after the helper functions and galopinUpgrade.sh, inside
# main(). renderInstallScript (galopinDist.ts) fills the @...@ placeholders. Everything is
# downloaded and checksum-verified into $tmp before anything is stopped or replaced, and each
# binary goes in with a copy beside it and a rename, so a failure never leaves half a file.
#
# shellcheck shell=sh disable=SC2034,SC2154

install_bin() {
	ib_new="$(dirname "$2")/.$(basename "$2").new.$$"
	cp "$1" "$ib_new" || return 1
	chmod 755 "$ib_new" || return 1
	if [ "$os" = darwin ] && command -v xattr >/dev/null 2>&1; then
		xattr -d com.apple.quarantine "$ib_new" 2>/dev/null || true
	fi
	mv -f "$ib_new" "$2"
}

trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
trap upgrade_on_exit EXIT

oc_ready=
goose_ready=
vibe_ready=

# $2 is the agent $1 names, and not another program of that name (pressly/goose, a
# database tool, is also "goose"). It is run with homes of its own to write in.
is_agent() {
	case "$1" in
		opencode) "$2" --help </dev/null 2>&1 | grep -qi 'opencode' ;;
		vibe-acp) VIBE_HOME="$tmp/probe" "$2" --help </dev/null 2>&1 | grep -qi 'mistral vibe' ;;
		goose) GOOSE_PATH_ROOT="$tmp/probe" "$2" acp --help </dev/null 2>&1 | grep -qi 'acp agent' ;;
	esac
}

# A coding agent is already on this computer: on PATH, where installers put them, or
# galopin's own copy. In a container only opencode counts of the user's own, as for
# 'galopin run'. GALOPIN_SYSTEM_BINS replaces the system folders (tests only).
agent_here() {
	agents="opencode vibe-acp goose"
	if upgrade_in_container; then agents=opencode; fi
	for a in $agents; do
		p=$(command -v "$a" 2>/dev/null) && is_agent "$a" "$p" && return 0
		for d in "$HOME/.local/bin" "$HOME/.opencode/bin" ${GALOPIN_SYSTEM_BINS-/opt/homebrew/bin /usr/local/bin}; do
			[ -f "$d/$a" ] && [ -x "$d/$a" ] && is_agent "$a" "$d/$a" && return 0
		done
	done
	[ -x "$dir/galopin-goose/goose" ] || [ -x "$dir/galopin-vibe/venv/bin/vibe-acp" ]
}

# auto: galopin pairs with what is here, so opencode is installed only when nothing is.
chosen=$engine
if [ "$engine" = auto ]; then
	if [ -n "$upgrade" ]; then
		engine_set=""
	elif [ -n "$withopencode" ] || ! agent_here; then
		engine=opencode
		withopencode=1
	else
		engine=none
		printf 'A coding agent is already installed here, so none is installed.\n'
	fi
fi

if [ -n "$upgrade" ]; then
	upgrade_precheck
	case "$engine" in opencode | goose | vibe | none) ;; *) fail "--engine must be opencode, goose or vibe" ;; esac
	upgrade_engines
fi

# Mistral Vibe's pinned cryptography has no Intel Mac wheel, and nothing is built here. Said
# before anything is downloaded. Under Rosetta (proc_translated) the Mac is Apple Silicon.
if [ "$engine" = vibe ] && [ -n "$dovibe" ] && [ "$os-$arch" = darwin-amd64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" != 1 ]; then
	[ -n "${GALOPIN_VIBE_BIN:-}" ] || fail "Mistral Vibe can't be installed on Intel Macs: a package it needs has no ready-made build for them, so use opencode or goose on this computer."
	dovibe=
fi

fetch "$origin/galopin/$name" "$tmp/$name" || fail "could not download $name from $origin"
fetch "$origin/galopin/SHA256SUMS" "$tmp/SHA256SUMS" || fail "could not download SHA256SUMS from $origin"

want=$(awk -v n="$name" '$2 == n || $2 == "*" n { print $1 }' "$tmp/SHA256SUMS")
[ -n "$want" ] || fail "SHA256SUMS lists no $name"
got=$(sha256 "$tmp/$name")
[ "$got" = "$want" ] || fail "checksum mismatch for $name (expected $want, got $got); nothing installed"
chmod 755 "$tmp/$name"

if [ "$engine" = opencode ] && [ -n "$withopencode" ]; then
	# The same variant choice opencode's own installer makes: the -baseline build
	# for a CPU without AVX2, the -musl build on Alpine or another musl system.
	musl=
	baseline=
	if [ "$os" = linux ]; then
		[ -f /etc/alpine-release ] && musl=-musl
		if command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; then musl=-musl; fi
		if [ "$arch" = amd64 ] && ! grep -qwi avx2 /proc/cpuinfo 2>/dev/null; then baseline=-baseline; fi
	fi
	ocarch=$arch
	if [ "$os" = darwin ]; then
		[ "$arch" = amd64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ] && ocarch=arm64
		if [ "$ocarch" = amd64 ] && [ "$(sysctl -n hw.optional.avx2_0 2>/dev/null || echo 0)" != 1 ]; then baseline=-baseline; fi
	fi
	case "$ocarch" in amd64) ocarch=x64 ;; esac
	ext=.tar.gz
	[ "$os" = darwin ] && ext=.zip
	archive="opencode-$os-$ocarch$baseline$musl$ext"
	case "$archive" in
@OPENCODE_SUMS@
		*) fail "opencode publishes no $archive build for this computer: install opencode yourself, then run galopin enroll" ;;
	esac
	fetch "https://github.com/anomalyco/opencode/releases/download/v@OPENCODE_VERSION@/$archive" "$tmp/$archive" || fail "could not download opencode @OPENCODE_VERSION@ ($archive)"
	got=$(sha256 "$tmp/$archive")
	[ "$got" = "$want" ] || fail "checksum mismatch for $archive (expected $want, got $got); opencode not installed"
	mkdir -p "$tmp/oc-x"
	case "$archive" in
		*.zip) command -v unzip >/dev/null 2>&1 || fail "needs unzip to unpack $archive"; unzip -q -o "$tmp/$archive" -d "$tmp/oc-x" || fail "could not unpack $archive" ;;
		*) tar -xzf "$tmp/$archive" -C "$tmp/oc-x" || fail "could not unpack $archive" ;;
	esac
	[ -f "$tmp/oc-x/opencode" ] || fail "$archive holds no opencode binary"
	chmod 755 "$tmp/oc-x/opencode"
	# never report success for a binary that cannot run here (a wrong CPU or libc build)
	"$tmp/oc-x/opencode" --version >/dev/null 2>&1 || fail "the opencode build $archive does not run on this computer; opencode not installed. Install opencode yourself, then run galopin enroll"
	oc_ready=1
fi

if [ "$engine" = goose ] && [ -n "$dogoose" ]; then
	case "$os-$arch" in
		linux-amd64) target=x86_64-unknown-linux-gnu ;;
		linux-arm64) target=aarch64-unknown-linux-gnu ;;
		darwin-amd64) target=x86_64-apple-darwin ;;
		darwin-arm64) target=aarch64-apple-darwin ;;
	esac
	archive="goose-$target.tar.gz"
	case "$archive" in
@GOOSE_SUMS@
		*) fail "no recorded checksum for $archive" ;;
	esac
	fetch "https://github.com/block/goose/releases/download/v@GOOSE_VERSION@/$archive" "$tmp/$archive" || fail "could not download goose @GOOSE_VERSION@ ($archive)"
	got=$(sha256 "$tmp/$archive")
	[ "$got" = "$want" ] || fail "checksum mismatch for $archive (expected $want, got $got); goose not installed"
	mkdir -p "$tmp/goose-x"
	tar -xzf "$tmp/$archive" -C "$tmp/goose-x" || fail "could not unpack $archive"
	[ -f "$tmp/goose-x/goose" ] || fail "$archive holds no goose binary"
	chmod 755 "$tmp/goose-x/goose"
	goose_ready=1
fi

if [ "$engine" = vibe ] && [ -n "$dovibe" ]; then
	# Mistral Vibe is a Python application: built into an environment of galopin's own with
	# uv, from a lock that pins every package by hash, wheels only (no build step runs).
	command -v uv >/dev/null 2>&1 || fail "Mistral Vibe needs uv (https://docs.astral.sh/uv/): install it, then run this again"
	fetch "$origin/galopin/vibe-requirements.txt" "$tmp/vibe-requirements.txt" || fail "could not download the Mistral Vibe lock from $origin"
	got=$(sha256 "$tmp/vibe-requirements.txt")
	[ "$got" = "@VIBE_LOCK_SHA256@" ] || fail "checksum mismatch for vibe-requirements.txt (expected @VIBE_LOCK_SHA256@, got $got); Mistral Vibe not installed"
	# --no-config: a uv.toml of the user's must not redirect the index or the Python.
	# --relocatable (uv 0.2.31 or newer; entry points robust to symlinks from 0.4.21): the venv is built here
	# and moved to $dir/galopin-vibe/venv below; without it its console scripts keep a shebang naming this
	# staging path. galopin run and launch go through the venv's python and never use those scripts, so an
	# older uv that lacks the flag falls back to a plain venv.
	uv --no-config venv --quiet --relocatable --python ">=3.12,<3.14" "$tmp/vibe-venv" 2>/dev/null || {
		rm -rf "$tmp/vibe-venv"
		uv --no-config venv --quiet --python ">=3.12,<3.14" "$tmp/vibe-venv" || fail "could not create a Python 3.12 or 3.13 environment for Mistral Vibe (uv fetches one when none is installed)"
	}
	uv --no-config pip install --quiet --python "$tmp/vibe-venv/bin/python" --require-hashes --no-deps --only-binary :all: -r "$tmp/vibe-requirements.txt" || fail "could not install Mistral Vibe @VIBE_VERSION@ (hashes are checked; wheels only); not installed"
	# never report success for an install that cannot run here
	[ "$("$tmp/vibe-venv/bin/python" -I -c 'import vibe; print(vibe.__version__)' 2>/dev/null)" = "@VIBE_VERSION@" ] || fail "the Mistral Vibe install does not run on this computer; not installed"
	vibe_ready=1
fi

if [ -n "$upgrade" ]; then
	upgrade_stop
	upgrade_backup
fi

mkdir -p "$dir"
if [ -n "$upgrade" ] && [ -f "$dir/galopin" ]; then
	# Keep the binary being replaced as galopin.prev, unless it already is the incoming one
	# (a rerun after a failure must not push the good previous binary out).
	if cmp -s "$dir/galopin" "$tmp/$name" && [ -f "$dir/galopin.prev" ]; then
		:
	else
		cp -p "$dir/galopin" "$dir/galopin.prev" || fail "could not keep the previous galopin as galopin.prev"
	fi
	prev_made=1
fi
install_bin "$tmp/$name" "$dir/galopin" || fail "could not install galopin to $dir"
replaced=1
printf 'Installed galopin to %s/galopin (checksum verified).\n' "$dir"
if [ -n "$upgrade" ]; then upgrade_check_new; fi

if [ -n "$oc_ready" ]; then
	mkdir -p "$HOME/.opencode/bin"
	if [ -n "$upgrade" ] && [ -f "$HOME/.opencode/bin/opencode" ]; then
		cp -p "$HOME/.opencode/bin/opencode" "$HOME/.opencode/bin/opencode.prev" || fail "could not keep the previous opencode as opencode.prev"
		oc_replaced=1
	fi
	install_bin "$tmp/oc-x/opencode" "$HOME/.opencode/bin/opencode" || fail "could not install opencode to $HOME/.opencode/bin"
	printf 'Installed opencode @OPENCODE_VERSION@ to %s/.opencode/bin/opencode (checksum verified; galopin finds it there).\n' "$HOME"
fi

if [ -n "$goose_ready" ]; then
	mkdir -p "$dir/galopin-goose"
	install_bin "$tmp/goose-x/goose" "$dir/galopin-goose/goose" || fail "could not install goose to $dir/galopin-goose"
	printf 'Installed goose @GOOSE_VERSION@ to %s/galopin-goose/goose (checksum verified; a goose you installed yourself is left alone).\n' "$dir"
fi
if [ -n "$vibe_ready" ]; then
	mkdir -p "$dir/galopin-vibe"
	rm -rf "$dir/galopin-vibe/venv.new.$$"
	mv "$tmp/vibe-venv" "$dir/galopin-vibe/venv.new.$$" || fail "could not install Mistral Vibe to $dir/galopin-vibe"
	rm -rf "$dir/galopin-vibe/venv"
	mv "$dir/galopin-vibe/venv.new.$$" "$dir/galopin-vibe/venv" || fail "could not install Mistral Vibe to $dir/galopin-vibe"
	printf 'Installed Mistral Vibe @VIBE_VERSION@ to %s/galopin-vibe/venv (every package checked against a hash; a Vibe you installed yourself is left alone).\n' "$dir"
fi
case ":$PATH:" in
	*":$dir:"*) ;;
	*) printf 'Note: %s is not on your PATH; add it, or run %s/galopin directly.\n' "$dir" "$dir" ;;
esac
if [ -n "$oc_ready" ]; then
	case ":$PATH:" in
		*":$HOME/.opencode/bin:"*) ;;
		*) printf 'Note: %s/.opencode/bin is not on your PATH, so typing opencode finds nothing. Run galopin launch opencode (wired to the gateway), or add this to your shell profile: export PATH="$HOME/.opencode/bin:$PATH"\n' "$HOME" ;;
	esac
fi
if [ -n "$upgrade" ]; then
	upgrade_finish
	exit 0
fi
# Named whenever it was chosen, opencode too: a computer paired before keeps its old engine when
# enroll is not told one. Not named when nobody chose, for the same reason.
engineflag=""
if [ -n "$engine_set" ]; then engineflag=" --engine $chosen"; fi
@NEXT@
