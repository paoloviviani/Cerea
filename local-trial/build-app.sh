#!/bin/bash
# Makes app-<target>.tar.gz: Cerea and Pystino ready to run, with only what they load.
# Usage: build-app.sh <built Cerea folder> <Pystino folder> <uv> <darwin-arm64|linux-x64> <output folder>
set -euo pipefail
CEREA=$1 PYSTINO=$2 UV=$3 TARGET=$4 OUT=$5
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(mktemp -d)"/app
mkdir -p "$APP/cerea" "$APP/pystino/site" "$OUT"

# --- Cerea: the built server and pages, and the library files the server can load
cp -R "$CEREA/build" "$CEREA/server.js" "$CEREA/package.json" "$CEREA/.env" "$APP/cerea/"
node "$HERE/trace.mjs" "$CEREA" "$APP/../files" >"$OUT/trace.log"
grep -vE '^node_modules/(@img|@resvg/resvg-js-)' "$APP/../files" | tar cf - -C "$CEREA" -T - | tar xf - -C "$APP/cerea"
# Files the server opens by a name it computes, which no trace can see.
for file in pdfjs-dist/legacy/build/pdf.worker.mjs @duckduckgo/autoconsent/rules/compact-rules.json \
	@duckduckgo/autoconsent/dist/autoconsent.playwright.js; do
	mkdir -p "$APP/cerea/node_modules/$(dirname "$file")"
	cp "$CEREA/node_modules/$file" "$APP/cerea/node_modules/$file"
done
# Every library keeps its licence and notices.
find "$APP/cerea/node_modules" -name package.json -not -path '*/dist/*' | while read -r file; do
	from="$CEREA/${file#"$APP"/cerea/}"
	find "$(dirname "$from")" -maxdepth 1 -type f \( -iname 'licen[sc]e*' -o -iname 'notice*' -o -iname 'copying*' -o -iname 'third*part*' \) \
		-exec cp {} "$(dirname "$file")/" \;
done
case $TARGET in
darwin-arm64) natives="@img/sharp-darwin-arm64 @img/sharp-libvips-darwin-arm64 @resvg/resvg-js-darwin-arm64" platform=aarch64-apple-darwin ;;
linux-x64) natives="@img/sharp-linux-x64 @img/sharp-libvips-linux-x64 @resvg/resvg-js-linux-x64-gnu" platform=x86_64-manylinux_2_28 ;;
esac
mkdir -p "$APP/cerea/node_modules/@img"; cp -R "$CEREA/node_modules/@img/colour" "$APP/cerea/node_modules/@img/"
for name in $natives; do
	node -e '
		const [lock, name] = process.argv.slice(1);
		const p = JSON.parse(require("fs").readFileSync(lock)).packages["node_modules/" + name];
		console.log(p.resolved, p.integrity.replace("sha512-", ""));' "$CEREA/package-lock.json" "$name" |
		while read -r url sum; do
			curl -fsSL -o "$APP/../native.tgz" "$url"
			[ "$(openssl dgst -sha512 -binary "$APP/../native.tgz" | base64 | tr -d "\n")" = "$sum" ] || { echo "checksum of $name" >&2; exit 1; }
			mkdir -p "$APP/cerea/node_modules/$name"
			tar xzf "$APP/../native.tgz" -C "$APP/cerea/node_modules/$name" --strip-components=1
		done
done
cp "$HERE/LGPL-3.txt" "$HERE/GPL-3.txt" "$APP/cerea/node_modules/@img/" # libvips
# Maps are for debugging, tests for the packages' authors. The compressed copies stay: the server counts on them.
find "$APP/cerea/build" -name '*.map' -delete
find "$APP/cerea/build/client/pyodide" -name '*-tests.zip' -delete
for name in ${PYODIDE_WITHOUT:-}; do find "$APP/cerea/build/client/pyodide" -iname "$name-[0-9]*" -print -delete; done >"$OUT/pyodide-left-out.log"

# --- Pystino: its locked libraries as ready-made wheels, and its own code
(cd "$PYSTINO" && "$UV" export -q --frozen --no-dev --no-emit-workspace --all-packages) >"$APP/../requirements.txt"
awk '/^name = "aiosqlite"/{getline; gsub(/version = |"/,""); print "aiosqlite==" $0; exit}' "$PYSTINO/uv.lock" >"$APP/../extra.txt"
for list in requirements extra; do
	"$UV" pip install -q --no-config --target "$APP/pystino/site" --python-version 3.14 --python-platform "$platform" \
		--only-binary :all: --no-deps -r "$APP/../$list.txt"
done
mkdir -p "$APP/pystino/apps/gateway"
cp -R "$PYSTINO/apps/gateway/src" "$PYSTINO/apps/gateway/migrations" "$PYSTINO/apps/gateway/alembic.ini" "$APP/pystino/apps/gateway/"
cp -R "$PYSTINO"/packages/shared-py/src/. "$APP/pystino/apps/gateway/src/"
find "$APP/pystino" -name __pycache__ -type d -prune -exec rm -rf {} +
find "$CEREA" -maxdepth 1 \( -name 'LICENSE*' -o -name 'NOTICE*' \) -exec cp {} "$APP/cerea/" \;
find "$PYSTINO" -maxdepth 1 \( -name 'LICENSE*' -o -name 'NOTICE*' \) -exec cp {} "$APP/pystino/" \;

(cd "$APP" && du -sk cerea/build/client/pyodide cerea/build cerea/node_modules pystino | awk '{printf "%.0f MB %s\n",$1/1024,$2}') | tee "$OUT/sizes-$TARGET.txt"
tar czf "$OUT/app-$TARGET.tar.gz" -C "$APP" cerea pystino
ls -la "$OUT/app-$TARGET.tar.gz"
