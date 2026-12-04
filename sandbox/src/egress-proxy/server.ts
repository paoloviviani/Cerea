import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { logLine } from "../shared/http.ts";
import { EgressPolicy, injectedHeaders, type Decision } from "./policy.ts";

export interface EgressOptions {
	policy: EgressPolicy;
	/** Test seam: where names resolve. */
	resolve?: (host: string) => Promise<string>;
	/** One audit record per decision: host, port, outcome, the sandbox's address. Never a path or a body. */
	audit?: (record: Record<string, unknown>) => void;
	connectTimeoutMs?: number;
	idleTimeoutMs?: number;
	maxConnections?: number;
}

const HOP = new Set([
	"proxy-connection",
	"proxy-authorization",
	"connection",
	"keep-alive",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

async function defaultResolve(host: string): Promise<string> {
	if (net.isIP(host)) return host;
	const r = await dns.lookup(host, { all: false });
	return r.address;
}

/**
 * A small forward proxy: CONNECT tunnels (HTTPS) and absolute-URI HTTP requests, both checked
 * against the allow-list before a byte leaves. It resolves the name itself and connects to that
 * address, so the address that was checked is the address that is used.
 */
export function createEgressProxy(opts: EgressOptions) {
	const resolve = opts.resolve ?? defaultResolve;
	const audit = opts.audit ?? ((r) => logLine({ level: "info", msg: "egress", ...r }));
	const connectTimeout = opts.connectTimeoutMs ?? 10_000;
	const idleTimeout = opts.idleTimeoutMs ?? 300_000;
	let open = 0;
	const maxConnections = opts.maxConnections ?? 512;

	async function check(host: string, port: number, from: string | undefined) {
		let decision: Decision = opts.policy.byName(host, port);
		let address = "";
		if (decision.allow || decision.viaRange) {
			try {
				address = await resolve(host);
				decision = opts.policy.byAddress(decision, address, port);
			} catch {
				decision = { allow: false, reason: "does not resolve" };
			}
		}
		audit({
			outcome: decision.allow ? "allow" : "deny",
			host,
			port,
			origin: decision.origin,
			reason: decision.reason,
			from,
		});
		return { decision, address };
	}

	const server = http.createServer(async (req, res) => {
		// A plain HTTP request through the proxy carries an absolute URI.
		let target: URL;
		try {
			target = new URL(req.url ?? "");
		} catch {
			res.writeHead(400).end("egress proxy: send an absolute URL\n");
			return;
		}
		if (target.protocol !== "http:") {
			res.writeHead(400).end("egress proxy: use CONNECT for https\n");
			return;
		}
		const port = Number(target.port || 80);
		const { decision, address } = await check(target.hostname, port, req.socket.remoteAddress);
		if (!decision.allow) {
			res
				.writeHead(403, { "Content-Type": "text/plain" })
				.end(`egress proxy: ${decision.reason}\n`);
			return;
		}
		const started = Date.now();
		const headers: http.OutgoingHttpHeaders = {};
		for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
		Object.assign(headers, injectedHeaders(target.hostname, port) ?? {});
		const out = http.request(
			{
				host: address,
				port,
				method: req.method,
				path: target.pathname + target.search,
				headers,
				agent: false,
				timeout: idleTimeout,
			},
			(up) => {
				res.writeHead(up.statusCode ?? 502, up.headers);
				up.pipe(res);
				// What came back, for an operator reading why a call was slow or refused upstream:
				// the destination and the status, never a path or a byte of the body.
				up.on("end", () =>
					audit({
						outcome: "served",
						host: target.hostname,
						port,
						status: up.statusCode,
						ms: Date.now() - started,
					})
				);
			}
		);
		out.on("timeout", () => out.destroy());
		out.on("error", () => {
			if (!res.headersSent) res.writeHead(502).end("egress proxy: upstream failed\n");
			else res.destroy();
		});
		req.pipe(out);
	});

	// A WebSocket upgrade over plain HTTP (galopin's machine link to Cerea on a private network): the
	// request is checked like any other, then the connection is a tunnel after the upstream's 101.
	server.on("upgrade", async (req, clientSocket: Duplex, head) => {
		// Before anything is awaited: Node detaches its own error handling from an upgraded socket, and a
		// client that is reset while the name resolves would otherwise be an uncaught error that ends the proxy.
		clientSocket.on("error", () => clientSocket.destroy());
		const fail = (status: number, text: string) => {
			clientSocket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
		};
		if (open >= maxConnections) return fail(503, "Busy");
		let target: URL;
		try {
			target = new URL(req.url ?? "");
		} catch {
			return fail(400, "Bad Request");
		}
		if (target.protocol !== "http:") return fail(400, "Bad Request");
		const port = Number(target.port || 80);
		const { decision, address } = await check(target.hostname, port, req.socket.remoteAddress);
		if (!decision.allow) return fail(403, "Forbidden");
		if (clientSocket.destroyed) return; // gone while the name resolved: nothing to connect for
		open++;
		const upstream = net.connect({ host: address, port, timeout: connectTimeout });
		let closed = false;
		const once = () => {
			if (closed) return;
			closed = true;
			open--;
			clientSocket.destroy();
			upstream.destroy();
		};
		upstream.once("connect", () => {
			upstream.setTimeout(idleTimeout);
			// The request as the origin would see it: origin-form path, the client's own headers, no proxy ones.
			const lines = [`${req.method} ${target.pathname}${target.search} HTTP/1.1`];
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				if (/^proxy-/i.test(req.rawHeaders[i])) continue;
				lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
			}
			upstream.write(lines.join("\r\n") + "\r\n\r\n");
			if (head.length) upstream.write(head);
			upstream.pipe(clientSocket);
			clientSocket.pipe(upstream);
		});
		upstream.on("timeout", () => {
			if (upstream.connecting) fail(504, "Gateway Timeout");
			once();
		});
		upstream.on("error", () => {
			if (upstream.connecting) fail(502, "Bad Gateway");
			once();
		});
		upstream.on("close", once);
		clientSocket.on("error", once);
		clientSocket.on("close", once);
		// A side that has finished sending gets a few seconds for the other to answer, then both go: a
		// half-open tunnel must not hold a socket for good.
		for (const side of [clientSocket, upstream])
			side.on("end", () => setTimeout(once, 5000).unref());
	});

	server.on("connect", async (req, clientSocket, head) => {
		clientSocket.on("error", () => clientSocket.destroy()); // see the upgrade handler
		const fail = (status: number, text: string, why?: string) => {
			// The reason as a short body, so a client (ssh through nc, curl) can show why it was refused.
			const body = why ? `egress proxy: ${why}\n` : "";
			clientSocket.end(
				`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
			);
		};
		if (open >= maxConnections) return fail(503, "Busy");
		const m = /^(\[[0-9a-fA-F:]+\]|[^:]+):(\d{1,5})$/.exec(req.url ?? "");
		if (!m) return fail(400, "Bad Request");
		const host = m[1].replace(/^\[|\]$/g, "");
		const port = Number(m[2]);
		const { decision, address } = await check(host, port, req.socket.remoteAddress);
		if (!decision.allow) return fail(403, "Forbidden", decision.reason);
		if (clientSocket.destroyed) return; // gone while the name resolved: nothing to connect for
		open++;
		const upstream = net.connect({ host: address, port, timeout: connectTimeout });
		const done = () => {
			open--;
			clientSocket.destroy();
			upstream.destroy();
		};
		let closed = false;
		let established = false;
		const once = () => {
			if (closed) return;
			closed = true;
			done();
		};
		upstream.once("connect", () => {
			established = true;
			upstream.setTimeout(idleTimeout);
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) upstream.write(head);
			upstream.pipe(clientSocket);
			clientSocket.pipe(upstream);
		});
		upstream.on("timeout", () => {
			if (!established && !closed) fail(504, "Gateway Timeout");
			once();
		});
		upstream.on("error", () => {
			if (!established && !closed) fail(502, "Bad Gateway");
			once();
		});
		upstream.on("close", once);
		clientSocket.on("error", once);
		clientSocket.on("close", once);
		for (const side of [clientSocket, upstream])
			side.on("end", () => setTimeout(once, 5000).unref());
	});

	server.headersTimeout = 15_000;
	server.requestTimeout = 0;
	return server;
}
