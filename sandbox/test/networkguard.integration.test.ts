/**
 * C241: the manager refuses to start a cloud environment on a machines network that is not isolated.
 * Against a real Docker daemon, through the real socket proxy (the narrow network-inspect rule): the
 * kit's own network is isolated and the guard lets the manager on; a network made without the isolated
 * option is refused with the operator-facing error and a health line; the proxy answers nothing else
 * about networks. Off unless SANDBOX_INTEGRATION=1 (needs the egress image, like network.integration).
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { DockerClient } from "../src/manager/docker.ts";
import { MemoryAudit } from "../src/manager/audit.ts";
import { MachineManager } from "../src/manager/machines.ts";
import { createProxy } from "../src/socket-proxy/server.ts";
import { HttpError } from "../src/shared/http.ts";
import { bringUp, docker, type MachinesNet } from "./machinesNet.ts";
import { testConfig } from "./fakes.ts";

const enabled = process.env.SANDBOX_INTEGRATION === "1";

describe("the manager checks that the machines network is isolated", { skip: !enabled }, () => {
	let n: MachinesNet;
	let server: ReturnType<ReturnType<typeof createProxy>["listen"]>;
	let client: DockerClient;
	const plain = `c241-plain-${process.pid}`;
	const proxyFor = (network: string) => {
		const p = createProxy(
			{ socketPath: "/var/run/docker.sock" },
			{
				instance: "c241",
				runtimes: ["runsc"],
				images: ["img"],
				machineImages: ["galopin-hosted:test"],
				machineNetwork: network,
				machineEgressProxy: "http://172.31.250.2:3128",
				machineMax: { memoryMb: 4096, cpus: 2, pids: 1024, shmMb: 512 },
			}
		);
		return p;
	};
	const managerOn = async (network: string) => {
		const s = proxyFor(network).listen(0, "127.0.0.1");
		await new Promise((r) => s.once("listening", r));
		const c = new DockerClient({
			url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
		});
		const config = testConfig({
			SANDBOX_MACHINES_ENABLED: "true",
			SANDBOX_MACHINES_NETWORK: network,
		});
		const m = new MachineManager({ config, docker: c, audit: new MemoryAudit() });
		return { s, c, m };
	};

	before(() => {
		n = bringUp({ tag: "guard" });
		const r = docker(["network", "create", "--internal", plain]);
		assert.equal(r.code, 0, r.out);
	});
	after(() => {
		server?.close();
		docker(["network", "rm", plain]);
		n?.down();
	});

	it("the kit's network is isolated: the guard lets the manager on", async () => {
		const { s, c, m } = await managerOn(n.network);
		server = s;
		client = c;
		const net = await client.inspectNetwork(n.network);
		assert.equal(net?.Options?.["com.docker.network.bridge.gateway_mode_ipv4"], "isolated");
		assert.deepEqual(await m.networkState(), { ok: true, reason: "isolated" });
		s.close();
	});

	it("a machines network without the isolated option is refused, with a health line", async () => {
		const { s, m } = await managerOn(plain);
		await m.adopt();
		await assert.rejects(
			m.create({ owner: "u1", environment: "a1".repeat(12) }),
			(e: HttpError) =>
				e.code === "network_not_isolated" &&
				e.message.includes(plain) &&
				e.message.includes("docs/cloud-environments.md")
		);
		const h = await m.health();
		assert.equal(h.network_isolated, false);
		assert.equal(h.network_check, "not_isolated");
		s.close();
	});

	it("a network that does not exist is refused too", async () => {
		const { s, m } = await managerOn(`c241-absent-${process.pid}`);
		assert.deepEqual(await m.networkState(), { ok: false, reason: "missing" });
		s.close();
	});

	it("the proxy answers a look at the machines network and nothing else about networks", async () => {
		const s = proxyFor(n.network).listen(0, "127.0.0.1");
		await new Promise((r) => s.once("listening", r));
		const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
		const code = async (method: string, path: string) =>
			(await fetch(base + path, { method })).status;
		assert.equal(await code("GET", `/networks/${n.network}`), 200);
		assert.equal(await code("GET", "/networks/bridge"), 403);
		assert.equal(await code("GET", "/networks"), 403);
		assert.equal(await code("DELETE", `/networks/${n.network}`), 403);
		assert.equal(await code("POST", `/networks/${n.network}/disconnect`), 403);
		s.close();
	});
});
