#!/bin/bash
# Local Cerea trial: Cerea, Pystino, MongoDB and one local model, for one user,
# without Docker. A throwaway, not a product. See README.md.
#
#   bash cerea-trial.sh start | open | status | logs | stop | remove
#
# Everything lives in one folder (default ~/cerea-local-trial). Written for the
# bash 3.2 that macOS ships.
set -euo pipefail
umask 077

CEREA_TAG=v0.96.0
CEREA_COMMIT=7619e0e71f7a8e1cf8019c967dfdde28f17f9187
PYSTINO_TAG=v0.46.1
PYSTINO_COMMIT=d1570365e77e1adc3abbae54ad5b14b82d4d0de1
NODE_VERSION=24.22.2
UV_VERSION=0.11.32
MONGO_VERSION=8.0.16
LLAMA_BUILD=b13368

CHAT_PORT=47310
GATEWAY_PORT=47311
MODEL_PORT=47312
SIGNIN_PORT=47313

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="${CEREA_TRIAL_DIR:-${HOME:?}/cerea-local-trial}"
MARKER="$DIR/.cerea-local-trial"
RUN="$DIR/run"
LOGS="$DIR/logs"
DATA="$DIR/data"
TOOLS="$DIR/tools"

say() { printf '%s\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

case "$DIR" in
/*/*) ;;
*) die "the trial's folder must be a full path below another folder, not $DIR" ;;
esac
[ "${#RUN}" -lt 85 ] || die "the path $DIR is too long for the database's socket."

# Programs run with the trial's own home folder and none of your settings.
CLEAN=(env -i HOME="$DIR/home" TMPDIR="$DIR/tmp" LANG=en_US.UTF-8
	PATH="$TOOLS/node/bin:$TOOLS/uv:/usr/bin:/bin:/usr/sbin:/sbin")
for name in HTTPS_PROXY SSL_CERT_FILE NODE_EXTRA_CA_CERTS; do
	[ -z "${!name:-}" ] || CLEAN+=("$name=${!name}")
done

# --- this computer -----------------------------------------------------------

detect() {
	local machine
	machine="$(uname -s)-$(uname -m)"
	# A terminal under Rosetta says x86_64 on Apple silicon.
	[ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" != 1 ] || machine=Darwin-arm64
	case "$machine" in
	Darwin-arm64)
		NODE_FILE=node-v$NODE_VERSION-darwin-arm64.tar.gz
		NODE_SHA=aa9549349e47dffaa42dcf95d6e06ade8c4bdafc980979883b88767670df385a
		UV_FILE=uv-aarch64-apple-darwin.tar.gz
		UV_SHA=ed336d0ba49db8ef89b2b41fffa372ce63bd032f22a56f001c265891aec32829
		MONGO_FILE=osx/mongodb-macos-arm64-$MONGO_VERSION.tgz
		MONGO_SHA=c2e51c6f24ec7e251816bdc7121fdbb3278490ba3709258817aa9d62baa7c660
		LLAMA_FILE=llama-$LLAMA_BUILD-bin-macos-arm64.tar.gz
		LLAMA_SHA=615d610946ca893197d29d6fe4fced29db4a65aafc06c6883617902cdf8b066c
		RAM_GB=$(($(sysctl -n hw.memsize) / 1073741824))
		;;
	Linux-x86_64) # only so that the script can be tested on Ubuntu 24.04
		NODE_FILE=node-v$NODE_VERSION-linux-x64.tar.gz
		NODE_SHA=361718c444e49af2ca5a110c83ba6a8901143f23ab285ebbef0341f391f482a9
		UV_FILE=uv-x86_64-unknown-linux-gnu.tar.gz
		UV_SHA=aab924fd522efd06f1c5f3b93a243864fc453132c94b2dc49f1371b528a4b967
		MONGO_FILE=linux/mongodb-linux-x86_64-ubuntu2404-$MONGO_VERSION.tgz
		MONGO_SHA=7d67c164da52d31ec144778b40ec9ab6bdaa0c250be020b44dacdcf91a7de3c0
		LLAMA_FILE=llama-$LLAMA_BUILD-bin-ubuntu-x64.tar.gz
		LLAMA_SHA=20bc773e5520fd593df1cd7f51d9845f4b7e565296fbda940db739727358ba83
		RAM_GB=$(($(awk '/MemTotal/{print $2}' /proc/meminfo) / 1048576))
		;;
	*) die "this trial needs a Mac with Apple silicon." ;;
	esac
}

# The model: small, medium, large, or the path of a .gguf file you already have.
# With no choice, it follows the computer's memory. A choice is remembered.
choose_model() {
	local want="${1:-}"
	[ -n "$want" ] || want="$(cat "$DATA/model-choice" 2>/dev/null || true)"
	if [ -z "$want" ]; then
		if [ "$RAM_GB" -ge 32 ]; then want=large; elif [ "$RAM_GB" -ge 24 ]; then want=medium; else want=small; fi
	fi
	MODEL_URL=""
	MODEL_SHA=""
	MODEL_SIZE=""
	CONTEXT=32768
	case "$want" in
	tiny) # for testing the script itself
		MODEL_NAME="Gemma 4 E2B"
		MODEL_SIZE="2.6 GB"
		MODEL_URL=unsloth/gemma-4-E2B-it-qat-GGUF/resolve/66a399f68ddd113b06dff02fca9523e55465d11d/gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf
		MODEL_SHA=e531007218dfab990486a5de7676a6932d6ea8dea233d1f698d7c21cf8a16889
		;;
	small)
		MODEL_NAME="Gemma 4 E4B"
		MODEL_SIZE="4.2 GB"
		MODEL_URL=unsloth/gemma-4-E4B-it-qat-GGUF/resolve/8c5a9e4fd5482e2be20fe0bf013b4c262a8f4265/gemma-4-E4B-it-qat-UD-Q4_K_XL.gguf
		MODEL_SHA=df0fd4ee07072c607c29a0a1cb4f98918426cca12f45a2776bdd6ee6d09a4de3
		;;
	medium)
		MODEL_NAME="Gemma 4 12B"
		MODEL_SIZE="6.7 GB"
		MODEL_URL=unsloth/gemma-4-12B-it-qat-GGUF/resolve/980b060c40a8539ac159e0501a3e0f66a6365af3/gemma-4-12B-it-qat-UD-Q4_K_XL.gguf
		MODEL_SHA=90fd44e29e0d7cffeb0fd00dc73cfdab9ed0b0e95306ecf7821ea634c940c370
		;;
	large)
		MODEL_NAME="Gemma 4 26B"
		MODEL_SIZE="14.3 GB"
		CONTEXT=65536
		MODEL_URL=unsloth/gemma-4-26B-A4B-it-qat-GGUF/resolve/7b92b5b28818151e8669af2e45e88d6086f490dd/gemma-4-26B-A4B-it-qat-UD-Q4_K_XL.gguf
		MODEL_SHA=a7c5bc715f5ff8e99a3e8901ce7d2b42b402c669bf24f7c5250747633d0f5891
		;;
	*.gguf)
		[ -f "$want" ] || die "there is no file at $want"
		want="$(cd "$(dirname "$want")" && pwd)/$(basename "$want")"
		MODEL_NAME="$(basename "$want" .gguf)"
		;;
	*) die "unknown model '$want': use small, medium, large or the path of a .gguf file" ;;
	esac
	MODEL_CHOICE="$want"
	if [ -n "$MODEL_URL" ]; then MODEL_FILE="$DATA/models/$(basename "$MODEL_URL")"; else MODEL_FILE="$want"; fi
	CONTEXT="${CEREA_TRIAL_CONTEXT:-$CONTEXT}"
}

# --- downloads ---------------------------------------------------------------

sha_of() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | awk '{print $1}'; }

# fetch <url> <file> <sha256, or empty when the publisher gives none>
fetch() {
	[ -f "$2" ] && return 0
	mkdir -p "$(dirname "$2")"
	# GitHub's source archives (no checksum) cannot be resumed; everything else can.
	local resume="-C -"
	[ -n "$3" ] || { resume=""; rm -f "${2:?}.part"; }
	# shellcheck disable=SC2086
	curl -fL --retry 3 --progress-bar $resume -o "$2.part" "$1" || die "could not download $1"
	if [ -n "$3" ] && [ "$(sha_of "$2.part")" != "$3" ]; then
		mv "$2.part" "$2.bad"
		die "the download of $1 does not match its checksum. Run start again to download it afresh."
	fi
	mv "$2.part" "$2"
}

# unpack <archive> <folder>: whole or not at all, through a new temporary folder
unpack() {
	[ -d "$2" ] && return 0
	local part
	part="$(mktemp -d "$DIR/tmp/unpack.XXXXXX")"
	tar xzf "$1" -C "$part" --strip-components=1
	mv "$part" "$2"
}

install() {
	local dl="$DIR/downloads"
	mkdir -p "$DIR/home" "$DIR/tmp" "$RUN" "$LOGS" "$DATA/mongo" "$TOOLS"
	chmod 700 "$DIR" "$RUN" "$DATA"

	say "Programs"
	fetch "https://nodejs.org/dist/v$NODE_VERSION/$NODE_FILE" "$dl/$NODE_FILE" "$NODE_SHA"
	unpack "$dl/$NODE_FILE" "$TOOLS/node"
	fetch "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/$UV_FILE" "$dl/$UV_FILE" "$UV_SHA"
	unpack "$dl/$UV_FILE" "$TOOLS/uv"
	fetch "https://fastdl.mongodb.org/$MONGO_FILE" "$dl/$(basename "$MONGO_FILE")" "$MONGO_SHA"
	unpack "$dl/$(basename "$MONGO_FILE")" "$TOOLS/mongo"
	fetch "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_BUILD/$LLAMA_FILE" "$dl/$LLAMA_FILE" "$LLAMA_SHA"
	unpack "$dl/$LLAMA_FILE" "$TOOLS/llama"

	# GitHub gives no checksum for these; the address names the exact commit.
	fetch "https://github.com/paoloviviani/Cerea/archive/$CEREA_COMMIT.tar.gz" "$dl/cerea-$CEREA_TAG.tar.gz" ""
	unpack "$dl/cerea-$CEREA_TAG.tar.gz" "$DIR/cerea"
	fetch "https://github.com/paoloviviani/Pystino/archive/$PYSTINO_COMMIT.tar.gz" "$dl/pystino-$PYSTINO_TAG.tar.gz" ""
	unpack "$dl/pystino-$PYSTINO_TAG.tar.gz" "$DIR/pystino"

	if [ ! -f "$DIR/pystino/.ready" ]; then
		say "Pystino $PYSTINO_TAG (about a minute)"
		(cd "$DIR/pystino" && "${CLEAN[@]}" UV_PYTHON_PREFERENCE=only-managed "$TOOLS/uv/uv" sync --frozen --no-dev &&
			# Pystino has this for its tests only; the version is the one it locks.
			"${CLEAN[@]}" "$TOOLS/uv/uv" pip install --python .venv/bin/python aiosqlite==0.22.1) \
			>"$LOGS/install-pystino.log" 2>&1 || die "Pystino did not install: see $LOGS/install-pystino.log"
		touch "$DIR/pystino/.ready"
	fi
	if [ ! -f "$DIR/cerea/.ready" ]; then
		say "Cerea $CEREA_TAG (several minutes, needs about 6 GB of free memory)"
		(cd "$DIR/cerea" &&
			"${CLEAN[@]}" HUSKY=0 MONGOMS_DISABLE_POSTINSTALL=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
				"$TOOLS/node/bin/npm" ci --no-audit --no-fund &&
			"${CLEAN[@]}" NODE_OPTIONS=--max-old-space-size=6144 PUBLIC_COMMIT_SHA=$CEREA_COMMIT \
				"$TOOLS/node/bin/npm" run build) \
			>"$LOGS/install-cerea.log" 2>&1 || die "Cerea did not install: see $LOGS/install-cerea.log"
		touch "$DIR/cerea/.ready"
	fi
	if [ -n "$MODEL_URL" ]; then
		say "Model: $MODEL_NAME ($MODEL_SIZE)"
		fetch "https://huggingface.co/$MODEL_URL" "$MODEL_FILE" "$MODEL_SHA"
	fi
	printf '%s\n' "$MODEL_CHOICE" >"$DATA/model-choice"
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
		console.log(`GATEWAY_SECRET_KEY=${key()}\nGATEWAY_SESSION_SECRET=${key()}\nLLAMA_API_KEY=${key()}`);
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
	for name in mongo model pystino chat signin; do pid_of "$name" >/dev/null || return 1; done
}

start() {
	detect
	if [ -e "$DIR" ] && [ ! -f "$MARKER" ]; then die "$DIR exists and was not made by this trial. Move it, or set CEREA_TRIAL_DIR."; fi
	if running; then
		[ -z "${1:-}" ] || say "Already running. To change the model, stop first."
		open_page
		return
	fi
	choose_model "${1:-}"
	mkdir -p "$DIR" && touch "$MARKER"
	lock
	trap give_up EXIT
	trap 'exit 130' INT
	trap 'exit 143' TERM HUP
	stop_all
	local port
	for port in $CHAT_PORT $GATEWAY_PORT $MODEL_PORT $SIGNIN_PORT; do
		port_free "$port" || die "port $port is used by another program."
	done
	install
	make_secrets
	# A Mac terminal allows 256 open files; MongoDB needs more.
	ulimit -n 10240 2>/dev/null || ulimit -n "$(ulimit -Hn)" 2>/dev/null || true
	rm -f "${RUN:?}/mongo.sock" "${RUN:?}/mongodb-27017.sock"

	say "Starting"
	launch mongo "$DIR" "$TOOLS/mongo/bin/mongod" --dbpath "$DATA/mongo" --wiredTigerCacheSizeGB 0.25 \
		--unixSocketPrefix "$RUN" --bind_ip "$RUN/mongo.sock"
	wait_for mongo 60 test -S "$RUN/mongo.sock"

	launch model "$DIR" "${CLEAN[@]}" "${WITH_SECRETS[@]}" "$TOOLS/llama/llama-server" -m "$MODEL_FILE" \
		--alias local-model --host 127.0.0.1 --port $MODEL_PORT -c "$CONTEXT" -np 1 --jinja --offline --no-ui
	wait_for model 600 answers "http://127.0.0.1:$MODEL_PORT/health"

	local gw
	gw=("${CLEAN[@]}" GATEWAY_DATABASE_URL="sqlite+aiosqlite:///$DATA/pystino.db" GATEWAY_VALKEY_URL=
		TRIAL_MODEL_URL="http://127.0.0.1:$MODEL_PORT/v1"
		TRIAL_MODEL_NAME="$MODEL_NAME" TRIAL_CONTEXT="$CONTEXT" TRIAL_KEY_FILE="$DATA/pystino-key"
		"${WITH_SECRETS[@]}" "$DIR/pystino/.venv/bin/python")
	(cd "$DIR/pystino" && "${gw[@]}" -m alembic -c apps/gateway/alembic.ini upgrade head &&
		"${gw[@]}" "$SRC/setup-pystino.py") >"$LOGS/setup-pystino.log" 2>&1 ||
		die "Pystino's database was not set up: see $LOGS/setup-pystino.log"
	launch pystino "$DIR/pystino" "${gw[@]}" -m uvicorn gateway.main:app --host 127.0.0.1 --port $GATEWAY_PORT \
		--timeout-graceful-shutdown 10
	wait_for pystino 60 answers "http://127.0.0.1:$GATEWAY_PORT/readyz"

	local mongo_url
	mongo_url="mongodb://$("$TOOLS/node/bin/node" -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$RUN/mongo.sock")/?directConnection=true"
	# USE_USER_TOKEN with a sign-in address that leads nowhere: every request must
	# carry the session of the one local user, which sign-in.mjs creates. Cerea's own
	# defaults come from its .env file; what is set here wins over them.
	launch chat "$DIR/cerea" "${CLEAN[@]}" MONGODB_URL="$mongo_url" MONGODB_DB_NAME=cerea \
		OPENAI_BASE_URL="http://127.0.0.1:$GATEWAY_PORT/v1" OPENAI_API_KEY= USE_USER_TOKEN=true \
		OPENID_CLIENT_ID=local-trial OPENID_PROVIDER_URL=http://127.0.0.1:9 \
		COOKIE_NAME=cerea-local-trial COOKIE_SECURE=false COOKIE_SAMESITE=lax \
		CHAT_MEMORY_ENABLED=true PUBLIC_ORIGIN="http://127.0.0.1:$CHAT_PORT" NODE_ENV=production PUBLIC_VERSION="${CEREA_TAG#v}" \
		SHUTDOWN_TIMEOUT=5 HOST=127.0.0.1 PORT=$CHAT_PORT "$TOOLS/node/bin/node" --env-file=.env "$DIR/cerea/server.js"
	wait_for chat 90 answers "http://127.0.0.1:$CHAT_PORT/healthcheck"

	launch signin "$DIR/cerea" "${CLEAN[@]}" TRIAL_MONGO_URL="$mongo_url" TRIAL_KEY_FILE="$DATA/pystino-key" \
		TRIAL_GATEWAY="http://127.0.0.1:$GATEWAY_PORT" TRIAL_CHAT="http://127.0.0.1:$CHAT_PORT" \
		TRIAL_PORT=$SIGNIN_PORT TRIAL_SECRET_FILE="$RUN/signin-secret" \
		"$TOOLS/node/bin/node" "$SRC/sign-in.mjs" "$DIR/cerea/"
	wait_for signin 30 answers "http://127.0.0.1:$SIGNIN_PORT/"
	trap - EXIT INT TERM HUP
	unlock
	say "Ready: $MODEL_NAME, $CONTEXT tokens of context."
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
	for name in signin chat pystino model mongo; do
		if pid="$(pid_of "$name")"; then
			kill "$pid" 2>/dev/null || true
			left=60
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
	for name in mongo model pystino chat signin; do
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
	say "This deletes the trial in $DIR: its programs, the model it downloaded and every chat made in it."
	if [ "${1:-}" != --yes ]; then
		printf 'Type yes to delete it: '
		local answer
		read -r answer
		[ "$answer" = yes ] || die "nothing was deleted."
	fi
	stop_all
	local part
	for part in home tmp run logs data tools downloads cerea pystino .starting; do
		rm -rf "${DIR:?}/${part:?}"
	done
	rm -f "${MARKER:?}"
	rmdir "$DIR" 2>/dev/null || die "the trial is deleted, but $DIR holds other files, which were kept."
	say "Removed. You can delete the folder with this script too."
}

case "${1:-}" in
start) start "${2:-}" ;;
open) open_page ;;
status) status ;;
logs) tail -n 40 "$LOGS"/*.log ;;
stop) no_other_start; stop_all; say "Stopped. Your chats are kept." ;;
remove) remove "${2:-}" ;;
*) say "Use: bash cerea-trial.sh start [small|medium|large|file.gguf] | open | status | logs | stop | remove"; exit 2 ;;
esac
