/**
 * The small git panel (ADR 0135 part 4): the forwarder's `git/*` routes, driven
 * end to end against a fake machine over a real WebSocket, like
 * `files-search.spec.ts`. The galopin half is tested in Go (`agent/git_dispatch_test.go`).
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import superjson from "superjson";
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { ready } from "#lib/server/database.ts";
import {
	createTestUser,
	cleanupTestData,
	type TestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest, TEST_ORIGIN } from "#lib/server/__tests__/testRequest.ts";
import { acceptMachineConnection } from "#lib/server/code/machines.ts";
import type { MachinePrincipal } from "#lib/server/code/machineAuth.ts";
import { OpError, opDeadlineMs } from "#lib/types/machineProtocol.ts";
import { FakeMachine, type FakeMachineOptions } from "../../../../../../tests/fake-machine";
import { GET as forwarderGET, POST as forwarderPOST } from "./forwarder";
import { PATCH as devicesPATCH } from "../devices/+server";
import { collections } from "#lib/server/database.ts";
import { ObjectId } from "mongodb";

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let principal: MachinePrincipal;
let user: TestUser;

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			acceptMachineConnection(ws, req, principal, "test-token");
		});
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const address = httpServer.address();
	port = typeof address === "object" && address ? address.port : 0;
}, 30_000);

afterAll(async () => {
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
	user = await createTestUser();
	principal = {
		userId: user.user._id,
		sub: user.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: randomUUID(),
		machineName: "fake machine",
	};
});

let openMachines: FakeMachine[] = [];

afterEach(async () => {
	for (const machine of openMachines) machine.close();
	openMachines = [];
	await cleanupTestData();
});

async function parse<T>(res: Response): Promise<T> {
	return superjson.parse(await res.text()) as T;
}

async function forwarder(
	handler: typeof forwarderGET,
	urlPath: string,
	opts: { method?: string; body?: string; json?: boolean; locals: App.Locals; signal?: AbortSignal }
): Promise<Response> {
	const restPath = urlPath.replace(/^\/api\/v2\/code\//, "").split("?")[0];
	return testRequest(handler, {
		method: opts.method,
		path: urlPath,
		body: opts.body,
		headers: opts.json === false ? { origin: TEST_ORIGIN } : { "content-type": "application/json" },
		locals: opts.locals,
		signal: opts.signal,
		params: { path: restPath },
	});
}

async function connectAndPair(options: FakeMachineOptions = {}): Promise<FakeMachine> {
	const machine = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {}, options);
	openMachines.push(machine);
	const { deviceId, status } = await machine.hello();
	expect(status).toBe("pending");

	const res = await testRequest(devicesPATCH, {
		method: "PATCH",
		path: `/api/v2/code/devices?id=${deviceId}`,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action: "confirm" }),
		locals: user.locals,
	});
	expect(res.status).toBe(200);
	await machine.waitForPaired();
	return machine;
}

async function createWorkspace(
	deviceId: string
): Promise<{ workspace: { id: string; name: string; path: string } }> {
	const res = await forwarder(forwarderPOST, `/api/v2/code/v1/workspaces?device=${deviceId}`, {
		method: "POST",
		body: JSON.stringify({ path: "/repo", title: "repo" }),
		locals: user.locals,
	});
	return parse(res);
}

const POLICY = { workspaceRoots: [], allowFreeModels: false };
const GIT = {
	machine: { capabilities: { files: true, fileWrite: true, git: true } },
	policy: { ...POLICY, files: "read" as const, fileWrite: "allowed" as const },
};
const url = (workspaceId: string, deviceId: string, sub: string, extra = "") =>
	`/api/v2/code/v1/workspaces/${workspaceId}/git/${sub}?device=${deviceId}${extra}`;
const post = (workspaceId: string, deviceId: string, sub: string, body: unknown) =>
	forwarder(forwarderPOST, url(workspaceId, deviceId, sub), {
		method: "POST",
		body: JSON.stringify(body),
		locals: user.locals,
	});

describe("git reads (git.status, git.diff, git.branch list)", () => {
	it("forwards them and never caches what they return", async () => {
		const machine = await connectAndPair(GIT);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		const diffs: unknown[] = [];
		const branches: unknown[] = [];
		machine.onOp("git.status", () => ({
			branch: "main",
			detached: false,
			entries: [{ path: "a.ts", x: ".", y: "M" }],
			truncated: false,
		}));
		machine.onOp("git.diff", (args: unknown) => {
			diffs.push(args);
			return {
				path: "a.ts",
				base: "a\n",
				current: "b\n",
				staged: true,
				binary: false,
				newFile: false,
				deleted: false,
				baseName: "HEAD",
			};
		});
		machine.onOp("git.branch", (args: unknown) => {
			branches.push(args);
			return { current: "main", detached: false, branches: [{ name: "main", current: true }] };
		});

		const status = await forwarder(forwarderGET, url(workspace.id, deviceId, "status"), {
			locals: user.locals,
		});
		expect(status.status).toBe(200);
		expect(status.headers.get("cache-control")).toBe("private, no-store");
		expect(await parse<{ branch: string }>(status)).toMatchObject({ branch: "main" });

		const diff = await forwarder(
			forwarderGET,
			url(workspace.id, deviceId, "diff", "&path=a.ts&staged=true"),
			{ locals: user.locals }
		);
		expect(diff.status).toBe(200);
		expect(diffs).toEqual([{ workspaceId: workspace.id, path: "a.ts", staged: true }]);

		const list = await forwarder(forwarderGET, url(workspace.id, deviceId, "branches"), {
			locals: user.locals,
		});
		expect(list.status).toBe(200);
		expect(branches).toEqual([{ workspaceId: workspace.id, action: "list" }]);

		const noPath = await forwarder(forwarderGET, url(workspace.id, deviceId, "diff"), {
			locals: user.locals,
		});
		expect(noPath.status).toBe(400);
		machine.close();
	});

	it("reads work with saving off; passes the machine's refusal of a plain folder on", async () => {
		const machine = await connectAndPair({
			...GIT,
			policy: { ...POLICY, files: "read" as const, fileWrite: "denied" as const },
		});
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		machine.onOp("git.status", () => {
			throw new OpError("invalid", "this folder is not a git repository");
		});
		const res = await forwarder(forwarderGET, url(workspace.id, deviceId, "status"), {
			locals: user.locals,
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("not a git repository");
		machine.close();
	});

	it("tells an older galopin to update, without asking it, and audits the refusal", async () => {
		const machine = await connectAndPair({
			machine: { capabilities: { files: true, fileWrite: true } },
			policy: { ...POLICY, files: "read" as const, fileWrite: "allowed" as const },
		});
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		let forwarded = false;
		machine.onOp("git.status", () => {
			forwarded = true;
			return {};
		});
		const res = await forwarder(forwarderGET, url(workspace.id, deviceId, "status"), {
			locals: user.locals,
		});
		expect(res.status).toBe(403);
		expect(await res.text()).toContain("update it to use git here");
		expect(forwarded).toBe(false);
		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(deviceId) })
			.toArray();
		expect(audited.map((a) => a.action)).toEqual(["git.refused"]);
		machine.close();
	});

	it("refuses a machine enrolled with --no-files", async () => {
		const machine = await connectAndPair({ ...GIT, policy: { ...POLICY, files: "off" as const } });
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		const res = await forwarder(forwarderGET, url(workspace.id, deviceId, "status"), {
			locals: user.locals,
		});
		expect(res.status).toBe(403);
		expect(await res.text()).toContain("--no-files");
		machine.close();
	});
});

describe("git writes (stage, unstage, commit, branch)", () => {
	it("forwards each, and audits the op and outcome without a path, message or name", async () => {
		const machine = await connectAndPair(GIT);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		const seen: Array<[string, unknown]> = [];
		for (const op of ["git.stage", "git.unstage"]) {
			machine.onOp(op, (args: unknown) => {
				seen.push([op, args]);
				return {};
			});
		}
		machine.onOp("git.commit", (args: unknown) => {
			seen.push(["git.commit", args]);
			return { commit: "abc1234567", summary: "A secret subject" };
		});
		machine.onOp("git.branch", (args: unknown) => {
			seen.push(["git.branch", args]);
			return { current: "feature/x", detached: false, branches: [] };
		});

		expect((await post(workspace.id, deviceId, "stage", { paths: ["a.ts"] })).status).toBe(200);
		expect((await post(workspace.id, deviceId, "unstage", { paths: ["a.ts"] })).status).toBe(200);
		const commit = await post(workspace.id, deviceId, "commit", { message: "A secret subject" });
		expect(commit.status).toBe(200);
		expect(commit.headers.get("cache-control")).toBe("private, no-store");
		expect(
			(await post(workspace.id, deviceId, "branch", { action: "create", name: "feature/x" })).status
		).toBe(200);
		expect(seen).toEqual([
			["git.stage", { workspaceId: workspace.id, paths: ["a.ts"] }],
			["git.unstage", { workspaceId: workspace.id, paths: ["a.ts"] }],
			["git.commit", { workspaceId: workspace.id, message: "A secret subject" }],
			["git.branch", { workspaceId: workspace.id, action: "create", name: "feature/x" }],
		]);
		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(deviceId) })
			.toArray();
		expect(audited.map((a) => `${a.action}:${a.outcome}`).sort()).toEqual([
			"git.branch:ok",
			"git.commit:ok",
			"git.stage:ok",
			"git.unstage:ok",
		]);
		const text = JSON.stringify(audited);
		expect(text).not.toContain("a.ts");
		expect(text).not.toContain("secret subject");
		expect(text).not.toContain("feature/x");
		machine.close();
	});

	it("refuses every write when the machine's policy or galopin cannot save, and never asks it", async () => {
		let forwarded = 0;
		for (const config of [
			{
				machine: { capabilities: { files: true, fileWrite: true, git: true } },
				policy: { ...POLICY, files: "read" as const, fileWrite: "denied" as const },
			},
			{
				machine: { capabilities: { files: true, git: true } },
				policy: { ...POLICY, files: "read" as const, fileWrite: "allowed" as const },
			},
		]) {
			principal = { ...principal, machineId: randomUUID() }; // each is a new computer
			const machine = await connectAndPair(config);
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(deviceId);
			for (const op of ["git.stage", "git.unstage", "git.commit", "git.branch"]) {
				machine.onOp(op, () => {
					forwarded += 1;
					return {};
				});
			}
			const bodies: Array<[string, unknown]> = [
				["stage", { paths: ["a.ts"] }],
				["unstage", { paths: ["a.ts"] }],
				["commit", { message: "m" }],
				["branch", { action: "switch", name: "main" }],
			];
			for (const [sub, body] of bodies) {
				const res = await post(workspace.id, deviceId, sub, body);
				expect(res.status, sub).toBe(403);
			}
			machine.close();
		}
		expect(forwarded).toBe(0);
	});

	it("rejects malformed bodies and passes the machine's refusal on", async () => {
		const machine = await connectAndPair(GIT);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		machine.onOp("git.commit", () => {
			throw new OpError("invalid", "nothing is staged: stage a file first");
		});
		expect((await post(workspace.id, deviceId, "stage", { paths: [] })).status).toBe(400);
		expect((await post(workspace.id, deviceId, "commit", { message: "" })).status).toBe(400);
		expect(
			(await post(workspace.id, deviceId, "branch", { action: "delete", name: "x" })).status
		).toBe(400);
		const res = await post(workspace.id, deviceId, "commit", { message: "m" });
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("nothing is staged");
		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(deviceId), action: "git.commit" })
			.toArray();
		expect(audited.map((a) => a.outcome)).toEqual(["invalid"]);
		machine.close();
	});

	it("gives a commit's hook output on success, and on a hook that failed or timed out; commits get 130 s", async () => {
		expect(opDeadlineMs("git.commit")).toBe(130_000);
		expect(opDeadlineMs("git.stage")).toBeLessThan(130_000);
		const machine = await connectAndPair(GIT);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		let mode: "ok" | "failed" | "timeout" = "ok";
		machine.onOp("git.commit", () => {
			if (mode === "ok") return { commit: "abc1234", summary: "s", output: "lint ok\n" };
			throw new OpError(
				"invalid",
				mode === "timeout"
					? "the commit took longer than 120 seconds and was stopped"
					: "the commit did not happen",
				{ reason: mode, output: "style: bad" }
			);
		});
		const ok = await post(workspace.id, deviceId, "commit", { message: "m" });
		expect(await parse<{ output: string }>(ok)).toMatchObject({ output: "lint ok\n" });
		for (const m of ["failed", "timeout"] as const) {
			mode = m;
			const res = await post(workspace.id, deviceId, "commit", { message: "m" });
			expect(res.status).toBe(400);
			expect(res.headers.get("cache-control")).toBe("private, no-store");
			expect(await parse(res)).toMatchObject({ reason: m, output: "style: bad" });
		}
		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(deviceId), action: "git.commit" })
			.toArray();
		expect(audited.map((a) => a.outcome)).toEqual(["ok", "invalid", "invalid"]);
		expect(JSON.stringify(audited)).not.toContain("style: bad");
		machine.close();
	});
});
