#!/usr/bin/env bash
# upgrade-check.sh FROM TO: an operator's upgrade, end to end, on a scratch stack.
#
#   scripts/release/upgrade-check.sh v0.80.0 v0.88.0
#
# Installs the deploy kit at FROM exactly as an operator would (get-kit.sh from GitHub), configures it
# and starts it, signs a throwaway user in and seeds data through the chat's own API (a chat with a
# few messages and an attached file, a knowledge base with a file, a project with a chat), then
# upgrades to TO the way kit/README.md says (`get-kit.sh --upgrade`, `./configure --check`,
# `docker compose pull`, `up -d --wait`), and checks that the user still signs in and every seeded
# object is still there and readable. Where TO switches on the person-key re-key, it also waits for
# the migration record to say `done` with nothing left over. Prints `UPGRADE_OK FROM -> TO`.
#
# TO is a release tag (its images are pulled, with no registry login) or any other ref of the
# repository, such as `main`: then the images are built locally with kit/dev/build.sh (slow).
# FROM must be a release tag; the oldest supported one is kit/README.md "Upgrading".
#
# The stack lives in its own compose project, `upgchk-<pid>`, on ports 38080 / 38443 / 38000
# (UPGCHK_HTTP_PORT, UPGCHK_HTTPS_PORT, UPGCHK_GATEWAY_PORT), clear of the live stack and of
# release.sh's fresh-kit test. Teardown removes only that project and its volumes, and the images
# FROM pulled that TO does not use (docker refuses to remove one a container uses; KEEP_IMAGES=1
# keeps them). KEEP=1 leaves the stack and the scratch directory for inspection.
#
# Needs: docker with compose, git, curl, python3, uv, and the three ports free.
# Env: CEREA_REPO (owner/name, default paoloviviani/Cerea), TMPDIR for the scratch directory.
set -euo pipefail
FROM=${1:?usage: upgrade-check.sh FROM TO}
TO=${2:?usage: upgrade-check.sh FROM TO}
REPO=${CEREA_REPO:-paoloviviani/Cerea}
HERE=$(cd "$(dirname "$0")" && pwd)
SCRATCH=$(mktemp -d "${TMPDIR:-/tmp}/cerea-upgrade-check.XXXXXX")
PROJECT=upgchk-$$ # never `cerea`: teardown only ever targets this project
case $PROJECT in upgchk-[0-9]*) ;; *) echo "bad project name $PROJECT" >&2; exit 1 ;; esac
HTTP_PORT=${UPGCHK_HTTP_PORT:-38080}
HTTPS_PORT=${UPGCHK_HTTPS_PORT:-38443}
GATEWAY_PORT=${UPGCHK_GATEWAY_PORT:-38000}
STUB_PORT=${UPGCHK_STUB_PORT:-38900}
KIT=$SCRATCH/checkout/kit
STUB_PID=
FROM_IMAGES=
UPGRADED=0
t0=$SECONDS
phase() { printf '== %s (%ss)\n' "$*" "$((SECONDS - t0))"; }

cleanup() {
	[ -z "$STUB_PID" ] || kill "$STUB_PID" 2>/dev/null || true
	if [ "${KEEP:-0}" = 1 ]; then echo "kept: project $PROJECT, $KIT"; return; fi
	if [ -d "$KIT" ]; then
		(cd "$KIT" && docker compose -p "$PROJECT" down -v >/dev/null 2>&1) || true
		if [ -n "$FROM_IMAGES" ] && [ "${KEEP_IMAGES:-0}" != 1 ]; then
			to_images=
			[ "$UPGRADED" != 1 ] || to_images=$(cd "$KIT" && docker compose -p "$PROJECT" config --images 2>/dev/null || true)
			for image in $FROM_IMAGES; do
				grep -qxF "$image" <<<"$to_images" || docker rmi "$image" >/dev/null 2>&1 || true
			done
		fi
	fi
	rm -rf "$SCRATCH"
}
trap cleanup EXIT

[[ $FROM =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "FROM must be a release tag vX.Y.Z" >&2; exit 2; }
for port in "$HTTP_PORT" "$HTTPS_PORT" "$GATEWAY_PORT" "$STUB_PORT"; do
	if ss -ltnH "sport = :$port" | grep -q .; then echo "port $port is in use" >&2; exit 1; fi
done

# --- install FROM, as an operator would -------------------------------------------------------
phase "install $FROM"
curl -fsSL "https://raw.githubusercontent.com/$REPO/$FROM/kit/get-kit.sh" |
	sh -s -- --version "$FROM" --dir "$SCRATCH/checkout" >"$SCRATCH/get-kit.log" 2>&1 ||
	{ cat "$SCRATCH/get-kit.log"; exit 1; }
cd "$KIT"
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
origin="https://${IP:-127.0.0.1}:$HTTPS_PORT"
flags=(--non-interactive --origin "$origin" --http-port "$HTTP_PORT" --https-port "$HTTPS_PORT"
	--admin-email admin@example.org --preset homelab --tls internal --idp authelia --project "$PROJECT")
# Flags of later releases; an older configure does not know them.
for optional in --agents --terminal; do
	grep -q -- "$optional" configure && flags+=("$optional")
done
./configure "${flags[@]}" >"$SCRATCH/configure.log" 2>&1 || { cat "$SCRATCH/configure.log"; exit 1; }
echo "GATEWAY_PORT='$GATEWAY_PORT'" >>.env
mkdir -p "$SCRATCH/anon-docker" && echo '{}' >"$SCRATCH/anon-docker/config.json"
FROM_IMAGES=$(docker compose config --images)

phase "pull and start $FROM"
DOCKER_CONFIG=$SCRATCH/anon-docker docker compose pull -q
docker compose up -d --wait >"$SCRATCH/up.log" 2>&1 || { tail -30 "$SCRATCH/up.log"; exit 1; }

# --- a stand-in model upstream, a model, an embedder and a user ---------------------------------
python3 "$HERE/upgrade_stub.py" "$STUB_PORT" &
STUB_PID=$!
BRIDGE=$(docker network inspect "${PROJECT}_default" -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)
BRIDGE=${BRIDGE:-172.17.0.1}
docker compose exec -T gateway python - "http://$BRIDGE:$STUB_PORT/v1" <<'PY'
import asyncio, sys, uuid
from gateway.config import get_settings
from gateway.db import create_engine, create_session_factory
from gateway.models import ModelDef, ModelKind, Provider
async def main():
    engine = create_engine(get_settings())
    async with create_session_factory(engine)() as s:
        p = Provider(id=uuid.uuid4(), name='upgchk', base_url=sys.argv[1],
                     api_key_encrypted='', api_key_hint='', plugin='generic')
        s.add(p)
        await s.flush()
        for name, upstream, kind in (('upgchk/chat', 'upgchk-chat', ModelKind.CHAT),
                                     ('upgchk/embed', 'upgchk-embed', ModelKind.EMBEDDING)):
            s.add(ModelDef(id=uuid.uuid4(), name=name, upstream_model=upstream, provider_id=p.id,
                           kind=kind, is_active=True, is_public=True, display_name=name))
        await s.commit()
    await engine.dispose()
asyncio.run(main())
print('seeded upgchk/chat and upgchk/embed')
PY
# The chat reads its model catalogue at boot.
docker compose restart chat >/dev/null 2>&1
docker compose up -d --wait chat >/dev/null 2>&1
USER_NAME=upgchk-$(date -u +%y%m%d%H%M)
PW=$(docker compose exec -T gateway python -c "
from pathlib import Path
from gateway.directory.authelia_users import UsersFile
_, pw = UsersFile(Path('/authelia/users_database.yml')).create('$USER_NAME', '$USER_NAME@example.org', 'Upgrade check')
print(pw)")
export LOGIN_USER=$USER_NAME LOGIN_EMAIL=$USER_NAME@example.org EXPECT_ADMIN=false
signin() { uv run --quiet --with httpx python "$HERE/signin_check.py" "$KIT" "$PW" --chat; }

phase "sign in and seed on $FROM"
AFTER_SIGNIN=$HERE/upgrade_seed.py SEED_MODE=seed SEED_STATE=$SCRATCH/seed.json signin >"$SCRATCH/seed.log" 2>&1 ||
	{ tail -40 "$SCRATCH/seed.log"; exit 1; }
grep -E '^(seeded|SEED)' "$SCRATCH/seed.log" || true

# --- upgrade to TO, as kit/README.md says ---------------------------------------------------------
phase "upgrade to $TO"
if [[ $TO =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	curl -fsSL "https://raw.githubusercontent.com/$REPO/$TO/kit/get-kit.sh" | sh -s -- --upgrade --version "$TO" --dir "$SCRATCH/checkout" >"$SCRATCH/upgrade.log" 2>&1 ||
		{ cat "$SCRATCH/upgrade.log"; exit 1; }
else
	sh "$KIT/get-kit.sh" --upgrade --version "$TO" --dir "$SCRATCH/checkout" >"$SCRATCH/upgrade.log" 2>&1 ||
		{ cat "$SCRATCH/upgrade.log"; exit 1; }
fi
UPGRADED=1
./configure --check >"$SCRATCH/check.log" 2>&1 || { cat "$SCRATCH/check.log"; exit 1; }
if [[ $TO =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	DOCKER_CONFIG=$SCRATCH/anon-docker docker compose pull -q
else
	phase "build $TO's images locally"
	./dev/build.sh --cerea-ref "$TO" >"$SCRATCH/build.log" 2>&1 || { tail -30 "$SCRATCH/build.log"; exit 1; }
fi
docker compose up -d --wait >"$SCRATCH/up2.log" 2>&1 || { tail -30 "$SCRATCH/up2.log"; exit 1; }
docker compose ps --format '{{.Service}} {{.Image}} {{.Status}}'
# The chat answers a moment after compose calls it up (it applies its own migrations at boot).
for _ in $(seq 1 60); do
	case $(curl -sk -o /dev/null -w '%{http_code}' "$origin/chat/login") in 302 | 303 | 307) break ;; esac
	sleep 2
done

verify() {
	RESIGNIN=true AFTER_SIGNIN=$HERE/upgrade_seed.py SEED_MODE=verify SEED_STATE=$SCRATCH/seed.json signin >"$SCRATCH/verify.log" 2>&1 ||
		{ tail -40 "$SCRATCH/verify.log"; exit 1; }
	grep -E '^(verified|SEED)' "$SCRATCH/verify.log" || true
}
phase "sign in and verify on $TO"
verify
# The person-key re-key (ADR 0161, docs/dev/person-key.md): where TO's code switches it on, it runs at
# boot while the chat serves. It must end `done` with nothing left over. The checkout is sparse and
# blob-filtered, so reading the switch fetches it: a failed read, or a switch this cannot parse, fails
# the check instead of skipping it. Only a TO without the file (before the re-key existed) has none.
switch_file=src/lib/server/identity/personKey.ts
rekey=absent
if [ -n "$(git -C "$SCRATCH/checkout" ls-tree --name-only HEAD "$switch_file")" ]; then
	switch_source=$(git -C "$SCRATCH/checkout" show "HEAD:$switch_file") ||
		{ echo "person-key re-key: cannot read $switch_file at $TO" >&2; exit 1; }
	rekey=$(sed -n 's/^export const PERSON_KEY_MIGRATION_ENABLED\(: boolean\)\{0,1\} = \(true\|false\);.*/\2/p' <<<"$switch_source")
	[ -n "$rekey" ] || { echo "person-key re-key: no PERSON_KEY_MIGRATION_ENABLED in $switch_file at $TO" >&2; exit 1; }
fi
echo "person-key re-key in $TO: $rekey"
if [ "$rekey" = true ]; then
	phase "wait for the person-key re-key"
	mongo_eval() {
		docker compose exec -T chat-mongo sh -c \
			'if command -v mongosh >/dev/null; then s=mongosh; else s=mongo; fi; exec "$s" chat-ui --quiet --eval "$1"' sh "$1"
	}
	record='db.personKeyMigration.findOne({ _id: "person-key-v1" })'
	for _ in $(seq 1 150); do
		[ "$(mongo_eval "print(($record || {}).state)")" != done ] || break
		sleep 2
	done
	result=$(mongo_eval "var r = $record || {}; print([r.state, r.mode, Object.keys(r.leftovers || {}).length,
		r.orphanMerges || 0, r.error ? 1 : 0, db.users.countDocuments({ personKeyPending: true }),
		db.conversations.countDocuments({ userId: { \$type: 'objectId' } })].join(' '))")
	# state, mode, targets with rows left, merges without a target, error, users pending, chats under an old key
	[ "$result" = "done gateway 0 0 0 0 0" ] || {
		echo "person-key re-key: expected 'done gateway 0 0 0 0 0', got '$result'" >&2
		mongo_eval "printjson($record)" >&2
		docker compose logs chat 2>&1 | grep -E 'person_key|MIGRATIONS' | tail -30 >&2
		exit 1
	}
	echo "verified: the person-key re-key is done, nothing left over"
	phase "sign in and verify again, after the re-key"
	verify
fi
phase "done"
echo "UPGRADE_OK $FROM -> $TO"
