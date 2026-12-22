#!/usr/bin/env bash
# release.sh X.Y.Z: publish a release whose release commit is already on main
# (package.json at X.Y.Z, `kit/tools/pin --cerea X.Y.Z` (which also writes the extension's
# manifest version), `scripts/release/galopin-last-changed.sh X.Y.Z`, a `## vX.Y.Z` entry in
# kit/CHANGELOG.md). Every step is checked and the script stops at the first
# failure; `stable` moves only after the fresh-kit test printed E2E_OK. See
# AGENTS.md "Releasing".
#
# After the release, step 6b attaches the public API's OpenAPI file (scripts/release/api-assets.sh)
# and step 7 attaches the desktop preview builds (scripts/release/desktop-assets.sh); a failure of
# either is a warning only.
#
# Step 5 also runs the upgrade check (scripts/release/upgrade-check.sh) from the oldest supported
# version (kit/README.md "Upgrading") to the new tag; pass --skip-upgrade-check, or set
# SKIP_UPGRADE_CHECK=1, to leave it out.
#
# Needs: gh (authenticated, with workflow and contents write), git, docker.
set -uo pipefail
V=${1:?usage: release.sh X.Y.Z [--skip-upgrade-check]}
SKIP_UPGRADE_CHECK=${SKIP_UPGRADE_CHECK:-0}
[ "${2:-}" = --skip-upgrade-check ] && SKIP_UPGRADE_CHECK=1
T=v$V
cd "$(git rev-parse --show-toplevel)" || exit 1
REPO=${CEREA_REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}
stop() { echo "STOP: $*"; exit 1; }

git fetch -q origin || stop "fetch"
SHA=$(git rev-parse origin/main)
[ "$(git show "$SHA:package.json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')" = "$V" ] ||
	stop "origin/main's package.json is not $V: push the release commit first"
[ "$(git show "$SHA:extension/manifest.json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')" = "$V" ] ||
	stop "extension/manifest.json is not $V (kit/tools/pin --cerea $V writes it)"
# No -q on purpose: grep -q exits at the first match while git show is still
# writing the blob into the pipe, and under pipefail the writer's SIGPIPE
# fails the pipeline even though the entry is there (it stopped a release
# one time in two). Without -q grep reads to EOF, so the check is
# deterministic.
git show "$SHA:kit/CHANGELOG.md" | grep "^## $T " >/dev/null || stop "kit/CHANGELOG.md has no '## $T' entry"
git ls-remote --exit-code origin "refs/tags/$T" >/dev/null && stop "$T already exists"
# agent/LAST_CHANGED drives the "update galopin" hint: it must say $V when galopin changed since
# the previous tag. The release commit is already pushed, so this only checks; fix it with
# scripts/release/galopin-last-changed.sh $V before the release commit.
REF=$SHA scripts/release/galopin-last-changed.sh "$V" --check || stop "agent/LAST_CHANGED is wrong"
echo "releasing $T at $SHA"

# 1. CI green on the release commit — or, when a path filter skipped it, on
# the newest earlier commit the workflow did run on. "No run" is not a pass:
# v0.22.0 was tagged after a kit-only commit sat on top of a red `ci` run.
for wf in ci.yml kit.yml; do
	id=""
	for _ in $(seq 1 40); do
		id=$(gh run list -R "$REPO" --workflow "$wf" --limit 20 --json databaseId,headSha -q "[.[]|select(.headSha==\"$SHA\")][0].databaseId")
		[ -n "$id" ] && break
		sleep 15
	done
	if [ -z "$id" ]; then
		runs=$(gh run list -R "$REPO" --workflow "$wf" --branch main --limit 50 --json databaseId,headSha -q '.[]|.headSha+" "+(.databaseId|tostring)')
		for c in $(git rev-list --max-count=50 "$SHA"); do
			id=$(awk -v c="$c" '$1==c{print $2; exit}' <<<"$runs")
			[ -n "$id" ] && { echo "$wf: no run for $SHA (path filter); using its last run, on ${c:0:8}"; break; }
		done
		[ -n "$id" ] || stop "$wf: no run on this commit or its last 50 ancestors"
	fi
	until s=$(gh run view -R "$REPO" "$id" --json status,conclusion -q '.status+" "+.conclusion' 2>/dev/null) && [[ $s == completed* ]]; do sleep 30; done
	echo "$wf $s"
	[[ $s == *success ]] || stop "$wf failed: gh run view -R $REPO $id --log-failed"
done

# 2. Tag (falls back to the API when git push hits a GitHub 5xx).
git tag -a "$T" -m "$T" "$SHA" || stop "local tag"
ok=0
for _ in 1 2 3 4 5; do git push -q origin "$T" 2>/dev/null && { ok=1; break; }; sleep 30; done
[ $ok = 1 ] || gh api "repos/$REPO/git/refs" -f "ref=refs/tags/$T" -f "sha=$SHA" >/dev/null || stop "tag push"
git ls-remote --exit-code origin "refs/tags/$T" >/dev/null || stop "tag not on the remote"

# 3. Images.
ok=0
for _ in $(seq 1 10); do gh workflow run -R "$REPO" images.yml --ref "$T" 2>/dev/null && { ok=1; break; }; sleep 60; done
[ $ok = 1 ] || stop "images dispatch"
id=""
for _ in $(seq 1 20); do
	sleep 15
	id=$(gh run list -R "$REPO" --workflow images.yml --limit 5 --json databaseId,headBranch -q "[.[]|select(.headBranch==\"$T\")][0].databaseId")
	[ -n "$id" ] && break
done
[ -n "$id" ] || stop "no images run"
until s=$(gh run view -R "$REPO" "$id" --json status,conclusion -q '.status+" "+.conclusion' 2>/dev/null) && [[ $s == completed* ]]; do sleep 30; done
echo "images $s"
[[ $s == *success ]] || stop "image build: gh run view -R $REPO $id --log-failed"

# 4. Pullable with no registry login.
anon=$(mktemp -d) && echo '{}' >"$anon/config.json"
owner=${REPO%%/*}
# The images of the release: the chat, the document service (ADR 0103) and the sandbox
# manager (ADR 0115), and the hosted galopin cloud environments run (ADR 0130).
# A package's first push is private on GitHub: its visibility is the owner's to
# set once, and this step is what notices when it has not been.
for image in cerea cerea-documents cerea-sandbox cerea-sandbox-python galopin-hosted; do
	DOCKER_CONFIG=$anon docker buildx imagetools inspect "ghcr.io/${owner,,}/$image:$V" >/dev/null ||
		stop "$image:$V not pullable anonymously"
done
# galopin is multi-arch: the manifest list must carry both platforms (Apple-silicon Macs
# run it natively).
for image in galopin; do
	out=$(DOCKER_CONFIG=$anon docker buildx imagetools inspect "ghcr.io/${owner,,}/$image:$V") ||
		stop "$image:$V not pullable anonymously"
	for plat in linux/amd64 linux/arm64; do
		grep -Eq "Platform: +$plat\$" <<<"$out" || stop "$image:$V has no $plat image"
	done
done
rm -rf "$anon"
echo "anonymous pull OK"

# 5. Fresh-kit test.
# The full log is kept, not a temp file: it is the only record of what the
# check seeded and saw, and a release is verified from it afterwards.
logdir=${CEREA_RELEASE_LOG_DIR:-$HOME/.cache/cerea-release}
mkdir -p "$logdir" || stop "cannot create $logdir"
log="$logdir/$T-fresh-kit.log"
scripts/release/fresh-kit-check.sh "$T" >"$log" 2>&1
grep -qx E2E_OK "$log" || { tail -30 "$log"; stop "fresh-kit test (full log: $log)"; }
grep -E "^(chat|gateway|documents|seeded) " "$log"
echo E2E_OK
echo "fresh-kit log: $log"

# 5b. The upgrade check: the oldest supported release upgrades to this one with its data intact.
# It runs after the images exist (it pulls them) and before `stable` moves, so a failure here
# stops the release before anyone is pointed at it. The floor is the one kit/README.md names.
if [ "$SKIP_UPGRADE_CHECK" != 1 ]; then
	floor=$(git show "$SHA:kit/README.md" | sed -n 's/.*Upgrades are supported from \(v[0-9][0-9.]*\) or later.*/\1/p' | head -1)
	[[ $floor =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || stop "kit/README.md names no oldest supported version"
	ulog="$logdir/$T-upgrade-check.log"
	scripts/release/upgrade-check.sh "$floor" "$T" >"$ulog" 2>&1
	grep -q "^UPGRADE_OK " "$ulog" || { tail -30 "$ulog"; stop "upgrade check $floor -> $T (full log: $ulog)"; }
	grep -E "^(UPGRADE_OK|verified)" "$ulog"
	echo "upgrade-check log: $ulog"
fi

# 6. stable, then the GitHub release from the changelog entry.
gh api -X PATCH "repos/$REPO/git/refs/heads/stable" -f "sha=$SHA" >/dev/null || stop "stable"
[ "$(git ls-remote origin refs/heads/stable | cut -c1-40)" = "$SHA" ] || stop "stable not moved"
echo "stable -> $T"
notes=$(mktemp)
git show "$SHA:kit/CHANGELOG.md" | awk -v t="## $T " 'index($0,t)==1{f=1;next} /^## v/{f=0} f' >"$notes"
gh release create -R "$REPO" "$T" --title "$T" --notes-file "$notes" --verify-tag || stop "GitHub release"
rm -f "$notes"
echo "released $T"

# 6b. The public API's OpenAPI file (ADR 0169). Already published, so a failure is a warning.
if ! scripts/release/api-assets.sh "$T"; then
	echo "!!!!!! WARNING: the OpenAPI file was NOT attached to $T."
	echo "!!!!!! Fix the cause above, then run: scripts/release/api-assets.sh $T"
fi

# 7. The desktop app's preview builds. The release is already published, so a failure here is a
# warning, never a failed release: rerun the script alone.
if scripts/release/desktop-assets.sh "$T"; then
	echo "desktop preview: attached"
else
	echo "!!!!!! WARNING: the Cerea release $T is published, but the desktop preview builds were NOT attached."
	echo "!!!!!! Fix the cause above, then run: scripts/release/desktop-assets.sh $T"
	echo "desktop preview: NOT attached (rerun scripts/release/desktop-assets.sh $T)"
fi
