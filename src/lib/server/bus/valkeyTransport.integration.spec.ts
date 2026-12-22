/**
 * The bus against a real server. Skipped, loudly, when none can be started: it
 * needs `docker` (the kit's own image, valkey/valkey:8-alpine) or a `valkey-server`
 * / `redis-server` binary on PATH (the same protocol; the spec says which ran).
 * Set VALKEY_TEST_URL to use a server you already run (the outage spec then skips).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { Redis } from "ioredis";
import { Bus } from "./index.ts";
import { createValkeyTransport } from "./valkeyTransport.ts";

function have(cmd: string, args: string[]): boolean {
	return spawnSync(cmd, args, { stdio: "ignore", timeout: 15_000 }).status === 0;
}

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = net.createServer();
		s.listen(0, "127.0.0.1", () => {
			const { port } = s.address() as net.AddressInfo;
			s.close(() => resolve(port));
		});
	});
}

async function until(cond: () => boolean, ms = 8_000): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 25));
	}
}

type Server = {
	url: string;
	kind: string;
	stop: () => Promise<void>;
	restart?: () => Promise<void>;
};

async function startServer(): Promise<Server | null> {
	if (process.env.VALKEY_TEST_URL) {
		return {
			url: process.env.VALKEY_TEST_URL,
			kind: "VALKEY_TEST_URL",
			stop: async () => undefined,
		};
	}
	const port = await freePort();
	let child: ChildProcess | undefined;
	let kind: string;
	let launch: () => void;
	if (have("docker", ["info"])) {
		kind = "docker valkey/valkey:8-alpine";
		const name = `cerea-bus-spec-${port}`;
		launch = () => {
			spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
			spawnSync(
				"docker",
				["run", "-d", "--name", name, "-p", `127.0.0.1:${port}:6379`, "valkey/valkey:8-alpine"],
				{
					stdio: "ignore",
				}
			);
		};
		const stopIt = () => spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
		launch();
		return {
			url: `redis://127.0.0.1:${port}/1`,
			kind,
			stop: async () => void stopIt(),
			restart: async () => {
				stopIt();
				launch();
			},
		};
	}
	const bin = ["valkey-server", "redis-server"].find((b) => have("which", [b]));
	if (!bin) return null;
	kind = `${bin} (binary on PATH)`;
	launch = () => {
		child = spawn(
			bin,
			["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"],
			{
				stdio: "ignore",
			}
		);
	};
	const stopIt = async () => {
		child?.kill("SIGKILL");
		await new Promise((r) => setTimeout(r, 100));
	};
	launch();
	return {
		url: `redis://127.0.0.1:${port}/1`,
		kind,
		stop: stopIt,
		restart: async () => (await stopIt(), launch()),
	};
}

let server: Server | null = null;
beforeAll(async () => {
	server = await startServer();
	if (server) await new Promise((r) => setTimeout(r, 800));
	console.info(
		`[valkey integration] ${server ? `running against ${server.kind}` : "NOT RUN: no docker and no valkey-server/redis-server"}`
	);
}, 60_000);
afterAll(async () => server?.stop());

describe("Bus over a real Valkey", () => {
	it("delivers a doorbell between two processes, and not twice to the sender", async () => {
		if (!server) return;
		const a = new Bus(createValkeyTransport(server.url));
		const b = new Bus(createValkeyTransport(server.url));
		try {
			await until(() => a.isUp() && b.isUp());
			const onA = vi.fn();
			const onB = vi.fn();
			a.subscribe("abort", onA);
			b.subscribe("abort", onB);
			await new Promise((r) => setTimeout(r, 200)); // the SUBSCRIBE reaches the server
			a.publish("abort");
			await until(() => onB.mock.calls.length >= 1);
			await new Promise((r) => setTimeout(r, 200));
			expect(onB).toHaveBeenCalledTimes(1);
			expect(onA).toHaveBeenCalledTimes(1);
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	}, 30_000);

	it("goes down with the server, comes back with it, and rings again afterwards", async () => {
		if (!server?.restart) return;
		const a = new Bus(createValkeyTransport(server.url));
		const b = new Bus(createValkeyTransport(server.url));
		try {
			await until(() => a.isUp() && b.isUp());
			const onB = vi.fn();
			b.subscribe("live", onB);
			await new Promise((r) => setTimeout(r, 200));
			await server.restart();
			await until(() => !b.isUp(), 15_000);
			expect(() => a.publish("live")).not.toThrow(); // never throws into a caller
			await until(() => a.isUp() && b.isUp(), 30_000);
			await new Promise((r) => setTimeout(r, 300));
			const before = onB.mock.calls.length;
			a.publish("live");
			await until(() => onB.mock.calls.length > before);
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	}, 90_000);

	it("does not resubscribe a channel that was unsubscribed during an outage", async () => {
		if (!server?.restart) return;
		const b = new Bus(createValkeyTransport(server.url));
		const probe = new Redis(server.url, { lazyConnect: true, maxRetriesPerRequest: 3 });
		try {
			await until(() => b.isUp());
			const off = b.subscribe("gone", vi.fn());
			const keep = b.subscribe("kept", vi.fn());
			await new Promise((r) => setTimeout(r, 200));
			await server.restart();
			await until(() => !b.isUp(), 15_000);
			off(); // the connection is down: nobody can send the UNSUBSCRIBE now
			await until(() => b.isUp(), 30_000);
			await new Promise((r) => setTimeout(r, 300));
			await probe.connect();
			const counts = await probe.pubsub("NUMSUB", "cerea:bus:gone", "cerea:bus:kept");
			expect(counts).toEqual(["cerea:bus:gone", 0, "cerea:bus:kept", 1]);
			keep();
		} finally {
			probe.disconnect();
			await b.close();
		}
	}, 90_000);
});

describe("keys beside the bus, on a real Valkey", () => {
	it("keeps a hash's latest fields until they are deleted or expire", async (ctx) => {
		if (!server) return ctx.skip();
		const transport = createValkeyTransport(server.url);
		const bus = new Bus(transport);
		await until(() => bus.isUp() && bus.keys() !== null);
		const key = `cerea:draft:spec:${Date.now()}`;
		await until(() => transport.isUp());
		await new Promise((r) => setTimeout(r, 200));
		const keys = bus.keys();
		if (!keys) throw new Error("no keys");
		await keys.hashSet(key, "a", "one", 60_000);
		await keys.hashSet(key, "a", "two", 60_000);
		await keys.hashSet(key, "b", "three", 60_000);
		expect(await keys.hashGetAll(key)).toEqual({ a: "two", b: "three" });
		await keys.hashDelete(key, ["a"]);
		expect(await keys.hashGetAll(key)).toEqual({ b: "three" });
		await keys.hashDelete(key);
		expect(await keys.hashGetAll(key)).toEqual({});
		await keys.hashSet(key, "c", "brief", 100);
		await new Promise((r) => setTimeout(r, 300));
		expect(await keys.hashGetAll(key)).toEqual({});
		await bus.close();
	});
});
