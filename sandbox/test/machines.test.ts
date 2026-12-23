/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion -- tests over Docker bodies and rows they have just made */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createApi } from "../src/manager/api.ts";
import { MemoryAudit } from "../src/manager/audit.ts";
import { P_RUNTIME } from "../src/manager/config.ts";
import { LeaseManager } from "../src/manager/leases.ts";
import {
	CREATING_WINDOW_MS,
	MachineManager,
	machineContainerName,
	versionOfTag,
} from "../src/manager/machines.ts";
import { HttpError } from "../src/shared/http.ts";
import { FakeDocker, TOKEN, testConfig } from "./fakes.ts";

const E1 = "a1".repeat(12);
const E2 = "b2".repeat(12);
const E3 = "c3".repeat(12);
const E4 = "d4".repeat(12);
const ENROL = { code: "cenrol_" + "a".repeat(43), url: "https://cerea.example.org" };

function setup(extra: Record<string, string> = {}, now = () => Date.now()) {
	const docker = new FakeDocker();
	const audit = new MemoryAudit();
	const config = testConfig({ SANDBOX_MACHINES_ENABLED: "true", ...extra });
	const machines = new MachineManager({ config, docker, audit, now });
	const leases = new LeaseManager({ config, docker, audit, now });
	return { docker, audit, config, machines, leases };
}
async function ready(extra: Record<string, string> = {}, now?: () => number) {
	const s = setup(extra, now);
	await s.machines.adopt();
	return s;
}
const hostOf = (spec: Record<string, unknown>) => spec.HostConfig as Record<string, any>;
const actions = (a: MemoryAudit) => a.records.map((r) => `${r.action}:${r.outcome}`);

describe("class P: gVisor is mandatory", () => {
	it("creates under runsc even when the operator allowed runc for class E", async () => {
		const s = await ready({ SANDBOX_RUNTIME: "runc", SANDBOX_ALLOW_RUNC: "true" });
		await s.machines.create({ owner: "u1", environment: E1 });
		assert.equal(hostOf(s.docker.created[0].spec).Runtime, "runsc");
		assert.equal(P_RUNTIME, "runsc");
	});
	it("refuses to start when runsc is not registered, and never falls back to runc", async () => {
		const s = await ready();
		s.docker.runtimeList = ["runc", "io.containerd.runc.v2"];
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E1 }),
			(e: HttpError) => e.code === "runsc_unavailable"
		);
		assert.equal(s.docker.created.length, 0);
		assert.equal(s.docker.volumes.size, 0);
		assert.ok(actions(s.audit).includes("machine.create:denied"));
	});
	it("refuses a start of a stopped machine when runsc has gone away", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.stop("u1", E1);
		s.docker.runtimeList = ["runc"];
		await assert.rejects(
			s.machines.start("u1", E1),
			(e: HttpError) => e.code === "runsc_unavailable"
		);
	});
	it("an unreadable daemon info counts as no runsc", async () => {
		const s = await ready();
		s.docker.runtimes = async () => {
			throw new Error("down");
		};
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E1 }),
			(e: HttpError) => e.code === "runsc_unavailable"
		);
	});
	it("no environment variable changes the runtime of a machine", async () => {
		for (const env of [
			{ SANDBOX_RUNTIME: "runc", SANDBOX_ALLOW_RUNC: "true" },
			{
				SANDBOX_MACHINE_RUNTIME: "runc",
				SANDBOX_RUNTIME_P: "runc",
				SANDBOX_DEBUG: "true",
				NODE_ENV: "test",
			},
		] as Record<string, string>[]) {
			const s = await ready(env);
			await s.machines.create({ owner: "u1", environment: E1 });
			assert.equal(hostOf(s.docker.created[0].spec).Runtime, "runsc");
		}
	});
});

describe("class P: lifecycle", () => {
	it("is off unless SANDBOX_MACHINES_ENABLED", async () => {
		const s = setup({ SANDBOX_MACHINES_ENABLED: "" });
		await s.machines.adopt();
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E1 }),
			(e: HttpError) => e.status === 403
		);
		assert.equal(s.docker.created.length, 0);
	});
	it("leases one machine per owner with its own volume, labelled as the manager's", async () => {
		const s = await ready();
		const env = await s.machines.create({ owner: "u1", environment: E1 });
		assert.equal(env.state, "running");
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E1 }),
			(e: HttpError) => e.status === 409
		);
		const spec = s.docker.created[0].spec;
		const labels = spec.Labels as Record<string, string>;
		assert.equal(labels["cerea.sandbox"], "1");
		assert.equal(labels["cerea.sandbox.instance"], "unit");
		assert.equal(labels["cerea.sandbox.kind"], "machine");
		assert.equal(labels["cerea.sandbox.owner"], "u1");
		const vol = [...s.docker.volumes.values()][0];
		assert.equal(vol.Labels?.["cerea.sandbox"], "1");
		assert.deepEqual(hostOf(spec).Mounts, [
			{ Type: "volume", Source: vol.Name, Target: "/home/galopin", ReadOnly: false },
		]);
		await s.machines.create({ owner: "u2", environment: E2 });
		assert.equal(s.docker.volumes.size, 2);
	});
	it("has no docker socket, host mounts, devices or privileges, and only the egress network", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		const h = hostOf(s.docker.created[0].spec);
		assert.equal(h.NetworkMode, s.config.machines.network);
		assert.equal(h.Privileged, false);
		assert.equal(h.ReadonlyRootfs, true);
		assert.deepEqual(h.CapDrop, ["ALL"]);
		assert.equal(h.Binds, undefined);
		assert.equal(h.Devices, undefined);
		assert.equal(h.Mounts.length, 1);
		assert.equal(h.Mounts[0].Type, "volume");
	});
	it("applies the operator's limits, and a request cannot name its own", async () => {
		const s = await ready({
			SANDBOX_MACHINE_MEMORY_MB: "2048",
			SANDBOX_MACHINE_CPUS: "1.5",
			SANDBOX_MACHINE_PIDS: "300",
			SANDBOX_MACHINE_SHM_MB: "128",
		});
		await s.machines.create({ owner: "u1", environment: E1 });
		const h = hostOf(s.docker.created[0].spec);
		assert.equal(h.Memory, 2048 * 1024 * 1024);
		assert.equal(h.MemorySwap, h.Memory);
		assert.equal(h.NanoCpus, 1.5e9);
		assert.equal(h.PidsLimit, 300);
		assert.equal(h.ShmSize, 128 * 1024 * 1024);
		const api = await serve(s);
		try {
			const r = await api.call("POST", "/v1/leases", {
				kind: "machine",
				owner: "u2",
				environment: E1,
				limits: { memory_mb: 99999 },
			});
			assert.equal(r.status, 400);
		} finally {
			api.close();
		}
	});
	it("sends HTTP(S) only to the egress proxy", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		const env = s.docker.created[0].spec.Env as string[];
		assert.ok(env.includes(`HTTPS_PROXY=${s.config.machines.egressProxyUrl}`));
		assert.ok(env.includes(`HTTP_PROXY=${s.config.machines.egressProxyUrl}`));
		assert.ok(env.includes(`ALL_PROXY=${s.config.machines.egressProxyUrl}`));
		assert.ok(env.includes(`all_proxy=${s.config.machines.egressProxyUrl}`));
		assert.ok(env.includes("NODE_USE_ENV_PROXY=1"));
	});
	it("stop removes the container and keeps the volume; start brings a fresh container back on it", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		const volume = [...s.docker.volumes.keys()][0];
		s.docker.execAnswers.test = { exitCode: 0 };
		assert.equal(await s.machines.settle("u1", E1), true); // ready: stop is allowed
		await s.machines.stop("u1", E1);
		assert.equal(s.docker.containers.size, 0);
		assert.deepEqual([...s.docker.volumes.keys()], [volume]);
		const view = await s.machines.view("u1", E1);
		assert.equal(view.state, "stopped");
		await s.machines.start("u1", E1);
		assert.equal(s.docker.created.length, 3); // enrolment container, settled one, restarted one
		assert.equal(hostOf(s.docker.created[2].spec).Mounts[0].Source, volume);
		// the restarted container carries no enrolment code: it was not asked for one
		assert.ok(
			!(s.docker.created[2].spec.Env as string[]).some((e) => e.startsWith("GALOPIN_ENROL_CODE"))
		);
	});
	it("delete removes the container and the volume, and the owner has no machine afterwards", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.delete("u1", E1);
		assert.equal(s.docker.containers.size, 0);
		assert.equal(s.docker.volumes.size, 0);
		await assert.rejects(s.machines.view("u1", E1), (e: HttpError) => e.status === 404);
		await s.machines.create({ owner: "u1", environment: E1 }); // can be made again
	});
	it("a failed start leaves nothing behind", async () => {
		const s = await ready();
		s.docker.failCreate = true;
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E1 }),
			(e: HttpError) => e.code === "sandbox_start_failed"
		);
		assert.equal(s.docker.volumes.size, 0);
		assert.deepEqual(s.machines.keys(), []);
	});
	it("a failed start whose volume cannot be removed stays listed, so that it can be deleted", async () => {
		const s = await ready();
		s.docker.failCreate = true;
		const remove = s.docker.removeVolume.bind(s.docker);
		s.docker.removeVolume = async () => {
			throw new Error("in use");
		};
		await assert.rejects(s.machines.create({ owner: "u1", environment: E1 }));
		assert.equal((await s.machines.list("u1", false)).length, 1);
		s.docker.removeVolume = remove;
		await s.machines.delete("u1", E1);
		assert.equal(s.docker.volumes.size, 0);
		assert.deepEqual(s.machines.keys(), []);
	});
	it("a container made by a create that timed out is found by its name and removed", async () => {
		const s = await ready();
		const name = machineContainerName(E1);
		const make = s.docker.createContainer.bind(s.docker);
		s.docker.createContainer = async (n, spec) => {
			const id = await make(n, spec);
			// the runtime made it and knows it by name; its id never arrived
			s.docker.containers.set(n, s.docker.containers.get(id)!);
			s.docker.containers.delete(id);
			throw new Error("timed out");
		};
		await assert.rejects(s.machines.create({ owner: "u1", environment: E1 }));
		assert.ok(s.docker.removed.includes(name));
		assert.equal(s.docker.volumes.size, 0);
		assert.deepEqual(s.machines.keys(), []);
	});
	it("a failed create leaves alone a container of that name that is not its own, and its volume", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		const [id] = [...s.docker.containers.keys()];
		const name = machineContainerName(E1);
		s.docker.containers.set(name, s.docker.containers.get(id)!);
		s.docker.containers.delete(id);
		s.docker.failCreate = true; // the name is taken
		await assert.rejects(s.machines.create({ owner: "u2", environment: E1 }));
		assert.ok(s.docker.containers.has(name));
		assert.equal(s.docker.volumes.size, 1);
	});
	it("caps the number of machines", async () => {
		const s = await ready({ SANDBOX_MACHINES_MAX: "1" });
		await s.machines.create({ owner: "u1", environment: E1 });
		await assert.rejects(
			s.machines.create({ owner: "u2", environment: E2 }),
			(e: HttpError) => e.status === 429
		);
	});
	it("reports disk usage, remembers it at a stop, and refuses a start above the disk limit", async () => {
		const s = await ready({ SANDBOX_MACHINE_DISK_MB: "256" });
		await s.machines.create({ owner: "u1", environment: E1 });
		s.docker.execAnswers.du = { stdout: Buffer.from(`${100 * 1024}\t/home/galopin\n`) };
		assert.equal((await s.machines.view("u1", E1)).usage.disk_mb, 100);
		await s.machines.stop("u1", E1);
		await s.machines.start("u1", E1); // 100 MB of 256: fine
		s.docker.execAnswers.du = { stdout: Buffer.from(`${300 * 1024}\t/home/galopin\n`) };
		await s.machines.stop("u1", E1); // reads 300 MB on the way out
		assert.equal((await s.machines.view("u1", E1)).usage.disk_mb, 300);
		await assert.rejects(s.machines.start("u1", E1), (e: HttpError) => e.code === "disk_full");
		assert.ok(actions(s.audit).includes("machine.start:denied"));
		assert.equal(s.docker.containers.size, 0);
	});
	it("a container that exited by itself shows as stopped, and a start replaces it", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		const id = [...s.docker.containers.keys()][0];
		s.docker.containers.get(id)!.State = { Running: false, OOMKilled: true };
		const ended = await s.machines.view("u1", E1, false);
		assert.equal(ended.state, "stopped");
		assert.equal(ended.exited, true);
		assert.ok(actions(s.audit).includes("machine.exited:success"));
		await s.machines.adopt(); // a manager restart still knows
		assert.equal((await s.machines.view("u1", E1, false)).exited, true);
		await s.machines.start("u1", E1);
		const again = await s.machines.view("u1", E1, false);
		assert.equal(again.state, "running");
		assert.equal(again.exited, false);
		assert.ok(s.docker.removed.includes(id));
		assert.equal(s.docker.containers.size, 1);
	});
	it("one that ended by itself still says so when its start fails, and a stop does not", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		const id = [...s.docker.containers.keys()][0];
		s.docker.containers.get(id)!.State = { Running: false };
		assert.equal((await s.machines.view("u1", E1, false)).exited, true);
		const make = s.docker.createContainer.bind(s.docker);
		s.docker.createContainer = async () => {
			throw new Error("no room");
		};
		await assert.rejects(s.machines.start("u1", E1));
		assert.equal(s.docker.containers.size, 0);
		assert.equal((await s.machines.view("u1", E1, false)).exited, true);
		s.docker.createContainer = make;
		await s.machines.start("u1", E1);
		await s.machines.stop("u1", E1);
		const stopped = await s.machines.view("u1", E1, false);
		assert.deepEqual([stopped.state, stopped.exited], ["stopped", false]);
	});
	it("a start of a running machine changes nothing", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.start("u1", E1);
		assert.equal(s.docker.created.length, 1);
	});
});

describe("class P: the enrolment code", () => {
	it("is given only to the first container, and only in a valid form", async () => {
		const s = await ready();
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E1, enrolment: { code: "x", url: ENROL.url } }),
			(e: HttpError) => e.code === "bad_enrolment"
		);
		await assert.rejects(
			s.machines.create({
				owner: "u1",
				environment: E1,
				enrolment: { code: ENROL.code, url: "file:///etc/passwd" },
			}),
			(e: HttpError) => e.code === "bad_enrolment"
		);
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		const env = s.docker.created[0].spec.Env as string[];
		assert.ok(env.includes(`GALOPIN_ENROL_CODE=${ENROL.code}`));
		assert.ok(env.includes(`GALOPIN_CEREA_URL=${ENROL.url}`));
	});
	it("is gone from the container's environment once galopin has enrolled", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		// not enrolled yet: nothing changes
		s.docker.execAnswers.test = { exitCode: 1 };
		assert.equal(await s.machines.settle("u1", E1), false);
		assert.equal(s.docker.created.length, 1);
		// galopin wrote its credential file
		s.docker.execAnswers.test = { exitCode: 0 };
		assert.equal(await s.machines.settle("u1", E1), true);
		assert.equal(s.docker.created.length, 2);
		const after = s.docker.created[1].spec.Env as string[];
		assert.ok(!after.some((e) => e.includes("ENROL_CODE") || e.includes(ENROL.code)));
		assert.ok(!after.some((e) => e.startsWith("GALOPIN_CEREA_URL")));
		// the old container, which had the code, is removed
		assert.equal(s.docker.containers.size, 1);
		const live = [...s.docker.containers.values()][0];
		assert.ok(!(live.Config?.Env ?? []).some((e) => e.includes(ENROL.code)));
		assert.equal((await s.machines.view("u1", E1)).enrolment_in_env, false);
		assert.ok(actions(s.audit).includes("machine.settle:success"));
		// and the audit log never held the code
		assert.ok(!JSON.stringify(s.audit.records).includes(ENROL.code));
	});
	it("a status read while the container is swapped still says running, never stopped", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		s.docker.execAnswers.test = { exitCode: 0 };
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => (release = r));
		s.docker.start = async () => {
			await gate;
		};
		const settling = s.machines.settle("u1", E1);
		// wait until the old container is gone and the new one is held at start
		while (s.docker.created.length < 2) await new Promise((r) => setTimeout(r, 5));
		const mid = await s.machines.view("u1", E1);
		assert.equal(mid.state, "running");
		assert.equal(mid.enrolment_in_env, true);
		release();
		assert.equal(await settling, true);
		assert.equal((await s.machines.view("u1", E1)).state, "running");
		assert.equal((await s.machines.view("u1", E1)).enrolment_in_env, false);
	});
	it("a swap whose new container cannot start leaves it stopped by nobody, not by the idle timer", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		s.docker.execAnswers.test = { exitCode: 0 };
		s.docker.createContainer = async () => {
			throw new Error("no room");
		};
		assert.equal(await s.machines.settle("u1", E1), false);
		const v = await s.machines.view("u1", E1, false);
		assert.deepEqual([v.state, v.exited], ["stopped", true]);
	});
	it("settleAll replaces only the machines that carry a code and have enrolled", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		await s.machines.create({ owner: "u2", environment: E2 });
		s.docker.execAnswers.test = { exitCode: 1 };
		assert.equal(await s.machines.settleAll(), 0);
		s.docker.execAnswers.test = { exitCode: 0 };
		assert.equal(await s.machines.settleAll(), 1);
		assert.equal(await s.machines.settleAll(), 0); // nothing left to settle
		assert.equal((await s.machines.view("u1", E1, false)).enrolment_in_env, false);
	});
	it("the reaper settles a freshly enrolled machine", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		s.docker.execAnswers.test = { exitCode: 0 };
		assert.deepEqual(await s.machines.reap(), { settled: 1, stopped: 0 });
	});
});

describe("class P: stop and delete while the machine is being created (C235)", () => {
	const enrolled = (s: { docker: FakeDocker }) => (s.docker.execAnswers.test = { exitCode: 0 });
	it("refuses stop and delete with 409 environment_busy until galopin has enrolled and the container is swapped", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		for (const act of [() => s.machines.stop("u1", E1), () => s.machines.delete("u1", E1)]) {
			await assert.rejects(
				act(),
				(e: HttpError) => e.status === 409 && e.code === "environment_busy"
			);
		}
		// nothing moved: still running with its code, volume and container in place
		assert.equal((await s.machines.view("u1", E1)).state, "running");
		assert.equal(s.docker.containers.size, 1);
		assert.equal(s.docker.volumes.size, 1);
		// enrolled but not yet swapped: still creating
		enrolled(s);
		await assert.rejects(
			s.machines.stop("u1", E1),
			(e: HttpError) => e.code === "environment_busy"
		);
		assert.equal(await s.machines.settle("u1", E1), true);
		await s.machines.stop("u1", E1); // ready: works
		await s.machines.delete("u1", E1);
		assert.equal(s.docker.volumes.size, 0);
	});
	it("refuses while the container is being swapped, and delete right after ready is clean", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		enrolled(s);
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => (release = r));
		const realStart = s.docker.start.bind(s.docker);
		s.docker.start = async () => {
			await gate;
			return realStart();
		};
		const settling = s.machines.settle("u1", E1);
		while (s.docker.created.length < 2) await new Promise((r) => setTimeout(r, 5));
		for (const act of [() => s.machines.stop("u1", E1), () => s.machines.delete("u1", E1)]) {
			await assert.rejects(act(), (e: HttpError) => e.status === 409);
		}
		release();
		assert.equal(await settling, true);
		await s.machines.delete("u1", E1);
		assert.equal(s.docker.containers.size, 0);
		assert.equal(s.docker.volumes.size, 0);
	});
	it("the machine view says it is being created, so Cerea can say so before it takes anything away", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		assert.equal((await s.machines.view("u1", E1)).creating, true);
		enrolled(s);
		await s.machines.settle("u1", E1);
		assert.equal((await s.machines.view("u1", E1)).creating, false);
		await s.machines.stop("u1", E1);
		assert.equal((await s.machines.view("u1", E1)).creating, false);
	});
	it("a creation that failed is not trapped: an exited container, or one past the code's ten minutes, can be deleted", async () => {
		let t = 1_000_000_000_000;
		const s = await ready({}, () => t);
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		// galopin could not enrol and the container exited
		for (const c of s.docker.containers.values()) c.State = { Running: false };
		await s.machines.delete("u1", E1);
		assert.equal(s.docker.volumes.size, 0);
		// a container that stays up but never enrols: the code has expired
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL });
		await assert.rejects(
			s.machines.stop("u1", E1),
			(e: HttpError) => e.code === "environment_busy"
		);
		t += CREATING_WINDOW_MS + 1;
		await s.machines.stop("u1", E1);
		await s.machines.delete("u1", E1);
		assert.equal(s.docker.volumes.size, 0);
	});
	it("stop then delete of a ready machine, and a restart that never enrolled, are not refused", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 }); // no code: nothing to wait for
		await s.machines.stop("u1", E1);
		await s.machines.delete("u1", E1);
		assert.equal(s.docker.volumes.size, 0);
	});
});

describe("class P: idle stop", () => {
	it("stops a machine with no galopin activity for the configured minutes, keeping the volume", async () => {
		let t = 1_000_000_000_000;
		const s = await ready({ SANDBOX_MACHINE_IDLE_MINUTES: "30" }, () => t);
		await s.machines.create({ owner: "u1", environment: E1 });
		// galopin's activity file is 10 minutes old
		s.docker.execAnswers.stat = { stdout: Buffer.from(`${Math.floor(t / 1000) - 600}\n`) };
		t += 11 * 60_000;
		assert.deepEqual(await s.machines.reap(), { settled: 0, stopped: 0 });
		t += 25 * 60_000; // the file is now 36 minutes old
		assert.deepEqual(await s.machines.reap(), { settled: 0, stopped: 1 });
		assert.equal((await s.machines.view("u1", E1, false)).exited, false);
		assert.equal(s.docker.containers.size, 0);
		assert.equal(s.docker.volumes.size, 1);
		const rec = s.audit.records.find((r) => r.action === "machine.stop");
		assert.equal(rec?.detail?.reason, "idle");
		assert.equal(rec?.actor, "reaper");
	});
	it("fresh activity keeps a machine up", async () => {
		let t = 1_000_000_000_000;
		const s = await ready({ SANDBOX_MACHINE_IDLE_MINUTES: "30" }, () => t);
		await s.machines.create({ owner: "u1", environment: E1 });
		t += 120 * 60_000;
		s.docker.execAnswers.stat = { stdout: Buffer.from(`${Math.floor(t / 1000) - 5}\n`) };
		assert.deepEqual(await s.machines.reap(), { settled: 0, stopped: 0 });
	});
	it("with no activity file at all, the machine's own age decides", async () => {
		let t = 1_000_000_000_000;
		const s = await ready({ SANDBOX_MACHINE_IDLE_MINUTES: "30" }, () => t);
		await s.machines.create({ owner: "u1", environment: E1 });
		s.docker.execAnswers.stat = { exitCode: 1 };
		t += 29 * 60_000;
		assert.equal((await s.machines.reap()).stopped, 0);
		t += 2 * 60_000;
		assert.equal((await s.machines.reap()).stopped, 1);
	});
});

describe("class P: restarts and scoping", () => {
	it("adopts running and stopped machines from Docker's labels, and the orphan sweep leaves them alone", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.create({ owner: "u2", environment: E2 });
		await s.machines.stop("u2", E2);
		const again = new MachineManager({ config: s.config, docker: s.docker, audit: s.audit });
		assert.equal(await again.adopt(), 2);
		assert.equal((await again.view("u1", E1, false)).state, "running");
		assert.equal((await again.view("u2", E2, false)).state, "stopped");
		// a manager restart runs the exec sweep: it must not remove a hosted machine
		const removedBefore = s.docker.removed.length;
		assert.equal(await s.leases.sweepOrphans(), 0);
		assert.equal(s.docker.removed.length, removedBefore);
		assert.equal(s.docker.containers.size, 1);
	});
	it("adopt ignores volumes of another instance and unlabelled volumes", async () => {
		const s = setup();
		await s.docker.createVolume("cerea-sbx-vol-" + "1".repeat(24), {});
		await s.docker.createVolume("cerea-sbx-vol-" + "2".repeat(24), {
			"cerea.sandbox": "1",
			"cerea.sandbox.instance": "other",
			"cerea.sandbox.kind": "machine",
			"cerea.sandbox.owner": "x",
			"cerea.sandbox.lease": "2".repeat(24),
		});
		assert.equal(await s.machines.adopt(), 0);
	});
	it("a create waits for adopt: the manager never makes a second machine for an owner it has not read yet", async () => {
		const s = setup();
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E1 }),
			(e: HttpError) => e.code === "starting"
		);
	});
	it("acts only on the caller's own machine, by owner and environment id", async () => {
		const s = await ready();
		await s.machines.create({ owner: "alice", environment: E1 });
		const api = await serve(s);
		try {
			const path = `/v1/machines/${E1}`;
			assert.equal((await api.call("GET", path, undefined, "bob")).status, 404);
			assert.equal((await api.call("POST", `${path}/stop`, {}, "bob")).status, 404);
			assert.equal((await api.call("POST", `${path}/start`, {}, "bob")).status, 404);
			assert.equal((await api.call("DELETE", path, undefined, "bob")).status, 404);
			assert.equal(s.docker.containers.size, 1);
			// the list holds only the caller's own
			const bobs = (await (await api.call("GET", "/v1/machines", undefined, "bob")).json()) as any;
			assert.deepEqual(bobs.machines, []);
			const alices = (await (
				await api.call("GET", "/v1/machines", undefined, "alice")
			).json()) as any;
			assert.equal(alices.machines.length, 1);
			assert.equal((await api.call("GET", `/v1/machines/${E2}`, undefined, "alice")).status, 404);
			assert.equal(
				(await api.call("GET", "/v1/machines/not-an-id", undefined, "alice")).status,
				400
			);
			assert.equal((await api.call("GET", path, undefined, "alice")).status, 200);
			assert.equal((await api.call("POST", `${path}/stop`, {}, "alice")).status, 200);
			assert.equal((await api.call("POST", `${path}/start`, {}, "alice")).status, 200);
			assert.equal((await api.call("DELETE", path, undefined, "alice")).status, 204);
			// without a token nothing answers
			assert.equal((await api.call("GET", "/v1/machines", undefined, "alice", null)).status, 401);
		} finally {
			api.close();
		}
	});
	it("reports health, with runsc, without naming an owner", async () => {
		const s = await ready();
		const api = await serve(s);
		try {
			const h = (await (await api.call("GET", "/v1/health", undefined, "x", null)).json()) as any;
			assert.equal(h.machines_detail.runtime, "runsc");
			assert.equal(h.machines_detail.runsc_registered, true);
			s.docker.runtimeList = ["runc"];
			const h2 = (await (await api.call("GET", "/v1/health", undefined, "x", null)).json()) as any;
			assert.equal(h2.machines_detail.runsc_registered, false);
		} finally {
			api.close();
		}
	});
});

describe("class P: the image a restart would give", () => {
	it("reports the configured image id and version (label first, tag second) and the running id", async () => {
		const s = await ready();
		const ref = s.config.machines.image;
		s.docker.images.set(ref, {
			Id: "sha256:new",
			Config: { Labels: { "galopin.version": "0.74.0" } },
		});
		const v = await s.machines.create({ owner: "u1", environment: E1 });
		const view = (await s.machines.view("u1", (v as any).id)) as any;
		assert.deepEqual(view.image, {
			configured_id: "sha256:new",
			configured_version: "0.74.0",
			running_id: "sha256:new",
		});
	});
	it("falls back to the tag, then to null; a refused inspect is unknown, not an error", async () => {
		const s = await ready({ SANDBOX_MACHINE_IMAGE: "ghcr.io/o/galopin-hosted:0.71.0" });
		assert.equal((await s.machines.configuredImage()).version, "0.71.0");
		assert.equal(versionOfTag("ghcr.io/o/galopin-hosted:edge"), null);
		assert.equal(versionOfTag("ghcr.io/o/galopin-hosted@sha256:abc"), null);
		assert.equal(versionOfTag("localhost:5000/galopin-hosted"), null);
		s.docker.failInspectImage = true;
		const c = await s.machines.configuredImage();
		assert.equal(c.id, null);
		assert.equal(c.version, "0.71.0");
	});
	it("health names the version, not the image or its id", async () => {
		const s = await ready();
		s.docker.images.set(s.config.machines.image, {
			Id: "sha256:x",
			Config: { Labels: { "galopin.version": "0.74.0" } },
		});
		const h = (await s.machines.health()) as any;
		assert.deepEqual(h.image, { version: "0.74.0" });
	});
});

describe("class P: several environments per owner", () => {
	it("holds up to the per-user limit, each with a volume and a container of its own", async () => {
		const s = await ready({ SANDBOX_MACHINES_PER_USER: "2" });
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.create({ owner: "u1", environment: E2 });
		assert.equal(s.docker.volumes.size, 2);
		assert.equal(s.docker.containers.size, 2);
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E3 }),
			(e: HttpError) => e.status === 429 && e.code === "quota_user"
		);
		assert.equal(s.docker.volumes.size, 2);
		assert.ok(actions(s.audit).includes("machine.create:denied"));
		// another owner has a limit of their own
		await s.machines.create({ owner: "u2", environment: E3 });
		// the same id twice is a conflict, not a second machine
		await assert.rejects(
			s.machines.create({ owner: "u2", environment: E3 }),
			(e: HttpError) => e.status === 409
		);
	});
	it("defaults to three per user, and the deployment-wide maximum still applies", async () => {
		const s = await ready({ SANDBOX_MACHINES_MAX: "3" });
		assert.equal(s.config.machines.perUser, 3);
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.create({ owner: "u1", environment: E2 });
		await s.machines.create({ owner: "u2", environment: E3 });
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E4 }),
			(e: HttpError) => e.code === "quota_exceeded"
		);
	});
	it("stop, start and delete act on one environment only", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.create({ owner: "u1", environment: E2 });
		await s.machines.stop("u1", E1);
		assert.equal((await s.machines.view("u1", E1, false)).state, "stopped");
		assert.equal((await s.machines.view("u1", E2, false)).state, "running");
		await s.machines.delete("u1", E2);
		assert.equal(s.docker.volumes.size, 1);
		assert.ok(s.docker.volumes.has(`cerea-sbx-vol-${E1}`));
		await assert.rejects(s.machines.view("u1", E2), (e: HttpError) => e.status === 404);
		await s.machines.start("u1", E1);
		assert.equal((await s.machines.view("u1", E1, false)).state, "running");
		assert.equal(hostOf(s.docker.created[2].spec).Mounts[0].Source, `cerea-sbx-vol-${E1}`);
	});
	it("another owner's id is a 404, in every action", async () => {
		const s = await ready();
		await s.machines.create({ owner: "alice", environment: E1 });
		const gone = (e: HttpError) => e.status === 404;
		await assert.rejects(s.machines.view("bob", E1), gone);
		await assert.rejects(s.machines.stop("bob", E1), gone);
		await assert.rejects(s.machines.start("bob", E1), gone);
		await assert.rejects(s.machines.delete("bob", E1), gone);
		assert.equal(await s.machines.settle("bob", E1), false);
		assert.equal(s.docker.containers.size, 1);
	});
	it("a manager restart adopts every environment of an owner, and the idle reaper stops them one by one", async () => {
		let t = 1_000_000;
		const s = await ready({ SANDBOX_MACHINE_IDLE_MINUTES: "30" }, () => t);
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.create({ owner: "u1", environment: E2 });
		const again = new MachineManager({
			config: s.config,
			docker: s.docker,
			audit: s.audit,
			now: () => t,
		});
		assert.equal(await again.adopt(), 2);
		assert.deepEqual((await again.list("u1", false)).map((m) => m.id).sort(), [E1, E2]);
		assert.deepEqual(again.keys().sort(), [`u1/${E1}`, `u1/${E2}`]);
		// no activity file for either: each is stopped on its own age, volumes kept
		s.docker.execAnswers.stat = { exitCode: 1 };
		t += 31 * 60_000;
		assert.deepEqual(await again.reap(), { settled: 0, stopped: 2 });
		assert.equal(s.docker.containers.size, 0);
		assert.equal(s.docker.volumes.size, 2);
		const stops = s.audit.records.filter((r) => r.action === "machine.stop").map((r) => r.lease);
		assert.deepEqual(stops.sort(), [E1, E2]);
	});
	it("audits carry the environment id", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.create({ owner: "u1", environment: E2 });
		await s.machines.delete("u1", E2);
		const ids = s.audit.records.filter((r) => r.outcome === "success").map((r) => r.lease);
		assert.deepEqual(ids, [E1, E2, E2]);
	});
	it("a bad environment id is refused before anything is made", async () => {
		const s = await ready();
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: "../../x" }),
			(e: HttpError) => e.code === "bad_environment"
		);
		assert.equal(s.docker.volumes.size, 0);
	});
});

describe("class P: audit", () => {
	it("records every lease, start, stop and delete, with the owner and the actor, never the code", async () => {
		const s = await ready();
		await s.machines.create({ owner: "u1", environment: E1, enrolment: ENROL }, "cerea");
		s.docker.execAnswers.test = { exitCode: 0 };
		await s.machines.settle("u1", E1, "cerea");
		await s.machines.stop("u1", E1, "stopped", "cerea");
		await s.machines.start("u1", E1, {}, "cerea");
		await s.machines.delete("u1", E1, "cerea");
		assert.deepEqual(actions(s.audit), [
			"machine.create:success",
			"machine.settle:success",
			"machine.stop:success",
			"machine.start:success",
			"machine.delete:success",
		]);
		for (const r of s.audit.records) {
			assert.equal(r.owner, "u1");
			assert.equal(r.kind, "machine");
		}
		assert.ok(!JSON.stringify(s.audit.records).includes("cenrol_"));
	});
	it("records a denied create when machines are off and failures", async () => {
		const s = setup({ SANDBOX_MACHINES_ENABLED: "" });
		await s.machines.adopt();
		await assert.rejects(s.machines.create({ owner: "u1", environment: E1 }));
		assert.deepEqual(actions(s.audit), ["machine.create:denied"]);
	});
});

async function serve(s: Awaited<ReturnType<typeof ready>>) {
	const server = createApi(s.config, s.leases, s.machines);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const call = (
		method: string,
		path: string,
		body?: unknown,
		owner = (body as { owner?: string } | undefined)?.owner ?? "u1",
		auth: string | null = TOKEN
	) =>
		fetch(base + path, {
			method,
			headers: {
				...(auth ? { Authorization: `Bearer ${auth}` } : {}),
				"X-Sandbox-Owner": owner,
				...(body ? { "Content-Type": "application/json" } : {}),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	return { call, close: () => server.close() };
}

describe("per-class switches (ADR 0134): one manager can serve either class or both", () => {
	it("code execution is on unless SANDBOX_EXEC_ENABLED=false; a typo is refused", () => {
		assert.equal(testConfig({}).execEnabled, true);
		assert.equal(testConfig({ SANDBOX_EXEC_ENABLED: "true" }).execEnabled, true);
		assert.equal(testConfig({ SANDBOX_EXEC_ENABLED: "false" }).execEnabled, false);
		assert.throws(() => testConfig({ SANDBOX_EXEC_ENABLED: "no" }), /SANDBOX_EXEC_ENABLED/);
	});
	it("a machines-only instance refuses execute_code leases and still hosts machines", async () => {
		const s = await ready({ SANDBOX_EXEC_ENABLED: "false" });
		const api = await serve(s);
		try {
			const lease = await api.call("POST", "/v1/leases", { kind: "exec", owner: "u1" });
			assert.equal(lease.status, 403);
			assert.match(JSON.stringify(await lease.json()), /exec_disabled/);
			assert.equal((await api.call("GET", "/v1/limits")).status, 403);
			const health = (await (await api.call("GET", "/v1/health")).json()) as any;
			assert.equal(health.exec, false);
			assert.equal(health.machines, true);
			const made = await api.call("POST", "/v1/leases", {
				kind: "machine",
				owner: "u1",
				environment: E1,
				enrolment: ENROL,
			});
			assert.equal(made.status, 201);
			assert.equal(s.docker.created.length, 1);
		} finally {
			api.close();
		}
	});
	it("an exec-only instance (machines off) still leases execute_code sandboxes", async () => {
		const s = setup({ SANDBOX_MACHINES_ENABLED: "" });
		const api = await serve(s as any);
		try {
			const lease = await api.call("POST", "/v1/leases", { kind: "exec", owner: "u1" });
			assert.equal(lease.status, 201);
		} finally {
			api.close();
		}
	});
});

describe("class P: the machines network must be isolated", () => {
	const OPT = "com.docker.network.bridge.gateway_mode_ipv4";
	it("refuses to create when the network is not isolated, and says so in health", async () => {
		const s = await ready();
		s.docker.networkOptions = {};
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E1 }),
			(e: HttpError) => e.code === "network_not_isolated" && /not isolated/.test(e.message)
		);
		assert.equal(s.docker.created.length, 0);
		assert.equal(s.docker.volumes.size, 0);
		assert.ok(actions(s.audit).includes("machine.create:denied"));
		const h = await s.machines.health();
		assert.equal(h.network_isolated, false);
		assert.equal(h.network_check, "not_isolated");
	});
	it("refuses when the network is missing or cannot be read (fails closed)", async () => {
		const s = await ready();
		s.docker.networkOptions = null;
		await assert.rejects(
			s.machines.create({ owner: "u1", environment: E1 }),
			(e: HttpError) => e.code === "network_not_isolated"
		);
		const t = await ready();
		t.docker.inspectNetwork = async () => {
			throw new Error("refused");
		};
		await assert.rejects(
			t.machines.create({ owner: "u1", environment: E1 }),
			(e: HttpError) => e.code === "network_not_isolated"
		);
		assert.equal((await t.machines.health()).network_check, "unreadable");
	});
	it("refuses a start of a stopped machine, and starts once the network is isolated", async () => {
		let t = 1_000_000;
		const s = await ready({}, () => t);
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.stop("u1", E1);
		s.docker.networkOptions = {};
		t += 31_000; // past the cache
		await assert.rejects(
			s.machines.start("u1", E1),
			(e: HttpError) => e.code === "network_not_isolated"
		);
		s.docker.networkOptions = { [OPT]: "isolated" };
		t += 31_000;
		assert.equal((await s.machines.start("u1", E1)).state, "running");
	});
	it("remembers a look briefly, and looks again after that", async () => {
		let t = 1_000_000;
		const s = await ready({}, () => t);
		await s.machines.create({ owner: "u1", environment: E1 });
		await s.machines.health();
		await s.machines.health();
		const n = s.docker.networkInspects;
		assert.ok(n <= 2, `inspected ${n} times`);
		t += 31_000;
		await s.machines.health();
		assert.equal(s.docker.networkInspects, n + 1);
	});
});
