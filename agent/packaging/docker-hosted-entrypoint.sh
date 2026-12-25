#!/bin/bash
# The entrypoint of the galopin-hosted image (agent/Dockerfile.hosted), the container Cerea's sandbox
# manager runs for a cloud environment (ADR 0130).
#
#   1. link the image's Chromium into the home, for the coding agents (and move there the browsers an
#      earlier image kept elsewhere);
#   2. write a proxychains config for the egress proxy (see below);
#   3. not enrolled yet: enroll with the one-time code the manager passed (GALOPIN_ENROL_CODE,
#      GALOPIN_CEREA_URL). `galopin cloud-enroll` reads the code and removes it from its own
#      environment at once. After this script the code is not in any process's environment;
#   4. run the agent.
#
# A container that cannot enroll and has no enrolment exits non-zero: the manager does not restart
# it, and Cerea's start mints a fresh code.
set -eu

state="${XDG_CONFIG_HOME:-$HOME/.config}/galopin"
seed="${GALOPIN_BROWSERS_SEED:-/opt/galopin-seed/ms-playwright}" # overridden by the script's test
mkdir -p "$state"
chmod 0700 "$state"

# Nothing here may stop the start: a browser that could not be moved or linked is said and left.
warn() { echo "galopin-hosted: $*" >&2; }
browsers="$HOME/.cache/ms-playwright"
# Where earlier images (up to 0.99.0) had their browsers. This image has nothing there, so a link to it is dead.
old_seed=/opt/galopin-seed/galopin/browser/ms-playwright
# A link this script (or an earlier image's) made, to one of the image's browsers. Any other link is the
# agent's own.
into_seed() {
    [ -L "$1" ] && case "$(readlink "$1")" in "$seed"/* | "$old_seed"/*) true ;; *) false ;; esac
}

# move_into DIR FILE...: move each FILE into DIR, leaving it where it is when DIR already has that name.
move_into() {
    local into=$1 e name
    shift
    for e in "$@"; do
        [ -e "$e" ] || [ -L "$e" ] || continue
        name="${e##*/}"
        if [ -e "$into/$name" ] || [ -L "$into/$name" ]; then
            warn "$e stays where it is: $into/$name is already there"
        else
            mv "$e" "$into/$name" || warn "could not move $e to $into"
        fi
    done
}

# Earlier images pointed Playwright at galopin's own folder, so what the agents downloaded is there, on
# the home volume. It is moved to Playwright's usual place, once: the old links to the image's browsers
# go (other links are moved like files), and so does the folder when nothing is left in it.
old="$state/browser/ms-playwright"
if [ -d "$old" ] && [ ! -L "$old" ]; then
    if mkdir -p "$browsers"; then
        for e in "$old"/* "$old"/.[!.]*; do
            if into_seed "$e"; then
                rm -f "$e" || warn "could not remove the old link $e"
            elif [ "${e##*/}" = __dirlock ]; then
                rm -rf "$e" || warn "could not remove $e" # Playwright's lock, of a process long gone
            elif [ "${e##*/}" = .links ] && [ ! -L "$e" ] && [ -d "$browsers/.links" ]; then
                # Playwright's record of who uses which browser: without it an install deletes them.
                move_into "$browsers/.links" "$e"/*
                rmdir "$e" 2>/dev/null || true
            else
                move_into "$browsers" "$e"
            fi
        done
        rmdir "$old" 2>/dev/null || warn "some files stay in $old"
    else
        warn "could not create $browsers: the browsers stay in $old"
    fi
fi

# Chromium and Playwright are for the coding agents (tests, scripts, scraping). Chromium is linked
# from the image so it does not fill the volume. A real directory of links, not one link: Playwright
# takes a lock inside the browsers directory and the image's own copy is read-only. `playwright-core` is
# importable by node through the image's NODE_PATH (Dockerfile.hosted).
if [ -d "$seed" ]; then
    if mkdir -p "$browsers"; then
        for d in "$seed"/*; do
            link="$browsers/$(basename "$d")"
            # A real folder under that name is the agent's own download (`ln` would link inside it), and a
            # link that does not point into the seed is the agent's own too.
            { [ -e "$link" ] || [ -L "$link" ]; } && ! into_seed "$link" && continue
            ln -sfn "$d" "$link" || warn "could not link $d into $browsers"
        done
        export PLAYWRIGHT_BROWSERS_PATH="$browsers"
    else
        warn "could not create $browsers: Playwright uses the image's own browsers, read-only"
        export PLAYWRIGHT_BROWSERS_PATH="$seed"
    fi
fi

# proxychains for TCP tools that ignore HTTPS_PROXY (a database client, a dynamic binary of your own): the config
# names this machine's egress proxy, which the manager passes in the environment and which is an address, never
# a name. Rewritten at every start (the proxy's address can change); a file you wrote yourself, without the
# header below, is left alone. proxy_dns sends the name, not an address, so the allow-list can match it.
# Static binaries (Go, for example) are not intercepted: they need HTTPS_PROXY, or ssh's ProxyCommand.
pcdir="$HOME/.proxychains"
pcfile="$pcdir/proxychains.conf"
pcmark="# Written by the galopin-hosted entrypoint"
proxy="${HTTPS_PROXY:-${https_proxy:-}}"
if [ -n "$proxy" ] && { [ ! -e "$pcfile" ] || head -n1 "$pcfile" | grep -qF "$pcmark"; }; then
    hostport="${proxy#*://}"; hostport="${hostport%%/*}"; hostport="${hostport##*@}"
    phost="${hostport%:*}"; pport="${hostport##*:}"
    case "$phost" in
        *[!0-9.]*|"") echo "galopin-hosted: proxychains not configured: the proxy ($proxy) is not an IPv4 address" >&2 ;;
        *)
            [ "$pport" = "$hostport" ] && pport=3128
            mkdir -p "$pcdir" || warn "could not create $pcdir"
            {
                echo "$pcmark: the egress proxy of this cloud environment."
                echo "strict_chain"
                echo "proxy_dns"
                echo "tcp_read_time_out 15000"
                echo "tcp_connect_time_out 8000"
                echo "localnet 127.0.0.0/255.0.0.0"
                echo "[ProxyList]"
                echo "http $phost $pport"
            } > "$pcfile.tmp" && mv "$pcfile.tmp" "$pcfile" || echo "galopin-hosted: could not write $pcfile" >&2
            ;;
    esac
fi

if [ ! -s "$state/credentials.json" ]; then
    if [ -z "${GALOPIN_ENROL_CODE:-}" ]; then
        echo "galopin-hosted: not enrolled and no enrolment code: start this environment again from Cerea" >&2
        exit 3
    fi
    galopin cloud-enroll
fi
unset GALOPIN_ENROL_CODE GALOPIN_CEREA_URL
exec galopin run
