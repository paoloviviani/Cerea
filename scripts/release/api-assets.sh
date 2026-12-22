#!/usr/bin/env bash
# api-assets.sh vX.Y.Z: attach the public API's OpenAPI file, as committed at the tag, to the
# GitHub release vX.Y.Z (ADR 0169). Idempotent (--clobber). release.sh runs it after creating the
# release; run it alone to retry.
#
# Needs: gh (authenticated, with contents write), git.
set -uo pipefail
T=${1:?usage: api-assets.sh vX.Y.Z}
cd "$(git rev-parse --show-toplevel)" || exit 1
REPO=${CEREA_REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}
FILE=docs/api/openapi-v3.json
stop() { echo "api-assets: $*" >&2; exit 1; }

git rev-parse -q --verify "refs/tags/$T" >/dev/null ||
	git fetch -q origin "refs/tags/$T:refs/tags/$T" || stop "no tag $T"
if ! git cat-file -e "$T:$FILE" 2>/dev/null; then
	echo "api-assets: $T has no $FILE: nothing to attach"
	exit 0
fi
tmp=$(mktemp -d) || stop "mktemp"
trap 'rm -rf "$tmp"' EXIT
git show "$T:$FILE" >"$tmp/openapi-v3.json" || stop "cannot read $FILE at $T"
gh release upload -R "$REPO" "$T" --clobber "$tmp/openapi-v3.json" || stop "upload to $T failed"
echo "api-assets: openapi-v3.json attached to $T"
