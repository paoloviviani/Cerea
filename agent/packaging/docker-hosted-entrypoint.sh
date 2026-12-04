#!/bin/bash
# The entrypoint of the galopin-hosted image (agent/Dockerfile.hosted), the container Cerea's sandbox
# manager runs for a cloud environment (ADR 0130).
#
#   1. seed the browser runtime from the image into galopin's state (first start only);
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
seed=/opt/galopin-seed/galopin/browser
mkdir -p "$state"
chmod 0700 "$state"

# Seed the browser runtime: the (small) runtime is copied so galopin may rewrite it, Chromium is
# linked from the image so it does not fill the volume.
if [ -d "$seed" ] && [ ! -e "$state/browser/browser.json" ]; then
    mkdir -p "$state/browser"
    chmod 0700 "$state/browser"
    rm -rf "$state/browser/runtime"
    cp -a "$seed/runtime" "$state/browser/runtime"
    # A real directory of links, not one link: Playwright takes a lock inside the browsers directory
    # and the image's own copy is read-only.
    mkdir -p "$state/browser/ms-playwright"
    for d in "$seed"/ms-playwright/*; do ln -sfn "$d" "$state/browser/ms-playwright/$(basename "$d")"; done
    if PLAYWRIGHT_BROWSERS_PATH="$state/browser/ms-playwright" galopin browser setup --bundled >&2; then
        galopin browser enable --headless >&2 || echo "galopin-hosted: the browser could not be enabled (the agent still runs)" >&2
    else
        echo "galopin-hosted: the browser did not start here (the agent still runs)" >&2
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
            mkdir -p "$pcdir"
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
