#!/bin/bash
# Local Cerea trial: Cerea, Pystino and MongoDB for one user, without Docker, with
# a model you provide at an OpenAI-compatible address. A throwaway, not a product. See README.md.
#
#   bash cerea-trial.sh start | model | open | status | logs | stop | remove
#
# Everything lives in one folder (default ~/cerea-local-trial). Written for the
# bash 3.2 that macOS ships.
set -euo pipefail
umask 077

CEREA_TAG=v0.96.0
NODE_VERSION=24.22.2
PYTHON_VERSION=3.14.6+20260718
MONGO_VERSION=8.0.16

CHAT_PORT=47310
GATEWAY_PORT=47311
SIGNIN_PORT=47313

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="${CEREA_TRIAL_DIR:-${HOME:?}/cerea-local-trial}"
MARKER="$DIR/.cerea-local-trial"
RUN="$DIR/run"
LOGS="$DIR/logs"
DATA="$DIR/data"
TOOLS="$DIR/programs"
APP="$DIR/app"

say() { printf '%s\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

case "$DIR" in
/*/*) ;;
*) die "the trial's folder must be a full path below another folder, not $DIR" ;;
esac
[ "${#RUN}" -lt 85 ] || die "the path $DIR is too long for the database's socket."

# Programs run with the trial's own home folder and none of your settings.
CLEAN=(env -i PYTHONDONTWRITEBYTECODE=1 HOME="$DIR/home" TMPDIR="$DIR/tmp" LANG=en_US.UTF-8
	PATH="$TOOLS/node/bin:/usr/bin:/bin:/usr/sbin:/sbin")
CLEAN+=("NO_PROXY=127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}")
for name in HTTPS_PROXY SSL_CERT_FILE NODE_EXTRA_CA_CERTS; do
	[ -z "${!name:-}" ] || CLEAN+=("$name=${!name}")
done

# Python with Pystino's libraries and code.
PYSTINO=("${CLEAN[@]}" PYTHONPATH="$APP/pystino/site:$APP/pystino/apps/gateway/src" "$TOOLS/python/bin/python3")

# --- this computer -----------------------------------------------------------

detect() {
	local machine
	machine="$(uname -s)-$(uname -m)"
	# A terminal under Rosetta says x86_64 on Apple silicon.
	[ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" != 1 ] || machine=Darwin-arm64
	case "$machine" in
	Darwin-arm64)
		[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ] || die "MongoDB needs macOS 14 or later."
		NODE_FILE=node-v$NODE_VERSION-darwin-arm64.tar.gz
		NODE_SHA=aa9549349e47dffaa42dcf95d6e06ade8c4bdafc980979883b88767670df385a
		APP_FILE=app-darwin-arm64.tar.gz
		PYTHON_FILE=cpython-$PYTHON_VERSION-aarch64-apple-darwin-install_only_stripped.tar.gz
		PYTHON_SHA=5e8e0746cb0108d138f510cfbb28c4b031b9ed63bbbe3e43a34c77d4663c4fa1
		MONGO_FILE=osx/mongodb-macos-arm64-$MONGO_VERSION.tgz
		MONGO_SHA=c2e51c6f24ec7e251816bdc7121fdbb3278490ba3709258817aa9d62baa7c660
		;;
	Linux-x86_64) # only so that the script can be tested on Ubuntu 24.04
		NODE_FILE=node-v$NODE_VERSION-linux-x64.tar.gz
		NODE_SHA=361718c444e49af2ca5a110c83ba6a8901143f23ab285ebbef0341f391f482a9
		APP_FILE=app-linux-x64.tar.gz
		PYTHON_FILE=cpython-$PYTHON_VERSION-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz
		PYTHON_SHA=86bf107f65fc30b56f2b263b26797fcbb1661f5315910cdbf27f733eb8738b74
		MONGO_FILE=linux/mongodb-linux-x86_64-ubuntu2404-$MONGO_VERSION.tgz
		MONGO_SHA=7d67c164da52d31ec144778b40ec9ab6bdaa0c250be020b44dacdcf91a7de3c0
		;;
	*) die "this trial needs a Mac with Apple silicon." ;;
	esac
}

# --- downloads ---------------------------------------------------------------

sha_of() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | awk '{print $1}'; }

# program <name> <url> <sha256> <pattern of the files to keep>...
# Downloads an archive, checks it, keeps only the named files, and deletes the archive.
program() {
	[ "$(cat "$TOOLS/$1/.version" 2>/dev/null || true)" != "$3" ] || return 0
	local archive="$DIR/downloads/$1.tar.gz" part
	mkdir -p "$DIR/downloads"
	say "Downloading $1"
	curl -fL --retry 3 --progress-bar -o "$archive" "$2" || die "could not download $2"
	[ "$(sha_of "$archive")" = "$3" ] || die "the download of $2 does not match its checksum. Run start again."
	part="$(mktemp -d "$DIR/tmp/unpack.XXXXXX")"
	tar xzf "$archive" -C "$part" --strip-components=1
	mkdir "$part.kept"
	local keep
	for keep in "${@:4}"; do
		mkdir -p "$part.kept/$(dirname "$keep")"
		mv "$part/$keep" "$part.kept/$keep"
	done
	echo "$3" >"$part.kept/.version"
	rm -rf "${TOOLS:?}/${1:?}"
	mv "$part.kept" "$TOOLS/$1"
	rm -rf "${part:?}" "${archive:?}"
}

ask_model() {
	"${PYSTINO[@]}" "$SRC/choose-model.py" "$DATA/model.json" || exit 1
}

# The archive beside this script, by its checksum. It may be deleted once it is unpacked.
app_version() { [ ! -f "$SRC/$APP_FILE" ] || sha_of "$SRC/$APP_FILE"; }
app_is_old() {
	if [ ! -f "$SRC/$APP_FILE" ]; then
		[ ! -d "$APP" ] || return 1
		die "$APP_FILE is not beside this script. Unpack the whole zip again."
	fi
	[ "$(cat "$APP/.version" 2>/dev/null || true)" != "$(app_version)" ]
}

install() {
	mkdir -p "$DIR/home" "$DIR/tmp" "$RUN" "$LOGS" "$DATA/mongo" "$TOOLS"
	chmod 700 "$DIR" "$RUN" "$DATA"
	rm -rf "${DIR:?}/tmp/"unpack.*
	local old
	for old in cerea pystino tools downloads home/.cache home/.local; do # what the first version of this trial left
		rm -rf "${DIR:?}/${old:?}"
	done
	program node "https://nodejs.org/dist/v$NODE_VERSION/$NODE_FILE" "$NODE_SHA" bin/node LICENSE
	program python "https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_VERSION#*+}/$(printf %s "$PYTHON_FILE" | sed 's/+/%2B/')" \
		"$PYTHON_SHA" bin lib
	# Python's windows toolkit, editor and package installer, which nothing here uses.
	[ ! -d "$TOOLS/python/lib/python3.14/idlelib" ] || rm -rf "${TOOLS:?}"/python/lib/{tcl,tk,itcl,thread,libtcl,libtk}* "${TOOLS:?}"/python/lib/python3.14/{idlelib,tkinter,turtledemo,ensurepip,site-packages,test}
	program mongo "https://fastdl.mongodb.org/$MONGO_FILE" "$MONGO_SHA" bin/mongod LICENSE-Community.txt THIRD-PARTY-NOTICES
	if app_is_old; then
		say "Unpacking Cerea $CEREA_TAG and Pystino"
		local part
		part="$(mktemp -d "$DIR/tmp/unpack.XXXXXX")"
		tar xzf "$SRC/$APP_FILE" -C "$part" || die "could not unpack $APP_FILE."
		app_version >"$part/.version"
		rm -rf "${APP:?}"
		mv "$part" "$APP"
	fi
	[ -f "$DATA/model.json" ] || ask_model
	[ ! -d "$DATA/models" ] || say "Note: $DATA/models holds a model from the first version of this trial. Delete it if you don't use it."
}

# --- processes ---------------------------------------------------------------

# The recorded process, only while it is still the one this script started.
pid_of() {
	local pid
	pid="$(cat "$RUN/$1.pid" 2>/dev/null)" || return 1
	[ -n "$pid" ] || return 1
	case "$(ps -ww -p "$pid" -o command= 2>/dev/null)" in *"$DIR/"*) echo "$pid" ;; *) return 1 ;; esac
}

# launch <name> <working folder> <command...>
launch() {
	local name="$1" cwd="$2"
	shift 2
	(cd "$cwd" && exec nohup "$@" >"$LOGS/$name.log" 2>&1 </dev/null) &
	echo $! >"$RUN/$name.pid"
}

# wait_for <name> <seconds> <command...>
wait_for() {
	local name="$1" left="$2"
	shift 2
	while ! "$@" >/dev/null 2>&1; do
		sleep 1
		pid_of "$name" >/dev/null || die "$name stopped while starting: see $LOGS/$name.log"
		left=$((left - 1))
		[ "$left" -gt 0 ] || die "$name did not answer in time: see $LOGS/$name.log"
	done
}

answers() { curl -fsS --noproxy '*' -m 3 -o /dev/null "$@"; }
port_free() { ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# Settings that hold a secret go through this file, never through a command line.
make_secrets() {
	[ -f "$DATA/secrets" ] && return 0
	"$TOOLS/node/bin/node" -e '
		const key = () => require("crypto").randomBytes(32).toString("hex");
		console.log(`GATEWAY_SECRET_KEY=${key()}\nGATEWAY_SESSION_SECRET=${key()}`);
	' >"$DATA/secrets.part"
	mv "$DATA/secrets.part" "$DATA/secrets"
}
# shellcheck disable=SC2016
WITH_SECRETS=(/bin/bash -c 'set -a; . "$1"; shift; exec "$@"' cerea-trial "$DATA/secrets")

# One start at a time, and no stop or remove under it.
no_other_start() {
	local other
	other="$(cat "$DIR/.starting/pid" 2>/dev/null || true)"
	if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
		die "a start is still running (process $other). Wait for it, or press Ctrl-C in its window."
	fi
}
lock() {
	no_other_start
	mkdir -p "$DIR/.starting"
	echo $$ >"$DIR/.starting/pid"
}
unlock() { rm -rf "${DIR:?}/.starting"; }
give_up() {
	local code=$?
	trap - EXIT INT TERM HUP
	unlock
	stop_all
	exit "$code"
}

running() {
	local name
	for name in mongo pystino chat signin; do pid_of "$name" >/dev/null || return 1; done
}

start() {
	detect
	if [ -e "$DIR" ] && [ ! -f "$MARKER" ]; then die "$DIR exists and was not made by this trial. Move it, or set CEREA_TRIAL_DIR."; fi
	if ! app_is_old && running; then
		open_page
		return
	fi
	mkdir -p "$DIR" && touch "$MARKER"
	lock
	trap give_up EXIT
	trap 'exit 130' INT
	trap 'exit 143' TERM HUP
	stop_all
	local port
	for port in $CHAT_PORT $GATEWAY_PORT $SIGNIN_PORT; do
		port_free "$port" || die "port $port is used by another program."
	done
	install
	make_secrets
	# A Mac terminal allows 256 open files; MongoDB needs more.
	ulimit -n 10240 2>/dev/null || ulimit -n "$(ulimit -Hn)" 2>/dev/null || true
	rm -f "${RUN:?}/mongo.sock" "${RUN:?}/mongodb-27017.sock"

	say "Starting"
	launch mongo "$DIR" "$TOOLS/mongo/bin/mongod" --dbpath "$DATA/mongo" --wiredTigerCacheSizeGB 0.25 \
		--setParameter diagnosticDataCollectionDirectorySizeMB=20 --setParameter diagnosticDataCollectionFileSizeMB=2 \
		--wiredTigerEngineConfigString "log=(file_max=10MB,prealloc=false)" \
		--unixSocketPrefix "$RUN" --bind_ip "$RUN/mongo.sock"
	wait_for mongo 60 test -S "$RUN/mongo.sock"

	local gw
	gw=("${CLEAN[@]}" GATEWAY_DATABASE_URL="sqlite+aiosqlite:///$DATA/pystino.db" GATEWAY_VALKEY_URL=
		TRIAL_MODEL_FILE="$DATA/model.json" TRIAL_KEY_FILE="$DATA/pystino-key"
		PYTHONPATH="$APP/pystino/site:$APP/pystino/apps/gateway/src"
		"${WITH_SECRETS[@]}" "$TOOLS/python/bin/python3")
	(cd "$APP/pystino" && "${gw[@]}" -m alembic -c apps/gateway/alembic.ini upgrade head &&
		"${gw[@]}" "$SRC/setup-pystino.py") >"$LOGS/setup-pystino.log" 2>&1 ||
		die "Pystino's database was not set up: see $LOGS/setup-pystino.log"
	launch pystino "$APP/pystino" "${gw[@]}" -m uvicorn gateway.main:app --host 127.0.0.1 --port $GATEWAY_PORT \
		--timeout-graceful-shutdown 10
	wait_for pystino 60 answers "http://127.0.0.1:$GATEWAY_PORT/readyz"

	local mongo_url
	mongo_url="mongodb://$("$TOOLS/node/bin/node" -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$RUN/mongo.sock")/?directConnection=true"
	# USE_USER_TOKEN with a sign-in address that leads nowhere: every request must
	# carry the session of the one local user, which sign-in.mjs creates. Cerea's own
	# defaults come from its .env file; what is set here wins over them.
	launch chat "$APP/cerea" "${CLEAN[@]}" MONGODB_URL="$mongo_url" MONGODB_DB_NAME=cerea \
		OPENAI_BASE_URL="http://127.0.0.1:$GATEWAY_PORT/v1" OPENAI_API_KEY= USE_USER_TOKEN=true \
		OPENID_CLIENT_ID=local-trial OPENID_PROVIDER_URL=http://127.0.0.1:9 \
		COOKIE_NAME=cerea-local-trial COOKIE_SECURE=false COOKIE_SAMESITE=lax \
		CHAT_MEMORY_ENABLED=true PUBLIC_ORIGIN="http://127.0.0.1:$CHAT_PORT" NODE_ENV=production PUBLIC_VERSION="${CEREA_TAG#v}" \
		SHUTDOWN_TIMEOUT=5 HOST=127.0.0.1 PORT=$CHAT_PORT "$TOOLS/node/bin/node" --env-file=.env "$APP/cerea/server.js"
	wait_for chat 90 answers "http://127.0.0.1:$CHAT_PORT/healthcheck"

	launch signin "$APP/cerea" "${CLEAN[@]}" TRIAL_MONGO_URL="$mongo_url" TRIAL_KEY_FILE="$DATA/pystino-key" \
		TRIAL_GATEWAY="http://127.0.0.1:$GATEWAY_PORT" TRIAL_CHAT="http://127.0.0.1:$CHAT_PORT" \
		TRIAL_PORT=$SIGNIN_PORT TRIAL_SECRET_FILE="$RUN/signin-secret" \
		"$TOOLS/node/bin/node" "$SRC/sign-in.mjs" "$APP/cerea/"
	wait_for signin 30 answers "http://127.0.0.1:$SIGNIN_PORT/"
	trap - EXIT INT TERM HUP
	unlock
	say "Ready."
	open_page
}

open_page() {
	pid_of signin >/dev/null || die "the trial is not running. Start it first."
	local url
	url="http://127.0.0.1:$SIGNIN_PORT/$(cat "$RUN/signin-secret")"
	if [ -n "${CEREA_TRIAL_NO_OPEN:-}" ] || ! command -v open >/dev/null; then
		say "The address to open is in $RUN/signin-secret, after http://127.0.0.1:$SIGNIN_PORT/"
	else
		open "$url"
		say "Opened in your browser. To open it again: bash cerea-trial.sh open"
	fi
}

stop_all() {
	local name pid left
	# "model" is the model server that the first version of this trial started.
	for name in signin chat pystino model mongo; do
		if pid="$(pid_of "$name")"; then
			kill "$pid" 2>/dev/null || true
			# Cerea 0.96.0 can stay alive after it has closed everything, so it gets 10 seconds.
			left=60
			[ "$name" != chat ] || left=20
			while kill -0 "$pid" 2>/dev/null && [ $left -gt 0 ]; do sleep 0.5; left=$((left - 1)); done
			if kill -0 "$pid" 2>/dev/null; then
				# Killing these two while they write could damage what they store.
				case "$name" in mongo | pystino) die "$name is still closing (process $pid). Try again in a minute." ;; esac
				kill -9 "$pid" 2>/dev/null || true
			fi
			# Pystino's SQLite settings do not survive a crash or a power cut, so keep the last good copy.
			[ "$name" != pystino ] || cp "$DATA/pystino.db" "$DATA/pystino.db.last-stop"
		fi
		rm -f "${RUN:?}/${name:?}.pid"
	done
}

status() {
	local name pid
	for name in mongo pystino chat signin; do
		if pid="$(pid_of "$name")"; then
			say "$name: running, $(($(ps -o rss= -p "$pid") / 1024)) MB"
		else
			say "$name: stopped"
		fi
	done
	[ ! -d "$DIR" ] || say "Disk: $(du -sh "$DIR" | cut -f1) in $DIR"
}

# Deletes only what this script creates; the folder itself goes only if nothing else is in it.
remove() {
	[ -f "$MARKER" ] || die "there is no trial in $DIR."
	no_other_start
	say "This deletes the trial in $DIR: its programs, its settings and every chat made in it."
	if [ "${1:-}" != --yes ]; then
		printf 'Type yes to delete it: '
		local answer
		read -r answer
		[ "$answer" = yes ] || die "nothing was deleted."
	fi
	stop_all
	local part
	for part in home tmp run logs data programs app tools downloads cerea pystino .starting; do
		rm -rf "${DIR:?}/${part:?}"
	done
	rm -f "${MARKER:?}"
	rmdir "$DIR" 2>/dev/null || die "the trial is deleted, but $DIR holds other files, which were kept."
	say "Removed. You can delete the folder with this script too."
}

case "${1:-}" in
start)
	[ -z "${2:-}" ] || die "start takes no model any more: it asks for the address of your model server."
	start
	;;
model)
	[ -d "$APP" ] || die "run start first: it asks for the model."
	no_other_start
	ask_model
	if pid_of pystino >/dev/null; then say "To use it, run stop and then start."; fi
	;;
open) open_page ;;
status) status ;;
logs) tail -n 40 "$LOGS"/*.log ;;
stop) no_other_start; stop_all; say "Stopped. Your chats are kept." ;;
remove) remove "${2:-}" ;;
*) say "Use: bash cerea-trial.sh start | model | open | status | logs | stop | remove"; exit 2 ;;
esac
