// A stand-in Cerea for the end-to-end test, under the base path /chat: the config route, the user
// endpoint (a session cookie), a chat page, the browser link (PROTOCOL.md §10.9) and the tunnel
// between an unmodified Playwright MCP (--extension, fake launcher) and that link.
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";

const BASE = "/chat";

export async function startCerea({ issuer, extensionOrigin }) {
	const state = {
		connects: [],
		hellos: [],
		auths: [],
		pings: 0,
		pageRequests: 0, // the chat page, asked for by any tab or frame
		closed: [], // browser closed frames from the extension
		readies: [],
		refused: [], // CDP errors from the extension
		received: [], // every message from the extension, parsed
		pipe: null, // the browser session
		socket: null,
		tokens: new Set(), // tokens the link accepts; empty = accept any "access-" token
		closeNext: null,
	};
	let port = 0;
	let nextSession = 1;
	const replies = new Map();
	const waiters = [];
	const notify = () => waiters.splice(0).forEach((w) => w());

	const send = (frame) =>
		state.socket?.readyState === 1 && state.socket.send(JSON.stringify(frame));

	/** Dials Playwright's relay and carries its messages over the link. */
	function announce(url) {
		const relayUrl = new URL(url).searchParams.get("mcpRelayUrl");
		const protocolVersion = Number(new URL(url).searchParams.get("protocolVersion"));
		const sessionId = `bs_${nextSession++}`;
		const relay = new WebSocket(relayUrl);
		const session = { sessionId, relay, ready: false, buffer: [], tabs: new Map() };
		state.pipe = session;
		relay.on("open", () => send({ type: "browser", sessionId, open: { protocolVersion } }));
		relay.on("message", (data) => {
			const message = data.toString();
			if (process.env.TRACE_CDP) process.stderr.write(`> ${message.slice(0, 200)}\n`);
			if (!session.ready) session.buffer.push(message);
			else send({ type: "browser", sessionId, message });
		});
		relay.on("close", () => {
			send({ type: "browser", sessionId, closed: { reason: "exited", detail: null } });
			if (state.pipe === session) state.pipe = null;
		});
		relay.on("error", () => {});
	}

	const server = http.createServer((req, res) => {
		const url = new URL(req.url, `http://localhost:${port}`);
		const json = (status, body) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		const signedIn = /(^|;\s*)cerea=1/.test(req.headers.cookie ?? "");
		if (url.pathname === "/announce" && req.method === "POST") {
			let body = "";
			req.on("data", (c) => (body += c));
			req.on("end", () => {
				announce(JSON.parse(body).url);
				res.end("ok");
			});
			return;
		}
		if (url.pathname === `${BASE}/api/v2/browser-extension/config`) {
			return json(200, {
				available: true,
				issuer,
				clientId: "opencode-enrollment",
				flow: "device",
				name: "Cerea",
			});
		}
		if (url.pathname === `${BASE}/api/v2/user`) {
			return json(200, { json: signedIn ? { id: "u1" } : null });
		}
		if (url.pathname === `${BASE}/login`) {
			res.writeHead(303, {
				"set-cookie": "cerea=1; Path=/; HttpOnly; SameSite=Lax",
				location: `${BASE}/`,
			});
			return res.end();
		}
		if (url.pathname === `${BASE}/` || url.pathname === BASE) {
			state.pageRequests++;
			res.writeHead(200, {
				"content-type": "text/html",
				"content-security-policy": `frame-ancestors ${extensionOrigin};`,
			});
			return res.end(
				signedIn
					? `<!doctype html><title>Cerea</title><style>body{font:14px system-ui;padding:16px;color-scheme:light dark}</style><h1>Cerea chat</h1><p id="who">Signed in</p><button id="approve" onclick="document.title='APPROVED'">Allow this action</button>`
					: `<!doctype html><title>Cerea</title><h1>Cerea</h1><a href="${BASE}/login">Log in</a>`
			);
		}
		res.statusCode = 404;
		res.end("not found");
	});

	const wss = new WebSocketServer({ noServer: true, handleProtocols: () => "pystino-machine.v1" });
	server.on("upgrade", (req, socket, head) => {
		if (req.url !== `${BASE}/api/v2/code/browser` || req.headers.origin !== extensionOrigin) {
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => link(ws));
	});

	function link(ws) {
		let connected = false;
		ws.on("message", (data) => {
			const frame = JSON.parse(data.toString());
			if (!connected) {
				if (frame.type !== "connect") return ws.close(4000, "expected connect");
				if (!frame.token.startsWith("access-")) return ws.close(4401, "bad token");
				connected = true;
				state.socket = ws;
				state.connects.push(frame);
				return ws.send(JSON.stringify({ type: "connected" }));
			}
			switch (frame.type) {
				case "hello":
					state.hellos.push(frame);
					ws.send(
						JSON.stringify({
							type: "welcome",
							deviceId: "65f1a2b3c4d5e6f708192a3b",
							status: "paired",
							features: { machineCalls: [], browserPipe: 1 },
						})
					);
					break;
				case "auth":
					state.auths.push(frame.token);
					break;
				case "ping":
					state.pings++;
					ws.send(JSON.stringify({ type: "pong" }));
					break;
				case "browser": {
					const session = state.pipe;
					if (frame.closed) state.closed.push({ sessionId: frame.sessionId, ...frame.closed });
					if (!session || session.sessionId !== frame.sessionId) break;
					if (frame.ready) {
						session.ready = true;
						state.readies.push(frame.sessionId);
						for (const message of session.buffer.splice(0))
							send({ type: "browser", sessionId: session.sessionId, message });
					} else if (frame.closed) {
						session.relay.close();
					} else if (frame.message) {
						const m = JSON.parse(frame.message);
						if (process.env.TRACE_CDP) process.stderr.write(`< ${frame.message.slice(0, 200)}\n`);
						state.received.push(m);
						if (m.error) state.refused.push(m.error.message);
						// The tabs attached right now, as Playwright knows them.
						if (m.method === "Target.attachedToTarget" && m.params.targetInfo.tabId) {
							session.tabs.set(m.params.sessionId, m.params.targetInfo);
						}
						if (m.method === "Target.detachedFromTarget") session.tabs.delete(m.params.sessionId);
						if (m.id >= 1e6) replies.set(m.id, m);
						else session.relay.readyState === 1 && session.relay.send(frame.message);
					}
					break;
				}
			}
			notify();
		});
		ws.on("close", () => {
			if (state.socket !== ws) return;
			state.socket = null;
			state.pipe?.relay.close();
			state.pipe = null;
			notify();
		});
	}

	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	port = server.address().port;
	let rawId = 1e6;
	return {
		origin: `http://localhost:${port}`,
		base: `http://localhost:${port}${BASE}`,
		announceUrl: `127.0.0.1:${port}`,
		state,
		send,
		/** What a compromised server could send straight to the extension. */
		async raw(method, params, sessionId) {
			const id = ++rawId;
			send({
				type: "browser",
				sessionId: state.pipe.sessionId,
				message: JSON.stringify({ id, method, params, sessionId }),
			});
			for (let i = 0; i < 200 && !replies.has(id); i++) await new Promise((r) => setTimeout(r, 25));
			return replies.get(id) ?? { timeout: true };
		},
		close: () =>
			new Promise((r) => {
				for (const c of wss.clients) c.terminate();
				server.closeAllConnections();
				server.close(r);
			}),
	};
}
