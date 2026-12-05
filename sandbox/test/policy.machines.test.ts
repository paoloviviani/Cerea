/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion -- tests over Docker bodies and rows they have just made */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	authorize,
	validateMachineCreate,
	type PolicyConfig,
	type PolicyDeps,
} from "../src/socket-proxy/policy.ts";
import { machineContainerSpec } from "../src/manager/spec.ts";
import { testConfig } from "./fakes.ts";

const config = testConfig({ SANDBOX_MACHINES_ENABLED: "true" });
const m = config.machines;
const cfg: PolicyConfig = {
	instance: "unit",
	runtimes: ["runc"], // development runc is allowed for class E: it must never reach class P
	images: [config.execImage],
	machineImages: [m.image],
	machineNetwork: m.network,
	machineEgressProxy: m.egressProxyUrl,
	machineMax: { memoryMb: m.memoryMb, cpus: m.cpus, pids: m.pids, shmMb: m.shmMb },
};
const ID = "a".repeat(24);
const VOL = `cerea-sbx-vol-${ID}`;
const managed = {
	"cerea.sandbox": "1",
	"cerea.sandbox.instance": "unit",
	"cerea.sandbox.kind": "machine",
};
const deps: PolicyDeps = {
	async containerInfo() {
		return null;
	},
	async execContainer() {
		return null;
	},
	async volumeInfo(name) {
		if (name === VOL) return { name, labels: managed };
		if (name === `cerea-sbx-vol-${"b".repeat(24)}`) return { name, labels: {} };
		return null;
	},
};
const good = () => machineContainerSpec(config, { id: ID, owner: "u1", volume: VOL }, undefined);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const host = (b: Record<string, any>) => b.HostConfig as Record<string, any>;

describe("class P create policy", () => {
	it("accepts the manager's own machine spec, with and without the enrolment code", () => {
		assert.equal(validateMachineCreate(good(), cfg), null);
		const withCode = machineContainerSpec(
			config,
			{ id: ID, owner: "u1", volume: VOL },
			{
				code: "cenrol_" + "x".repeat(40),
				url: "https://cerea.example.org",
			}
		);
		assert.equal(validateMachineCreate(withCode, cfg), null);
	});

	it("never accepts any runtime but runsc, even when the proxy allows runc for class E", () => {
		for (const rt of ["runc", "io.containerd.runc.v2", "", "RUNSC", "runsc "]) {
			const b = clone(good());
			host(b).Runtime = rt;
			assert.match(validateMachineCreate(b, cfg) ?? "", /runsc/, `runtime ${JSON.stringify(rt)}`);
		}
		const none = clone(good());
		delete host(none).Runtime;
		assert.match(validateMachineCreate(none, cfg) ?? "", /runsc/);
	});

	it("refuses the host network, a bind mount, a socket mount, devices and privileges", () => {
		const cases: [string, (b: Record<string, any>) => void][] = [
			["host network", (b) => (host(b).NetworkMode = "host")],
			["default bridge", (b) => (host(b).NetworkMode = "bridge")],
			["no network", (b) => (host(b).NetworkMode = "none")],
			["a bind", (b) => (host(b).Mounts = [{ Type: "bind", Source: "/", Target: "/host" }])],
			[
				"the socket",
				(b) =>
					(host(b).Mounts = [
						{ Type: "bind", Source: "/var/run/docker.sock", Target: "/var/run/docker.sock" },
					]),
			],
			["another volume", (b) => (host(b).Mounts[0].Source = `cerea-sbx-vol-${"c".repeat(24)}`)],
			["a second mount", (b) => host(b).Mounts.push({ Type: "volume", Source: VOL, Target: "/x" })],
			["a wrong target", (b) => (host(b).Mounts[0].Target = "/")],
			["Binds", (b) => (host(b).Binds = ["/:/host"])],
			["Devices", (b) => (host(b).Devices = [{ PathOnHost: "/dev/sda" }])],
			["privileged", (b) => (host(b).Privileged = true)],
			["a capability kept", (b) => (host(b).CapDrop = [])],
			["a writable rootfs", (b) => (host(b).ReadonlyRootfs = false)],
			["seccomp off", (b) => (host(b).SecurityOpt = ["no-new-privileges", "seccomp=unconfined"])],
			["root", (b) => (b.User = "0:0")],
			["too much memory", (b) => ((host(b).Memory = 2 ** 40), (host(b).MemorySwap = 2 ** 40))],
			["pid host", (b) => (host(b).PidMode = "host")],
			["an extra env var", (b) => b.Env.push("LD_PRELOAD=/x")],
			["a rewired proxy", (b) => b.Env.push("HTTPS_PROXY=http://evil:3128")],
			["a custom command", (b) => (b.Cmd = ["sh"])],
			["a foreign image", (b) => (b.Image = "alpine")],
			["a tmpfs of its own", (b) => (host(b).Tmpfs["/etc"] = "rw")],
		];
		for (const [what, mutate] of cases) {
			const b = clone(good()) as Record<string, any>;
			mutate(b);
			// the rewired-proxy case replaces rather than adds: drop the original so the check sees it
			assert.notEqual(validateMachineCreate(b, cfg), null, `${what} must be refused`);
		}
	});

	it("refuses every machine when the proxy was not told to allow them", () => {
		const off: PolicyConfig = { instance: "unit", runtimes: ["runsc"], images: [config.execImage] };
		assert.match(validateMachineCreate(good(), off) ?? "", /not enabled/);
	});

	it("authorize: a machine create goes through, a bad one does not", async () => {
		const ok = await authorize(
			"POST",
			`/containers/create?name=cerea-sbx-m-${ID}`,
			good(),
			cfg,
			deps
		);
		assert.equal(ok.allow, true);
		const bad = clone(good());
		host(bad).Runtime = "runc";
		const v = await authorize("POST", `/containers/create?name=cerea-sbx-m-${ID}`, bad, cfg, deps);
		assert.equal(v.allow, false);
	});
});

describe("volume policy (label scoping)", () => {
	const body = { Name: VOL, Driver: "local", Labels: managed };
	it("creates only a managed machine volume", async () => {
		assert.equal((await authorize("POST", "/volumes/create", body, cfg, deps)).allow, true);
		for (const bad of [
			{ ...body, Name: "data" },
			{ ...body, Labels: {} },
			{ ...body, Labels: { ...managed, "cerea.sandbox.instance": "elsewhere" } },
			{ ...body, Driver: "nfs" },
			{ ...body, DriverOpts: { type: "nfs", device: ":/" } },
		]) {
			assert.equal((await authorize("POST", "/volumes/create", bad, cfg, deps)).allow, false);
		}
	});
	it("inspects and removes only managed volumes; others look absent or refused", async () => {
		assert.equal((await authorize("GET", `/volumes/${VOL}`, undefined, cfg, deps)).allow, true);
		assert.equal((await authorize("DELETE", `/volumes/${VOL}`, undefined, cfg, deps)).allow, true);
		const unlabelled = await authorize(
			"DELETE",
			`/volumes/cerea-sbx-vol-${"b".repeat(24)}`,
			undefined,
			cfg,
			deps
		);
		assert.equal(unlabelled.allow, false);
		const foreign = await authorize("DELETE", "/volumes/postgres_data", undefined, cfg, deps);
		assert.equal(foreign.allow, false);
		const missing = await authorize(
			"DELETE",
			`/volumes/cerea-sbx-vol-${"d".repeat(24)}`,
			undefined,
			cfg,
			deps
		);
		assert.equal(missing.allow, false);
	});
	it("a listing is always restricted to this instance's labels", async () => {
		const v = await authorize("GET", "/volumes", undefined, cfg, deps);
		assert.equal(v.allow, true);
		if (v.allow) {
			assert.match(decodeURIComponent(v.path), /cerea\.sandbox=1/);
			assert.match(decodeURIComponent(v.path), /cerea\.sandbox\.instance=unit/);
		}
	});
	it("volumes are refused outright on a proxy without machines", async () => {
		const off: PolicyConfig = { instance: "unit", runtimes: ["runsc"], images: [config.execImage] };
		assert.equal((await authorize("POST", "/volumes/create", body, off, deps)).allow, false);
		assert.equal((await authorize("GET", "/volumes", undefined, off, deps)).allow, false);
	});
});

describe("class P image inspect", () => {
	it("lets the manager read only the configured machine image, and only with GET", async () => {
		const ask = (method: string, path: string) => authorize(method, path, undefined, cfg, deps);
		assert.equal((await ask("GET", `/images/${m.image}/json`)).allow, true);
		assert.equal((await ask("GET", "/images/alpine/json")).allow, false);
		assert.equal((await ask("DELETE", `/images/${m.image}`)).allow, false);
		assert.equal((await ask("POST", `/images/${m.image}/json`)).allow, false);
	});
});
