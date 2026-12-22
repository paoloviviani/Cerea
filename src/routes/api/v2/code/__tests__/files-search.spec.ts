/**
 * Workspace search and live refresh (ADR 0135): the forwarder's `files/find`
 * and `files/grep` routes and the `files-events` stream, driven end to end
 * against a fake machine over a real WebSocket, like `subagent-approvals.spec.ts`.
 * The galopin half is tested in Go (`agent/internal/files`).
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import superjson from "superjson";
import { describe, expect, it, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { ready } from "#lib/server/database.ts";
import {
	createTestUser,
	cleanupTestData,
	type TestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest, TEST_ORIGIN } from "#lib/server/__tests__/testRequest.ts";
import { acceptMachineConnection } from "#lib/server/code/machines.ts";
import type { MachinePrincipal } from "#lib/server/code/machineAuth.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { FakeMachine, type FakeMachineOptions } from "../../../../../../tests/fake-machine";
import { GET as forwarderGET, POST as forwarderPOST } from "./forwarder";
import { PATCH as devicesPATCH } from "../devices/+server";
import { GET as filesEventsGET } from "../workspaces/[id]/files-events/+server";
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
const SEARCHING = {
	machine: { capabilities: { files: true, fileSearch: true, fileWatch: true } },
	policy: { ...POLICY, files: "read" as const },
};

describe("quick open and search in files (files.find, files.grep)", () => {
	it("forwards the query and caps the limit, never caching what it returns", async () => {
		const machine = await connectAndPair(SEARCHING);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		const finds: unknown[] = [];
		const greps: unknown[] = [];
		machine.onOp("files.find", (args: unknown) => {
			finds.push(args);
			return { paths: ["src/app.ts"], truncated: false };
		});
		machine.onOp("files.grep", (args: unknown) => {
			greps.push(args);
			return {
				matches: [{ path: "src/app.ts", line: 3, column: 7, text: "const needle = 1" }],
				truncated: false,
				engine: "git",
			};
		});

		const find = await forwarder(
			forwarderGET,
			`/api/v2/code/v1/workspaces/${workspace.id}/files/find?device=${deviceId}&q=app&limit=9999`,
			{ locals: user.locals }
		);
		expect(find.status).toBe(200);
		expect(find.headers.get("cache-control")).toBe("private, no-store");
		expect(await parse(find)).toEqual({ paths: ["src/app.ts"], truncated: false });
		expect(finds).toEqual([{ workspaceId: workspace.id, query: "app", limit: 200 }]);

		const grep = await forwarder(
			forwarderGET,
			`/api/v2/code/v1/workspaces/${workspace.id}/files/grep?device=${deviceId}&q=needle&regex=true&case=true&glob=*.ts`,
			{ locals: user.locals }
		);
		expect(grep.status).toBe(200);
		expect(grep.headers.get("cache-control")).toBe("private, no-store");
		expect(greps).toEqual([
			{
				workspaceId: workspace.id,
				pattern: "needle",
				regex: true,
				caseSensitive: true,
				glob: "*.ts",
				limit: 200,
			},
		]);
		machine.close();
	});

	it("needs a query, and passes the machine's refusal of a bad pattern on", async () => {
		const machine = await connectAndPair(SEARCHING);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		machine.onOp("files.grep", () => {
			throw new OpError("invalid", "not a valid pattern");
		});
		const base = `/api/v2/code/v1/workspaces/${workspace.id}/files`;
		for (const route of ["find", "grep"]) {
			const res = await forwarder(forwarderGET, `${base}/${route}?device=${deviceId}`, {
				locals: user.locals,
			});
			expect(res.status).toBe(400);
		}
		const bad = await forwarder(forwarderGET, `${base}/grep?device=${deviceId}&q=(&regex=true`, {
			locals: user.locals,
		});
		expect(bad.status).toBe(400);
		expect(await bad.text()).toContain("not a valid pattern");
		machine.close();
	});

	it("refuses an older galopin, and audits the refusal without the query", async () => {
		const machine = await connectAndPair({
			machine: { capabilities: { files: true } },
			policy: { ...POLICY, files: "read" },
		});
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		let forwarded = false;
		machine.onOp("files.find", () => {
			forwarded = true;
			return { paths: [], truncated: false };
		});
		const res = await forwarder(
			forwarderGET,
			`/api/v2/code/v1/workspaces/${workspace.id}/files/find?device=${deviceId}&q=secret-term`,
			{ locals: user.locals }
		);
		expect(res.status).toBe(403);
		expect(await res.text()).toContain("update it to search files here");
		expect(forwarded).toBe(false);
		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(deviceId) })
			.toArray();
		expect(audited.map((a) => a.action)).toEqual(["files.search.refused"]);
		expect(JSON.stringify(audited)).not.toContain("secret-term");
		machine.close();
	});

	it("refuses a machine enrolled with --no-files before asking it", async () => {
		const machine = await connectAndPair({
			...SEARCHING,
			policy: { ...POLICY, files: "off" },
		});
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		let forwarded = false;
		machine.onOp("files.grep", () => {
			forwarded = true;
			return { matches: [], truncated: false, engine: "git" };
		});
		const res = await forwarder(
			forwarderGET,
			`/api/v2/code/v1/workspaces/${workspace.id}/files/grep?device=${deviceId}&q=x`,
			{ locals: user.locals }
		);
		expect(res.status).toBe(403);
		expect(await res.text()).toContain("--no-files");
		expect(forwarded).toBe(false);
		machine.close();
	});
});

interface SseFrame {
	event: string;
	data: string;
}

/** Reads SSE frames, skipping comments. */
async function frame(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	state: { buffer: string },
	timeoutMs = 5000
): Promise<SseFrame> {
	const decoder = new TextDecoder();
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const sep = state.buffer.indexOf("\n\n");
		if (sep >= 0) {
			const raw = state.buffer.slice(0, sep);
			state.buffer = state.buffer.slice(sep + 2);
			if (raw.startsWith(":")) continue;
			const out: SseFrame = { event: "message", data: "" };
			for (const line of raw.split("\n")) {
				if (line.startsWith("event: ")) out.event = line.slice(7);
				else if (line.startsWith("data: ")) out.data = line.slice(6);
			}
			return out;
		}
		if (Date.now() > deadline) throw new Error("timed out waiting for an SSE frame");
		const { value, done } = await reader.read();
		if (done) throw new Error("stream ended");
		state.buffer += decoder.decode(value, { stream: true });
	}
}

async function openEvents(machine: FakeMachine, workspaceId: string, query = "path=src&path=.") {
	const deviceId = machine.deviceId as string;
	const controller = new AbortController();
	const res = await testRequest(filesEventsGET, {
		path: `/api/v2/code/workspaces/${workspaceId}/files-events?device=${deviceId}&${query}`,
		params: { id: workspaceId },
		locals: user.locals,
		signal: controller.signal,
	});
	return { res, controller };
}

describe("live refresh (files-events: files.watch and files.changed)", () => {
	it("holds a lease for the paths, relays files.changed, renews, and lets go when the browser leaves", async () => {
		const machine = await connectAndPair(SEARCHING);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		const watched: unknown[] = [];
		const unwatched: unknown[] = [];
		machine.onOp("files.watch", (args: unknown) => {
			watched.push(args);
			return { watchId: "w_1", ttlSeconds: 60 };
		});
		machine.onOp("files.unwatch", (args: unknown) => {
			unwatched.push(args);
			return {};
		});

		const { res, controller } = await openEvents(machine, workspace.id);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		expect(watched).toEqual([{ workspaceId: workspace.id, paths: ["src", "."] }]);
		const reader = res.body?.getReader();
		if (!reader) throw new Error("no body");
		const state = { buffer: "" };
		expect((await frame(reader, state)).event).toBe("ready");

		// A notice for this workspace arrives; one for another does not.
		machine.pushNotice({ workspaceId: "someone-else" }, { kind: "files.changed", paths: ["x"] });
		machine.pushNotice(
			{ workspaceId: workspace.id },
			{ kind: "files.changed", paths: ["src/a.ts", "b.txt"] }
		);
		const changed = await frame(reader, state);
		expect(changed.event).toBe("changed");
		expect(JSON.parse(changed.data)).toEqual({ paths: ["src/a.ts", "b.txt"], overflow: false });
		machine.pushNotice(
			{ workspaceId: workspace.id },
			{ kind: "files.changed", paths: [], overflow: true }
		);
		expect(JSON.parse((await frame(reader, state)).data)).toEqual({ paths: [], overflow: true });

		controller.abort();
		await vi.waitFor(() => expect(unwatched).toEqual([{ watchId: "w_1" }]));
		machine.close();
	});

	it("refuses a galopin without fileWatch, and audits it", async () => {
		const old = await connectAndPair({
			machine: { capabilities: { files: true, fileSearch: true } },
			policy: { ...POLICY, files: "read" },
		});
		const oldWs = await createWorkspace(old.deviceId as string);
		const refused = await openEvents(old, oldWs.workspace.id);
		expect(refused.res.status).toBe(403);
		expect(await refused.res.text()).toContain("update it");
		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(old.deviceId as string) })
			.toArray();
		expect(audited.map((a) => a.action)).toEqual(["files.watch.refused"]);
		old.close();
	});

	it("refuses a machine enrolled with --no-files", async () => {
		const off = await connectAndPair({ ...SEARCHING, policy: { ...POLICY, files: "off" } });
		const offWs = await createWorkspace(off.deviceId as string);
		expect((await openEvents(off, offWs.workspace.id)).res.status).toBe(403);
		off.close();
	});

	it("refuses more than 64 paths", async () => {
		const fresh = await connectAndPair(SEARCHING);
		const ws = await createWorkspace(fresh.deviceId as string);
		const many = Array.from({ length: 65 }, (_, i) => `path=d${i}`).join("&");
		expect((await openEvents(fresh, ws.workspace.id, many)).res.status).toBe(400);
		fresh.close();
	});

	it("passes the machine's refusal on and ends when the machine link drops", async () => {
		const machine = await connectAndPair(SEARCHING);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(deviceId);
		machine.onOp("files.watch", () => {
			throw new OpError("forbidden", "hidden by this machine's policy");
		});
		const denied = await openEvents(machine, workspace.id, "path=secrets");
		expect(denied.res.status).toBe(403);

		machine.onOp("files.watch", () => ({ watchId: "w_2", ttlSeconds: 60 }));
		machine.onOp("files.unwatch", () => ({}));
		const { res } = await openEvents(machine, workspace.id);
		const reader = res.body?.getReader();
		if (!reader) throw new Error("no body");
		const state = { buffer: "" };
		expect((await frame(reader, state)).event).toBe("ready");
		machine.close();
		// The stream ends by itself: the browser reconnects and re-lists.
		await expect(frame(reader, state)).rejects.toThrow(/stream ended/);
	});
});
