#!/usr/bin/env bash
# The public API contract against the latest release's (ADR 0169, sections 2 and 3): oasdiff for
# requests and responses, scripts/check-api-events.ts for stream events and the revision. Breaking
# changes are only reported while the contract says "preview", and fail once it says "stable".
# Needs git, jq, go and node with the repository's dependencies.
set -euo pipefail

OASDIFF_VERSION=v1.46.0
# The Go module checksum of that version.
OASDIFF_SUM=h1:xwgWn8fE4oCgZZapzQFtkbq075yD3Jyj77rhY4mMY1E=
FILE=docs/api/openapi-v3.json
export GOTOOLCHAIN=auto

cd "$(dirname "$0")/.."

# On its own line, so that a failed listing ends the script.
refs="$(git ls-remote --tags --refs origin 'v*')"
tag="$(sed 's#.*refs/tags/##' <<<"$refs" | { grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true; } |
	sort -V | tail -n 1)"
if [ -z "$tag" ]; then
	echo "No release tag: nothing to compare."
	exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# Into a repository of its own: a depth-1 fetch would leave this clone shallow.
released=(git --git-dir="$work/released.git")
git init --quiet --bare "$work/released.git"
"${released[@]}" fetch --quiet --depth=1 "$(git remote get-url origin)" "refs/tags/$tag"
if ! "${released[@]}" cat-file -e "FETCH_HEAD:$FILE" 2>/dev/null; then
	echo "$tag has no $FILE: nothing to compare."
	exit 0
fi

"${released[@]}" show "FETCH_HEAD:$FILE" >"$work/released.json"
echo "Comparing $FILE with $tag."

sum="$(cd "$work" && go mod download -json "github.com/oasdiff/oasdiff@$OASDIFF_VERSION" | jq -r .Sum)"
if [ "$sum" != "$OASDIFF_SUM" ]; then
	echo "::error::oasdiff $OASDIFF_VERSION has checksum $sum, expected $OASDIFF_SUM."
	exit 1
fi
(cd "$work" && GOBIN="$work/bin" go install "github.com/oasdiff/oasdiff@$OASDIFF_VERSION")

fail_on=()
if jq -e -s 'any(.[]; .info["x-status"] == "stable")' "$work/released.json" "$FILE" >/dev/null; then
	fail_on=(--fail-on ERR)
fi

status=0
"$work/bin/oasdiff" breaking "$work/released.json" "$FILE" --format githubactions "${fail_on[@]}" || status=1
npx vite-node scripts/check-api-events.ts "$work/released.json" "$FILE" || status=1
exit "$status"
