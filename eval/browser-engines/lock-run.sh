#!/bin/bash
# Run a command under a heavy-slot lock: lock.a, then lock.b on 75; retry until one is free. No nesting.
while true; do
  flock -n -E 75 /tmp/heavy.lock.a "$@"; rc=$?
  if [ $rc -ne 75 ]; then exit $rc; fi
  flock -n -E 75 /tmp/heavy.lock.b "$@"; rc=$?
  if [ $rc -ne 75 ]; then exit $rc; fi
  sleep 10
done
