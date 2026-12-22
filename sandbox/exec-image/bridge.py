"""cerea-bridge: the chat's end of the tools relay (ADR 0141). Run by the chat server, never by code.

    python bridge.py wait RUN N SECONDS

Waits up to SECONDS for the run's Nth request file, prints its contents on one line and exits 0.
The file holds one MCP JSON-RPC request (`tools/list` or `tools/call`, ADR 0166); this script only
frames it (newlines become spaces, which JSON allows between tokens) and never reads it, so the
protocol is the chat's and the module's, and the sandbox has nothing to parse or forge.
Exits 3 when none came in time and 4 when the run is no longer the active one (it has ended), so a
waiting chat never outlives the run by more than a poll.
"""

from __future__ import annotations

import os
import sys
import time

BRIDGE_DIR = os.environ.get("EXECD_BRIDGE_DIR", "/workspace/.bridge")


def active_run() -> str | None:
    try:
        with open(os.path.join(BRIDGE_DIR, "active")) as f:
            return f.read().strip() or None
    except OSError:
        return None


def wait(run: str, n: int, seconds: float) -> int:
    path = os.path.join(BRIDGE_DIR, f"req-{run}-{n}.json")
    deadline = time.monotonic() + seconds
    while True:
        if os.path.exists(path):
            with open(path, "rb") as f:
                data = f.read()
            sys.stdout.buffer.write(data.replace(b"\n", b" ") + b"\n")
            return 0
        if active_run() != run:
            return 4
        if time.monotonic() >= deadline:
            return 3
        time.sleep(0.03)


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] == "wait":
        sys.exit(wait(sys.argv[2], int(sys.argv[3]), float(sys.argv[4])))
    sys.exit("usage: bridge.py wait RUN N SECONDS")
