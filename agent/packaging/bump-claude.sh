#!/bin/sh
# Move the Claude Code pins (ADR 0180): the ACP adapter's lock (every package with
# the registry's sha512, without optional ones: the bundled Claude CLI is never
# downloaded), the Claude Code release galopin is tested with, and the Node it
# downloads where the computer has none, by nodejs.org's sha256.
#
#   agent/packaging/bump-claude.sh <adapter> <claude-code> <node>
#   e.g. agent/packaging/bump-claude.sh 0.120.1 2.1.358 22.24.0
#
# NPM_REGISTRY and NODE_DL_BASE override the download bases (tests).
set -eu
usage() { echo "usage: $0 <adapter version> <Claude Code version> <node version>" >&2; exit 2; }
[ $# -eq 3 ] || usage
for v in "$@"; do
    case "$v" in *[!0-9.]* | "") usage ;; esac
done
here=$(cd "$(dirname "$0")" && pwd)
registry=${NPM_REGISTRY:-https://registry.npmjs.org}
nodebase=${NODE_DL_BASE:-https://nodejs.org/dist}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM
(cd "$tmp" && echo '{"name":"lock","version":"1.0.0"}' > package.json &&
    npm install --silent --package-lock-only --ignore-scripts --omit=optional \
        --registry "$registry" "@agentclientprotocol/claude-agent-acp@$1" >/dev/null)
node - "$tmp/package-lock.json" > "$tmp/lock.json" <<'JS'
const lock = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"));
const out = [];
for (const [path, p] of Object.entries(lock.packages)) {
	if (!path || p.optional || p.dev) continue;
	if (p.link || !p.integrity?.startsWith("sha512-") || !p.resolved)
		throw new Error("no sha512 tarball for " + path);
	const name = p.name ?? path.slice(path.lastIndexOf("node_modules/") + 13);
	const tarball = `${name}/-/${name.split("/").pop()}-${p.version}.tgz`;
	if (!p.resolved.endsWith("/" + tarball)) throw new Error("unexpected tarball " + p.resolved);
	out.push({ name, version: p.version, path, integrity: p.integrity });
}
out.sort((a, b) => (a.path < b.path ? -1 : 1));
process.stdout.write("[\n" + out.map((e) => "\t" + JSON.stringify(e)).join(",\n") + "\n]\n");
JS
curl -fsSL "$nodebase/v$3/SHASUMS256.txt" |
    grep -E " node-v$3-(linux|darwin)-(x64|arm64)\.tar\.gz$" > "$tmp/node-sha256"
[ "$(wc -l < "$tmp/node-sha256")" -eq 4 ] || { echo "expected four Node archives" >&2; exit 1; }
cp "$tmp/lock.json" "$here/claude-adapter-lock.json"
cp "$tmp/node-sha256" "$here/claude-node-sha256"
printf '%s\n' "$1" > "$here/claude-adapter-version"
printf '%s\n' "$2" > "$here/claude-code-version"
printf '%s\n' "$3" > "$here/claude-node-version"
cat <<MSG
pinned claude-agent-acp $1 ($(grep -c integrity "$here/claude-adapter-lock.json") packages), Claude Code $2, Node $3.

Check the adapter's minimumClaudeCodeVersion and update claudeCodeMinimum if it moved.
Before committing, with Claude Code $2 on PATH (it talks to a stand-in model only):
  cd agent && GALOPIN_CLAUDE_IT=1 go test -count=1 -v -timeout 15m -run Claude ./...
MSG
