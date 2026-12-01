import assert from "node:assert/strict";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
	EgressPolicy,
	isPrivateAddress,
	injectedHeaders,
	matchEntries,
	parseEntries,
} from "../src/egress-proxy/policy.ts";
import { createEgressProxy } from "../src/egress-proxy/server.ts";

describe("egress policy", () => {
	it("denies everything by default", () => {
		const p = new EgressPolicy([], []);
		assert.equal(p.byName("example.org", 443).allow, false);
		assert.equal(p.byName("registry.npmjs.org", 443).allow, false);
	});
	it("allows a listed host on 443 and 80 only, a listed port on that port only", () => {
		const e = parseEntries("registry.npmjs.org, git.example.org:8443, *.pythonhosted.org");
		assert.equal(matchEntries(e, "registry.npmjs.org", 443), true);
		assert.equal(matchEntries(e, "registry.npmjs.org", 80), true);
		assert.equal(matchEntries(e, "registry.npmjs.org", 22), false);
		assert.equal(matchEntries(e, "git.example.org", 8443), true);
		assert.equal(matchEntries(e, "git.example.org", 443), false);
		assert.equal(matchEntries(e, "files.pythonhosted.org", 443), true);
		assert.equal(matchEntries(e, "pythonhosted.org", 443), false); // a wildcard is subdomains only
		assert.equal(matchEntries(e, "evilregistry.npmjs.org", 443), false);
		assert.equal(matchEntries(e, "registry.npmjs.org.evil.com", 443), false);
		assert.equal(matchEntries(e, "REGISTRY.NPMJS.ORG.", 443), true);
	});
	it("rejects a malformed entry rather than guess", () => {
		for (const bad of ["http://x.org", "x.org/path", "*", "*.", "x.org:99999", "a b:c:d"]) {
			assert.throws(() => parseEntries(bad), /egress entry/, bad);
		}
	});
	it("refuses an operator host that resolves inside the network, allows it for the always list", () => {
		const p = new EgressPolicy(parseEntries("cerea.internal:3000"), parseEntries("pypi.org"));
		const op = p.byName("pypi.org", 443);
		assert.equal(p.byAddress(op, "151.101.0.223").allow, true);
		for (const a of [
			"127.0.0.1",
			"10.0.0.5",
			"172.17.0.1",
			"192.168.1.1",
			"169.254.169.254",
			"::1",
			"fd00::1",
			"::ffff:10.0.0.1",
		]) {
			assert.equal(p.byAddress(op, a).allow, false, a);
		}
		const own = p.byName("cerea.internal", 3000);
		assert.equal(p.byAddress(own, "172.17.0.1").allow, true);
	});
	it("knows the private ranges", () => {
		for (const a of [
			"0.0.0.0",
			"10.1.2.3",
			"100.64.0.1",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.0.1",
			"224.0.0.1",
		]) {
			assert.equal(isPrivateAddress(a), true, a);
		}
		for (const a of ["8.8.8.8", "151.101.1.1", "172.32.0.1", "2606:4700::1111"])
			assert.equal(isPrivateAddress(a), false, a);
	});
	it("changes no request in phase 1 (the credential seam is empty)", () => {
		assert.equal(injectedHeaders("github.com", 443), null);
	});
});

async function listen(server: http.Server | net.Server) {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return (server.address() as AddressInfo).port;
}

function connectThrough(
	proxyPort: number,
	target: string
): Promise<{ status: number; socket: net.Socket }> {
	return new Promise((resolve, reject) => {
		const s = net.connect(proxyPort, "127.0.0.1", () =>
			s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
		);
		s.once("data", (d) =>
			resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(d.toString())?.[1]), socket: s })
		);
		s.once("error", reject);
	});
}

describe("egress proxy: WebSocket upgrades over plain HTTP", () => {
	it("tunnels an upgrade to an allowed destination and refuses one to any other", async () => {
		const upstreamSeen: string[] = [];
		const origin = http.createServer();
		origin.on("upgrade", (req, socket) => {
			upstreamSeen.push(
				`${req.method} ${req.url} ${req.headers.upgrade} proxy=${req.headers["proxy-connection"] ?? "-"}`
			);
			socket.write(
				"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
			);
			socket.on("data", (d) => socket.write(`echo:${d}`));
			socket.on("end", () => socket.end());
		});
		const originPort = await listen(origin);
		const proxy = createEgressProxy({
			policy: new EgressPolicy(parseEntries(`cerea.test:${originPort}`), []),
			resolve: async () => "127.0.0.1",
			audit: () => {},
		});
		const port = await listen(proxy);
		const upgrade = (host: string, hostPort: number) =>
			new Promise<{ head: string; socket: net.Socket }>((resolve, reject) => {
				const s = net.connect(port, "127.0.0.1", () =>
					s.write(
						`GET http://${host}:${hostPort}/api/v2/code/machine HTTP/1.1\r\nHost: ${host}:${hostPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nProxy-Connection: keep-alive\r\n\r\n`
					)
				);
				s.once("data", (d) => resolve({ head: d.toString(), socket: s }));
				s.once("error", reject);
			});
		try {
			const ok = await upgrade("cerea.test", originPort);
			assert.match(ok.head, /^HTTP\/1\.1 101/);
			ok.socket.write("ping");
			const got: string = await new Promise((r) => ok.socket.once("data", (d) => r(d.toString())));
			assert.equal(got, "echo:ping");
			ok.socket.destroy();
			assert.deepEqual(upstreamSeen, ["GET /api/v2/code/machine websocket proxy=-"]);
			const denied = await upgrade("evil.test", originPort);
			assert.match(denied.head, /^HTTP\/1\.1 403/);
			denied.socket.destroy();
			assert.equal(upstreamSeen.length, 1);
		} finally {
			proxy.closeAllConnections();
			proxy.close();
			origin.closeAllConnections();
			origin.close();
		}
	});
});

describe("egress proxy: a client that is reset while the name resolves", () => {
	it("does not end the proxy, for a tunnel or an upgrade", async () => {
		const errors: unknown[] = [];
		const connections: net.Socket[] = [];
		const target = net.createServer((c) => connections.push(c));
		const targetPort = await listen(target);
		const onError = (e: unknown) => errors.push(e);
		process.on("uncaughtException", onError);
		const proxy = createEgressProxy({
			policy: new EgressPolicy(parseEntries(`slow.test:${targetPort}`), []),
			// the name takes a moment: the client is gone before it resolves
			resolve: () => new Promise((r) => setTimeout(() => r("127.0.0.1"), 150)),
			audit: () => {},
		});
		const port = await listen(proxy);
		const reset = (request: string) =>
			new Promise<void>((resolve) => {
				const s = net.connect(port, "127.0.0.1", () => {
					s.write(request);
					setTimeout(() => {
						s.resetAndDestroy();
						resolve();
					}, 30);
				});
				s.on("error", () => {});
			});
		try {
			await reset(
				`CONNECT slow.test:${targetPort} HTTP/1.1\r\nHost: slow.test:${targetPort}\r\n\r\n`
			);
			await reset(
				"GET http://slow.test:80/x HTTP/1.1\r\nHost: slow.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
			);
			await new Promise((r) => setTimeout(r, 400));
			assert.deepEqual(errors, []);
			// and it still answers
			const ok = await connectThrough(port, "evil.test:443");
			assert.equal(ok.status, 403);
			ok.socket.destroy();
		} finally {
			process.off("uncaughtException", onError);
			proxy.closeAllConnections();
			proxy.close();
			target.close();
		}
	});
});

describe("egress proxy", () => {
	it("tunnels to an allowed destination, refuses all others, and audits both", async () => {
		const echo = net.createServer((c) => c.on("data", (d) => c.write(`echo:${d}`)));
		const echoPort = await listen(echo);
		const web = http.createServer((_q, r) => r.end("hello from the allowed host"));
		const webPort = await listen(web);
		const records: Record<string, unknown>[] = [];
		const proxy = createEgressProxy({
			policy: new EgressPolicy(
				parseEntries(`allowed.test:${echoPort}, web.test:${webPort}`),
				parseEntries("registry.test")
			),
			resolve: async (h) => (h === "registry.test" ? "10.9.9.9" : "127.0.0.1"),
			audit: (r) => records.push(r),
		});
		const port = await listen(proxy);
		try {
			const ok = await connectThrough(port, `allowed.test:${echoPort}`);
			assert.equal(ok.status, 200);
			ok.socket.write("ping");
			const got: string = await new Promise((r) => ok.socket.once("data", (d) => r(d.toString())));
			assert.equal(got, "echo:ping");
			ok.socket.destroy();

			const denied = await connectThrough(port, "evil.test:443");
			assert.equal(denied.status, 403);
			const wrongPort = await connectThrough(port, `allowed.test:${echoPort + 1}`);
			assert.equal(wrongPort.status, 403);
			// an operator-listed name that resolves to a private address: refused
			const inside = await connectThrough(port, "registry.test:443");
			assert.equal(inside.status, 403);
			// a raw private IP is not a name on any list
			const raw = await connectThrough(port, "127.0.0.1:" + echoPort);
			assert.equal(raw.status, 403);

			// plain http, allowed and denied
			const viaProxy = (url: string) =>
				new Promise<{ status: number; body: string }>((resolve, reject) => {
					http
						.get(
							{ host: "127.0.0.1", port, path: url, headers: { host: new URL(url).host } },
							(r) => {
								let b = "";
								r.on("data", (c) => (b += c));
								r.on("end", () => resolve({ status: r.statusCode ?? 0, body: b }));
							}
						)
						.on("error", reject);
				});
			const a = await viaProxy(`http://web.test:${webPort}/x`);
			assert.deepEqual([a.status, a.body], [200, "hello from the allowed host"]);
			assert.equal((await viaProxy("http://other.test/x")).status, 403);

			assert.ok(records.some((r) => r.outcome === "allow" && r.host === "allowed.test"));
			assert.ok(records.some((r) => r.outcome === "deny" && r.host === "evil.test"));
			assert.ok(
				records.some((r) => r.outcome === "deny" && r.reason === "resolves to a private address")
			);
			assert.ok(!JSON.stringify(records).includes("/x"), "no paths in the audit");
		} finally {
			proxy.close();
			echo.close();
			web.close();
		}
	});
});
