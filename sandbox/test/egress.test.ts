import assert from "node:assert/strict";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
	EgressPolicy,
	isPrivateAddress,
	injectedHeaders,
	matchEntries,
	matchRanges,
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

describe("egress policy: CIDR ranges", () => {
	const ops = (list: string) => parseEntries(list, { ranges: true });
	const allowed = (p: EgressPolicy, host: string, address: string, port: number) =>
		p.byAddress(p.byName(host, port), address, port).allow;

	it("matches the resolved address: in range, out of range, and the boundaries", () => {
		const p = new EgressPolicy([], ops("8.8.8.0/25"));
		for (const a of ["8.8.8.0", "8.8.8.1", "8.8.8.64", "8.8.8.127"])
			assert.equal(allowed(p, a, a, 443), true, a);
		for (const a of ["8.8.7.255", "8.8.8.128", "8.8.9.0", "9.9.9.9"])
			assert.equal(allowed(p, a, a, 443), false, a);
	});
	it("passes a name that resolves into the range, refuses one that resolves outside", () => {
		const p = new EgressPolicy([], ops("8.8.8.0/25"));
		assert.equal(allowed(p, "db.example.org", "8.8.8.40", 443), true);
		assert.equal(allowed(p, "db.example.org", "8.8.8.200", 443), false);
		const decision = p.byName("db.example.org", 443);
		assert.equal(decision.allow, false);
		assert.equal(decision.viaRange, true, "a name no entry names is resolved when ranges exist");
	});
	it("does not ask for resolution when no range covers the port", () => {
		const p = new EgressPolicy([], ops("8.8.8.0/25:5432"));
		assert.equal(p.byName("x.example.org", 443).viaRange, undefined);
		assert.equal(p.byName("x.example.org", 5432).viaRange, true);
		assert.equal(
			new EgressPolicy([], ops("pypi.org")).byName("x.example.org", 443).viaRange,
			undefined
		);
	});
	it("keeps the port rules: no port is 80 and 443, a port is that port only", () => {
		const p = new EgressPolicy([], ops("8.8.8.0/25, 1.1.1.0/24:5432"));
		assert.equal(allowed(p, "8.8.8.9", "8.8.8.9", 443), true);
		assert.equal(allowed(p, "8.8.8.9", "8.8.8.9", 80), true);
		assert.equal(allowed(p, "8.8.8.9", "8.8.8.9", 5432), false);
		assert.equal(allowed(p, "1.1.1.9", "1.1.1.9", 5432), true);
		assert.equal(allowed(p, "1.1.1.9", "1.1.1.9", 443), false);
	});
	it("matches IPv6, with and without a port, and IPv4-mapped addresses against IPv4 ranges", () => {
		const e = ops("[2606:4700:1::]/48, [2606:4700:2::]/48:443, 8.8.8.0/25");
		assert.equal(matchRanges(e, "2606:4700:1::1", 80), true);
		assert.equal(matchRanges(e, "2606:4700:1:ffff:ffff:ffff:ffff:ffff", 443), true);
		assert.equal(matchRanges(e, "2606:4700:2::5", 443), true);
		assert.equal(matchRanges(e, "2606:4700:2::5", 80), false);
		assert.equal(matchRanges(e, "2606:4700:3::5", 443), false);
		assert.equal(matchRanges(e, "::ffff:8.8.8.9", 443), true);
		assert.equal(matchRanges(e, "::ffff:8.8.9.9", 443), false);
		assert.equal(matchRanges(e, "[2606:4700:1::1]", 443), true);
	});
	it("a range never matches by name", () => {
		const e = ops("8.8.8.0/25");
		assert.equal(matchEntries(e, "8.8.8.1", 443), false);
	});
	it("refuses a range that overlaps a private, loopback, link-local, CGNAT, metadata, multicast or documentation block", () => {
		for (const bad of [
			"10.0.0.0/16",
			"10.1.0.0/24",
			"127.0.0.0/16",
			"169.254.0.0/16",
			"172.16.0.0/16",
			"172.20.1.0/24",
			"192.168.0.0/24",
			"100.64.0.0/16",
			"100.100.0.0/24",
			"198.18.0.0/16",
			"224.0.0.0/16",
			"240.0.0.0/16",
			"203.0.113.0/24",
			"198.51.100.0/24",
			"192.0.2.0/24",
			"[fd00::]/32",
			"[fe80::]/32",
			"[ff00::]/32",
			"[2001:db8::]/32",
			"[2001:db8:1::]/48",
			"[::ffff:0:0]/96",
		]) {
			assert.throws(() => ops(bad), /egress entry/, bad);
		}
		// an overlap by containing a block: a /16 that holds a private /24 is refused (the whole /16 of 192.0.x)
		assert.throws(() => ops("192.0.0.0/16"), /overlaps/);
		assert.throws(() => ops("172.16.0.0/16"), /overlaps/);
	});
	it("refuses a range that is too wide", () => {
		assert.throws(() => ops("8.0.0.0/8"), /too wide.*\/16/);
		assert.throws(() => ops("8.8.0.0/15"), /too wide/);
		assert.throws(() => ops("[2606::]/16"), /too wide.*\/32/);
		assert.throws(() => ops("[2606:4700::]/31"), /too wide/);
		assert.doesNotThrow(() => ops("8.8.0.0/16"));
		assert.doesNotThrow(() => ops("[2606:4700::]/32"));
	});
	it("refuses host bits, naming the network address", () => {
		assert.throws(() => ops("8.8.8.5/25"), /network address is 8\.8\.8\.0\/25/);
		assert.throws(() => ops("[2606:4700:1::5]/48"), /network address is \[2606:4700:1::\]\/48/);
	});
	it("refuses a malformed range", () => {
		for (const bad of [
			"8.8.8.0/33",
			"8.8.8.0/",
			"8.8.8/24",
			"8.8.8.0/24:0",
			"8.8.8.0/24:70000",
			"[2606::1]/129",
			"[zz::]/48",
		])
			assert.throws(() => ops(bad), /egress entry/, bad);
	});
	it("takes ranges in the operator list only", () => {
		assert.throws(() => parseEntries("8.8.8.0/25"), /SANDBOX_EGRESS_ALLOW only/);
	});
	it("lets a test seam use a loopback range", () => {
		const p = new EgressPolicy(
			[],
			parseEntries("127.0.0.0/8", { ranges: true, unsafeAnyRange: true })
		);
		assert.equal(allowed(p, "127.0.0.1", "127.0.0.1", 443), true);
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

describe("egress proxy: ranges", () => {
	it("tunnels to an IP literal and to a name that resolve into a range, audits the refusals", async () => {
		const echo = net.createServer((c) => c.on("data", (d) => c.write(`echo:${d}`)));
		// all of 127.0.0.0/8 reaches it: the range test connects to 127.0.0.5 and 127.0.0.9
		await new Promise<void>((r) => echo.listen(0, "0.0.0.0", r));
		const echoPort = (echo.address() as AddressInfo).port;
		const records: Record<string, unknown>[] = [];
		const proxy = createEgressProxy({
			// the test seam: a loopback range stands for a public /25
			policy: new EgressPolicy(
				[],
				parseEntries(`127.0.0.0/25:${echoPort}`, { ranges: true, unsafeAnyRange: true })
			),
			resolve: async (h) => {
				if (net.isIP(h)) return h;
				if (h === "inside.test") return "127.0.0.9";
				if (h === "outside.test") return "127.0.0.200";
				throw new Error("nxdomain");
			},
			audit: (r) => records.push(r),
		});
		const port = await listen(proxy);
		try {
			for (const target of [`127.0.0.5:${echoPort}`, `inside.test:${echoPort}`]) {
				const ok = await connectThrough(port, target);
				assert.equal(ok.status, 200, target);
				ok.socket.destroy();
			}
			assert.equal((await connectThrough(port, `outside.test:${echoPort}`)).status, 403);
			assert.equal((await connectThrough(port, `127.0.0.200:${echoPort}`)).status, 403);
			assert.equal((await connectThrough(port, `inside.test:${echoPort + 1}`)).status, 403);
			assert.equal((await connectThrough(port, `gone.test:${echoPort}`)).status, 403);
			assert.ok(records.some((r) => r.host === "gone.test" && r.reason === "does not resolve"));
			assert.ok(
				records.some(
					(r) =>
						r.host === "outside.test" &&
						r.outcome === "deny" &&
						r.reason === "not on the allow-list"
				)
			);
		} finally {
			proxy.close();
			echo.close();
		}
	});
	it("says why a CONNECT was refused", async () => {
		const proxy = createEgressProxy({ policy: new EgressPolicy([], []), audit: () => {} });
		const port = await listen(proxy);
		try {
			const text: string = await new Promise((resolve, reject) => {
				const s = net.connect(port, "127.0.0.1", () =>
					s.write("CONNECT x.test:22 HTTP/1.1\r\n\r\n")
				);
				let b = "";
				s.on("data", (d) => (b += d));
				s.on("end", () => resolve(b));
				s.on("error", reject);
			});
			assert.match(text, /^HTTP\/1\.1 403 Forbidden/);
			assert.match(text, /egress proxy: not on the allow-list/);
		} finally {
			proxy.close();
		}
	});
});
