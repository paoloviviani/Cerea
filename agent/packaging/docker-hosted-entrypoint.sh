#!/bin/bash
# The entrypoint of the galopin-hosted image (agent/Dockerfile.hosted), the container Cerea's sandbox
# manager runs for a cloud environment (ADR 0130).
#
#   1. seed the browser runtime from the image into galopin's state (first start only);
#   2. not enrolled yet: enroll with the one-time code the manager passed (GALOPIN_ENROL_CODE,
#      GALOPIN_CEREA_URL). `galopin cloud-enroll` reads the code and removes it from its own
#      environment at once. After this script the code is not in any process's environment;
#   3. run the agent.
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

if [ ! -s "$state/credentials.json" ]; then
    if [ -z "${GALOPIN_ENROL_CODE:-}" ]; then
        echo "galopin-hosted: not enrolled and no enrolment code: start this environment again from Cerea" >&2
        exit 3
    fi
    galopin cloud-enroll
fi
unset GALOPIN_ENROL_CODE GALOPIN_CEREA_URL
exec galopin run
