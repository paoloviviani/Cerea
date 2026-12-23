import process from "node:process";
import { handler } from "./build/handler.js";
import polka from "polka";
import compression from "@polka/compression";

// SvelteKit's adapter-node docs recommend @polka/compression over the more popular
// `compression` package because SvelteKit streams responses and `compression`'s
// streaming implementation has a long-standing unresolved bug (expressjs/compression#183).
// @polka/compression's own defaults are still unsafe for this app though:
//   - its default `mimes` regex matches both application/jsonl (via the "/json" substring)
//     and text/event-stream (via "text"), so token-streamed responses would get buffered
//     inside the gzip/brotli transform instead of delivered as they're produced.
//   - its brotli `level` defaults to -1, which resolves to BROTLI_MAX_QUALITY (11) instead
//     of a balanced default, making dynamic compression expensive on every request.
//   - it never sets `Vary: Accept-Encoding`, so a downstream cache could serve a
//     compressed body to a client that sent no Accept-Encoding.
const mimes =
	/^(?!application\/jsonl(?:;|$))(?!text\/event-stream(?:;|$)).*(?:text|javascript|\/json|xml)/i;

const compress = compression({
	threshold: 1024,
	gzip: true,
	brotli: true,
	level: 4,
	mimes,
});

// SvelteKit writes its own headers late (res.writeHead with a full header
// object, e.g. `Vary: Accept` on routes that have both a page and a
// co-located +server.ts), which would silently overwrite a Vary header set
// up-front by middleware. Merge "Accept-Encoding" into any Vary value at
// set-time instead, whichever code path writes it.
function keepVaryAcceptEncoding(res) {
	const mergeVary = (value) =>
		[
			...new Set(
				String(value ?? "")
					.split(",")
					.map((part) => part.trim())
					.filter(Boolean)
					.concat("Accept-Encoding")
			),
		].join(", ");
	const setHeader = res.setHeader.bind(res);
	res.setHeader = (name, value) =>
		String(name).toLowerCase() === "vary"
			? setHeader(name, mergeVary(value))
			: setHeader(name, value);
	const writeHead = res.writeHead.bind(res);
	res.writeHead = (status, ...rest) => {
		for (const arg of rest) {
			if (arg && typeof arg === "object" && !Array.isArray(arg)) {
				for (const key of Object.keys(arg)) {
					if (key.toLowerCase() === "vary") arg[key] = mergeVary(arg[key]);
				}
			}
		}
		return writeHead(status, ...rest);
	};
	setHeader("Vary", "Accept-Encoding");
}

// The Pyodide execution worker must not be able to phone home. Its own policy is
// the one on its script's response; the gate inside it cannot see dynamic
// `import()`. Keep in step with `executionWorkerCsp()` (gate.ts); a spec compares
// the two. Audit M5.
const EXECUTION_WORKER_CSP =
	"script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self' https://pypi.org https://files.pythonhosted.org";

function executionWorkerPolicy(req, res, next) {
	const path = (req.url ?? "").split("?")[0];
	if (/\/_app\/immutable\/workers\/pyodide\.worker[^/]*\.js$/.test(path)) {
		res.setHeader("Content-Security-Policy", EXECUTION_WORKER_CSP);
	}
	next();
}

const server = polka()
	.use((req, res, next) => {
		keepVaryAcceptEncoding(res);
		next();
	})
	.use(executionWorkerPolicy)
	.use(compress)
	.use(handler);

// Mirrors the env vars adapter-node's generated build/index.js reads, since a custom
// server doesn't get that lifecycle handling for free (see adapter-node docs: "Server
// lifecycle variables must be implemented separately").
const path = process.env.SOCKET_PATH;
const host = process.env.HOST ?? "0.0.0.0";
const port = process.env.PORT ?? "3000";
const shutdownTimeout = parseInt(process.env.SHUTDOWN_TIMEOUT ?? "30", 10);

// Node treats any listen-options object carrying host/port as a TCP listen
// (empirically, `{ path, host, port: undefined }` binds a random TCP port and
// never creates the socket), so the socket path must be the only key present
// when it is configured.
const listenOptions = path ? { path } : { host, port };

server.listen(listenOptions, () => {
	console.log(`Listening on ${path || `http://${host}:${port}`}`);
});

// The machine link (`/api/v2/code/machine`) is a WebSocket the app upgrades
// itself, in `noServer` mode — adapter-node's `handler` only speaks HTTP, so
// the upgrade has to be wired at this layer, above it. The app registers its
// upgrade function on this well-known global symbol from its server init
// hook (`src/lib/server/hooks/init.ts`), once `ws` and the machine registry
// are ready; before that (or for any other path) the socket is destroyed
// rather than left to hang.
const MACHINE_UPGRADE = Symbol.for("cerea.machineUpgrade");
const upgradedSockets = new Set();
server.server.on("upgrade", (req, socket, head) => {
	upgradedSockets.add(socket);
	socket.once("close", () => upgradedSockets.delete(socket));
	const upgradeHandler = globalThis[MACHINE_UPGRADE];
	if (typeof upgradeHandler === "function") {
		upgradeHandler(req, socket, head);
		return;
	}
	socket.destroy();
});

let shutdownTimeoutId;

// Without this, SIGTERM during a rolling deploy kills in-flight requests immediately
// instead of draining them, since the custom server has no shutdown handling by default.
function gracefulShutdown() {
	if (shutdownTimeoutId) return;

	server.server.closeIdleConnections();
	server.server.close(() => {
		if (shutdownTimeoutId) clearTimeout(shutdownTimeoutId);
	});

	shutdownTimeoutId = setTimeout(() => {
		server.server.closeAllConnections();
		closeUpgradedSockets();
	}, shutdownTimeout * 1000);
}

// Node's `closeAllConnections` leaves out sockets that were upgraded (machine links,
// terminals, live dictation), and `close` waits for them. The app says when its exit
// handlers are done (`src/lib/server/exitHandler.ts`): the runs are finalized by then and the
// database is closed, so what still goes on over one (a download from a computer) is cut.
function closeUpgradedSockets() {
	for (const socket of upgradedSockets) socket.destroy();
}

// Requests are of no use either once the database is closed, and a kept-alive connection would
// take more of them: drop each as soon as its response is out.
process.on("cerea:exitHandlersDone", () => {
	closeUpgradedSockets();
	server.server.closeIdleConnections();
	setInterval(() => server.server.closeIdleConnections(), 100).unref();
});

process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);
