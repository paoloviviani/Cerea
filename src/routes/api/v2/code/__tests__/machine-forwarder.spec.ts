/**
 * The forwarder and the SSE bridge, driven end to end against a fake
 * machine (`tests/fake-machine.ts`) over a real WebSocket — the same
 * `acceptMachineConnection` the production upgrade path calls, just fed by
 * a hand-rolled `http`/`ws` server instead of `server.js`'s. Bearer
 * validation has its own dedicated spec (`machineAuth.spec.ts`); this one
 * starts from an already-authenticated principal so it can focus on the
 * registry, the forwarder's op mapping and the bridge's cursor.
 */
import { createServer, type Server } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import superjson from "superjson";
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import {
	createTestUser,
	cleanupTestData,
	type TestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest, TEST_ORIGIN } from "#lib/server/__tests__/testRequest.ts";
import { acceptMachineConnection } from "#lib/server/code/machines.ts";
import type { MachinePrincipal } from "#lib/server/code/machineAuth.ts";
import { FakeMachine, type FakeMachineOptions } from "../../../../../../tests/fake-machine";
import { OpError } from "#lib/types/machineProtocol.ts";
import { putContentBlob } from "#lib/server/blobs/contentAddressed.ts";
import { countBlobs, removeBlobs } from "#lib/server/blobs/testing.ts";
import { registerVersion } from "#lib/server/transfer/fileRegistry.ts";
import { DELETE as forwarderDELETE, GET as forwarderGET, POST as forwarderPOST } from "./forwarder";
import { PATCH as devicesPATCH } from "../devices/+server";
import { GET as streamGET } from "../agents/[id]/stream/+server";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { findAttachments, storeAttachment } from "#lib/server/files/attachmentStore.ts";
import { unseenFiles } from "#lib/server/code/promptAttachments.ts";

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

/** Every machine this file connects, so a test that fails mid-way (an
 * assertion throws before its own `machine.close()` runs) never leaves a
 * live socket pinning `httpServer.close()` in `afterAll` — that hung the
 * whole suite for 30s the one time an assertion below failed. */
let openMachines: FakeMachine[] = [];

afterEach(async () => {
	for (const machine of openMachines) machine.close();
	openMachines = [];
	await removeBlobs();
	await collections.fileRegistry.deleteMany({});
	await collections.fileScopeUsage.deleteMany({});
	await cleanupTestData();
});

async function parse<T>(res: Response): Promise<T> {
	return superjson.parse(await res.text()) as T;
}

/** `testRequest` stubs SvelteKit's own routing (its module doc: "only
 * path-to-handler routing is stubbed"), so a `[...path]` catch-all handler
 * needs its rest param supplied by hand — this derives it from the URL so
 * every forwarder call in this file gets it right by construction.
 * `json: false` still sends an Origin (a body-carrying `Request` with no
 * explicit content-type defaults to `text/plain`, and the real hook's own
 * CSRF guard 403s a same-origin-less native-form content type before this
 * route ever sees the request — this exercises the forwarder's own
 * `requireJsonBody`, not the hook's separate guard). */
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

/** Connect a fake machine, let it reach `pending`, confirm it through the
 * real endpoint (the same click the Agents panel's Confirm button makes),
 * and wait for the `status: paired` push. */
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

describe("the forwarder over a live machine link", () => {
	it("marks a list galopin holds only in memory as not whole", async () => {
		const machine = await connectAndPair();
		machine.onOp("session.list", () => ({ sessions: [], fromMemory: true }));
		const res = await forwarder(forwarderGET, `/api/v2/code/v1/agents?device=${machine.deviceId}`, {
			locals: user.locals,
		});
		expect(await parse<{ complete?: boolean }>(res)).toMatchObject({ complete: false });
	});

	it("creates a workspace and a session, and lists them back", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;

		const wsRes = await forwarder(forwarderPOST, `/api/v2/code/v1/workspaces?device=${deviceId}`, {
			method: "POST",
			body: JSON.stringify({ path: "/repo", title: "repo" }),
			locals: user.locals,
		});
		expect(wsRes.status).toBe(200);
		const { workspace } = await parse<{ workspace: { id: string; name: string } }>(wsRes);
		expect(workspace.name).toBe("repo");
		expect(machine.model.workspaces).toHaveLength(1);

		const agentRes = await forwarder(forwarderPOST, `/api/v2/code/v1/agents?device=${deviceId}`, {
			method: "POST",
			body: JSON.stringify({ workspaceId: workspace.id, provider: "opencode", posture: "plan" }),
			locals: user.locals,
		});
		expect(agentRes.status).toBe(200);
		const { agent } = await parse<{ agent: { id: string; modeId: string | null } }>(agentRes);
		expect(agent.modeId).toBe("plan");

		const listRes = await forwarder(forwarderGET, `/api/v2/code/v1/agents?device=${deviceId}`, {
			locals: user.locals,
		});
		const { agents } = await parse<{ agents: Array<{ id: string }> }>(listRes);
		expect(agents.map((a) => a.id)).toContain(agent.id);

		machine.close();
	});

	it("mints a clientMessageId server-side when the browser sends none", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const promptArgs: Array<{ clientMessageId?: string }> = [];
		machine.onOp("session.prompt", (args: { clientMessageId?: string }) => {
			promptArgs.push(args);
			return {};
		});

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/messages?device=${deviceId}`,
			{ method: "POST", body: JSON.stringify({ text: "hello" }), locals: user.locals }
		);
		expect(res.status).toBe(200);
		expect(promptArgs).toHaveLength(1);
		expect(promptArgs[0].clientMessageId).toEqual(expect.any(String));
		expect(promptArgs[0].clientMessageId).not.toBe("");

		machine.close();
	});

	it("passes through an explicit messageId instead of minting one", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const promptArgs: Array<{ clientMessageId?: string }> = [];
		machine.onOp("session.prompt", (args: { clientMessageId?: string }) => {
			promptArgs.push(args);
			return {};
		});

		await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/messages?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ text: "hello", messageId: "browser-mid-1" }),
				locals: user.locals,
			}
		);
		expect(promptArgs[0].clientMessageId).toBe("browser-mid-1");

		machine.close();
	});

	it("calls session.compact for the /compact route (M3)", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const compactArgs: unknown[] = [];
		machine.onOp("session.compact", (args: unknown) => {
			compactArgs.push(args);
			return {};
		});

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/compact?device=${deviceId}`,
			{ method: "POST", body: JSON.stringify({}), locals: user.locals }
		);
		expect(res.status).toBe(200);
		expect(compactArgs).toEqual([{ sessionId: agent.id }]);

		machine.close();
	});

	describe("review marks (Keep and Revert, per user)", () => {
		const mark = (over: Record<string, unknown> = {}) => ({
			turn: "msg_2",
			path: "a.txt",
			pair: "p1",
			kept: true,
			deleted: false,
			keptHunks: ["h1"],
			reverted: ["h2"],
			...over,
		});
		const post = (deviceId: string, agentId: string, body: unknown) =>
			forwarder(
				forwarderPOST,
				`/api/v2/code/v1/agents/${agentId}/review-marks?device=${deviceId}`,
				{ method: "POST", body: JSON.stringify(body), locals: user.locals }
			);
		const get = (deviceId: string, agentId: string, turn: string) =>
			forwarder(
				forwarderGET,
				`/api/v2/code/v1/agents/${agentId}/review-marks?device=${deviceId}&turn=${turn}`,
				{ locals: user.locals }
			);

		it("saves a file's marks and returns them on a fresh load, per turn, replacing the row", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			expect((await post(deviceId, agent.id, mark())).status).toBe(200);
			expect((await post(deviceId, agent.id, mark({ reverted: ["h2", "h3"] }))).status).toBe(200);
			expect((await post(deviceId, agent.id, mark({ turn: "msg_9", path: "b.txt" }))).status).toBe(
				200
			);
			const res = await get(deviceId, agent.id, "msg_2");
			expect(await parse<{ marks: Record<string, unknown> }>(res)).toEqual({
				marks: {
					"a.txt": {
						pair: "p1",
						kept: true,
						deleted: false,
						keptHunks: ["h1"],
						reverted: ["h2", "h3"],
					},
				},
			});
			expect(
				Object.keys((await parse<{ marks: object }>(await get(deviceId, agent.id, "msg_9"))).marks)
			).toEqual(["b.txt"]);
			machine.close();
		});

		it("are the user's own: another user sees none, and bad bodies are refused", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			await post(deviceId, agent.id, mark());
			const other = await createTestUser();
			const res = await forwarder(
				forwarderGET,
				`/api/v2/code/v1/agents/${agent.id}/review-marks?device=${deviceId}&turn=msg_2`,
				{ locals: other.locals }
			);
			expect(res.status).toBeGreaterThanOrEqual(400); // not their device
			expect(await collections.codeReviewMarks.countDocuments({ userId: user.user._id })).toBe(1);
			expect((await post(deviceId, agent.id, { turn: "t" })).status).toBe(400);
			expect((await post(deviceId, agent.id, mark({ kept: "yes" }))).status).toBe(400);
			machine.close();
		});

		it("are deleted with the session", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			await post(deviceId, agent.id, mark());
			machine.onOp("session.delete", () => ({}));
			const res = await forwarder(
				forwarderDELETE,
				`/api/v2/code/v1/agents/${agent.id}?device=${deviceId}`,
				{ method: "DELETE", locals: user.locals }
			);
			expect(res.status).toBe(200);
			expect(await collections.codeReviewMarks.countDocuments({ userId: user.user._id })).toBe(0);
			machine.close();
		});

		it("the copies of the files a session showed are deleted with it (ADR 0150 item 3)", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			const keepFor = async (sessionId: string) => {
				const bytes = Buffer.from(`from ${sessionId}`);
				const put = await putContentBlob(
					collections.blobStore,
					await writeOwnerKey(user.user._id),
					bytes
				);
				await registerVersion({
					userId: user.user._id,
					scope: { kind: "agentSession", deviceId, sessionId },
					path: "out/a.md",
					provenance: { kind: "upload" },
					version: {
						sha256: put.sha256,
						size: bytes.length,
						mime: "text/markdown",
						author: "agent",
						at: new Date(),
					},
				});
			};
			await keepFor(agent.id);
			await keepFor("another-session");
			machine.onOp("session.delete", () => ({}));
			const res = await forwarder(
				forwarderDELETE,
				`/api/v2/code/v1/agents/${agent.id}?device=${deviceId}`,
				{ method: "DELETE", locals: user.locals }
			);
			expect(res.status).toBe(200);
			const left = await collections.fileRegistry.find({ userId: user.user._id }).toArray();
			expect(left.map((f) => f.scope)).toEqual([
				{ kind: "agentSession", deviceId, sessionId: "another-session" },
			]);
			expect(await countBlobs()).toBe(1);
			machine.close();
		});

		it("the copies are deleted when the session is archived too: galopin's archive removes it from the computer", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			const bytes = Buffer.from("shown");
			const put = await putContentBlob(
				collections.blobStore,
				await writeOwnerKey(user.user._id),
				bytes
			);
			for (const sessionId of [agent.id, "another-session"])
				await registerVersion({
					userId: user.user._id,
					scope: { kind: "agentSession", deviceId, sessionId },
					path: "out/a.md",
					provenance: { kind: "upload" },
					version: {
						sha256: put.sha256,
						size: bytes.length,
						mime: "text/markdown",
						author: "agent",
						at: new Date(),
					},
				});
			machine.onOp("session.archive", () => ({}));
			const res = await forwarder(
				forwarderPOST,
				`/api/v2/code/v1/agents/${agent.id}/archive?device=${deviceId}`,
				{ method: "POST", locals: user.locals }
			);
			expect(res.status).toBe(200);
			const left = await collections.fileRegistry.find({ userId: user.user._id }).toArray();
			expect(left.map((f) => f.scope.sessionId)).toEqual(["another-session"]);
			machine.close();
		});

		it("archiving removes the session's attachments and review marks, as Delete does", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			await collections.codeReviewMarks.insertOne({
				_id: new ObjectId(),
				userId: await writeOwnerKey(user.user._id),
				deviceId,
				sessionId: agent.id,
			} as never);
			const key = codeAttachmentKey(deviceId, agent.id);
			await storeAttachment(new File(["x"], "a.txt", { type: "text/plain" }), key, "msg_1");
			expect(await findAttachments(key, "msg_1")).toHaveLength(1);
			const res = await forwarder(
				forwarderPOST,
				`/api/v2/code/v1/agents/${agent.id}/archive?device=${deviceId}`,
				{ method: "POST", locals: user.locals }
			);
			expect(res.status).toBe(200);
			expect(await parse(res)).toEqual({ ok: true });
			expect(await collections.codeReviewMarks.countDocuments({ sessionId: agent.id })).toBe(0);
			expect(await findAttachments(key, "msg_1")).toHaveLength(0);
			machine.close();
		});

		it("deleting does not take not_found for gone when the sessions cannot be listed", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			await collections.codeReviewMarks.insertOne({
				_id: new ObjectId(),
				userId: await writeOwnerKey(user.user._id),
				deviceId,
				sessionId: agent.id,
			} as never);
			for (const op of ["session.get", "session.delete"])
				machine.onOp(op, () => {
					throw new OpError("not_found", "session not found");
				});
			machine.onOp("session.list", () => {
				throw new OpError("backend", "not answering");
			});
			const res = await forwarder(
				forwarderDELETE,
				`/api/v2/code/v1/agents/${agent.id}?device=${deviceId}`,
				{ method: "DELETE", locals: user.locals }
			);
			expect(res.status).toBe(502);
			expect(await collections.codeReviewMarks.countDocuments({ sessionId: agent.id })).toBe(1);
			machine.close();
		});

		it("deleting a session the computer no longer has counts as deleted", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			machine.onOp("session.delete", () => {
				throw new OpError(
					"backend",
					`opencode DELETE /api/session/${agent.id}: status 404: {"_tag":"SessionNotFoundError"}`
				);
			});
			const res = await forwarder(
				forwarderDELETE,
				`/api/v2/code/v1/agents/${agent.id}?device=${deviceId}`,
				{ method: "DELETE", locals: user.locals }
			);
			expect(res.status).toBe(200);
			machine.close();
		});

		it("another delete error is shown in words, not as the raw request", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			machine.onOp("session.delete", () => {
				throw new OpError(
					"backend",
					`opencode DELETE /api/session/${agent.id}: status 500: {"_tag":"Boom"}`
				);
			});
			const res = await forwarder(
				forwarderDELETE,
				`/api/v2/code/v1/agents/${agent.id}?device=${deviceId}`,
				{ method: "DELETE", locals: user.locals }
			);
			expect(res.status).toBe(502);
			const text = await res.text();
			expect(text).toContain("could not do that");
			expect(text).not.toContain("opencode DELETE");
			machine.close();
		});
	});

	describe("what the agent changed (session.changes)", () => {
		const CHANGES = {
			source: "git",
			scope: "turn",
			since: 1767225600000,
			running: false,
			files: [
				{
					path: "a.go",
					status: "modified",
					before: "a\n",
					after: "b\n",
					additions: 1,
					deletions: 1,
				},
				{ path: "logo.png", status: "added", before: null, after: "(binary file)", binary: true },
				{ path: "id_rsa", status: "added", after: "(content not shown)", redacted: true },
			],
		};

		it("asks the machine for the turn holding messageId and maps the files for the review", async () => {
			const machine = await connectAndPair({ machine: { capabilities: { sessionChanges: true } } });
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			const asked: unknown[] = [];
			machine.onOp("session.changes", (args: unknown) => {
				asked.push(args);
				return CHANGES;
			});

			const res = await forwarder(
				forwarderGET,
				`/api/v2/code/v1/agents/${agent.id}/changes?device=${deviceId}&messageId=msg_2`,
				{ locals: user.locals }
			);
			expect(res.status).toBe(200);
			expect(asked).toEqual([{ sessionId: agent.id, messageId: "msg_2" }]);
			const body = await parse<{
				source: string;
				scope: string;
				running: boolean;
				since: number;
				files: Array<Record<string, unknown>>;
			}>(res);
			expect(body).toMatchObject({
				source: "git",
				scope: "turn",
				running: false,
				since: 1767225600000,
			});
			expect(body.files[0]).toEqual({
				path: "a.go",
				oldText: "a\n",
				newText: "b\n",
				status: "modified",
			});
			// Gateway nulls and flags survive; nothing else is invented.
			expect(body.files[1]).toMatchObject({ oldText: "", binary: true });
			expect(body.files[2]).toMatchObject({ redacted: true, newText: "(content not shown)" });

			machine.close();
		});

		it("without messageId asks for the whole session", async () => {
			const machine = await connectAndPair({ machine: { capabilities: { sessionChanges: true } } });
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			const asked: unknown[] = [];
			machine.onOp("session.changes", (args: unknown) => {
				asked.push(args);
				return { ...CHANGES, scope: "session" };
			});
			const res = await forwarder(
				forwarderGET,
				`/api/v2/code/v1/agents/${agent.id}/changes?device=${deviceId}`,
				{ locals: user.locals }
			);
			expect(res.status).toBe(200);
			expect(asked).toEqual([{ sessionId: agent.id }]);
			machine.close();
		});

		it("an older galopin (no sessionChanges) is answered from session.diff and flagged legacy", async () => {
			const machine = await connectAndPair();
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			let changesCalled = false;
			machine.onOp("session.changes", () => {
				changesCalled = true;
				return CHANGES;
			});
			machine.onOp("session.diff", () => ({
				files: [
					{
						path: "x.txt",
						status: "modified",
						before: "1",
						after: "2",
						additions: 1,
						deletions: 1,
					},
				],
			}));
			const res = await forwarder(
				forwarderGET,
				`/api/v2/code/v1/agents/${agent.id}/changes?device=${deviceId}&messageId=msg_2`,
				{ locals: user.locals }
			);
			expect(res.status).toBe(200);
			expect(changesCalled).toBe(false);
			expect(await parse(res)).toMatchObject({
				source: "uncommitted",
				scope: "workspace",
				legacy: true,
				files: [{ path: "x.txt", oldText: "1", newText: "2" }],
			});
			machine.close();
		});

		it("refuses a change list it cannot read rather than passing it on", async () => {
			const machine = await connectAndPair({ machine: { capabilities: { sessionChanges: true } } });
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const { agent } = await createSession(machine, deviceId, workspace.id);
			machine.onOp("session.changes", () => ({ source: "mystery", scope: "turn", files: [] }));
			const res = await forwarder(
				forwarderGET,
				`/api/v2/code/v1/agents/${agent.id}/changes?device=${deviceId}`,
				{ locals: user.locals }
			);
			expect(res.status).toBe(502);
			machine.close();
		});
	});

	describe("the read-only file explorer (ADR 0090)", () => {
		const POLICY = { workspaceRoots: [], allowFreeModels: false };

		it("forwards a listing and serves an image raw, sandboxed and audited", async () => {
			const machine = await connectAndPair({
				machine: { capabilities: { files: true } },
				policy: { ...POLICY, files: "read" },
			});
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			const listArgs: unknown[] = [];
			machine.onOp("files.list", (args: unknown) => {
				listArgs.push(args);
				return { path: "src", entries: [], truncated: false };
			});
			machine.onOp("files.read", (args: { path: string }) =>
				args.path === "pic.png"
					? {
							path: "pic.png",
							revision: "1",
							size: 3,
							offset: 0,
							length: 3,
							eof: true,
							kind: "image",
							mime: "image/png",
							encoding: "base64",
							content: Buffer.from("PNG").toString("base64"),
						}
					: {
							path: args.path,
							revision: "1",
							size: 2,
							offset: 0,
							length: 2,
							eof: true,
							kind: "text",
							mime: "text/html",
							encoding: "utf-8",
							content: "<script>alert(1)</script>",
						}
			);

			const list = await forwarder(
				forwarderGET,
				`/api/v2/code/v1/workspaces/${workspace.id}/files?device=${deviceId}&path=src`,
				{ locals: user.locals }
			);
			expect(list.status).toBe(200);
			expect(listArgs).toEqual([{ workspaceId: workspace.id, path: "src", ignored: true }]);

			const raw = await forwarder(
				forwarderGET,
				`/api/v2/code/v1/workspaces/${workspace.id}/files/raw?device=${deviceId}&path=pic.png`,
				{ locals: user.locals }
			);
			expect(raw.status).toBe(200);
			expect(raw.headers.get("content-type")).toBe("image/png");
			expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
			expect(raw.headers.get("content-security-policy")).toContain("sandbox");
			expect(Buffer.from(await raw.arrayBuffer()).toString()).toBe("PNG");

			// HTML (or SVG) from a repository is never served as itself.
			const html = await forwarder(
				forwarderGET,
				`/api/v2/code/v1/workspaces/${workspace.id}/files/raw?device=${deviceId}&path=x.html`,
				{ locals: user.locals }
			);
			expect(html.status).toBe(415);

			const audited = await collections.codeAudit
				.find({ deviceId: new ObjectId(deviceId) })
				.toArray();
			expect(audited.map((a) => [a.action, a.path, a.bytes])).toEqual([
				["files.raw", "pic.png", 3],
			]);
			expect(JSON.stringify(audited)).not.toContain("PNG");
			machine.close();
		});

		it("refuses, and audits the refusal, on a machine enrolled with --no-files", async () => {
			const machine = await connectAndPair({
				machine: { capabilities: { files: true } },
				policy: { ...POLICY, files: "off" },
			});
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			let forwarded = false;
			machine.onOp("files.list", () => {
				forwarded = true;
				return { path: ".", entries: [], truncated: false };
			});
			const res = await forwarder(
				forwarderGET,
				`/api/v2/code/v1/workspaces/${workspace.id}/files?device=${deviceId}`,
				{ locals: user.locals }
			);
			expect(res.status).toBe(403);
			expect(await res.text()).toContain("--no-files");
			expect(forwarded).toBe(false);
			const audited = await collections.codeAudit.findOne({ deviceId: new ObjectId(deviceId) });
			expect(audited?.action).toBe("files.refused");
			machine.close();
		});

		describe("saving a file (files.write, issue #69)", () => {
			const WRITABLE = {
				machine: { capabilities: { files: true, fileWrite: true } },
				policy: { ...POLICY, files: "read" as const, fileWrite: "allowed" as const },
			};
			function save(deviceId: string, workspaceId: string, body: Record<string, unknown>) {
				return forwarder(
					forwarderPOST,
					`/api/v2/code/v1/workspaces/${workspaceId}/files/content?device=${deviceId}`,
					{ method: "POST", body: JSON.stringify(body), locals: user.locals }
				);
			}

			it("forwards the save and audits the path and size, never the content", async () => {
				const machine = await connectAndPair(WRITABLE);
				const deviceId = machine.deviceId as string;
				const { workspace } = await createWorkspace(machine, deviceId);
				const writes: unknown[] = [];
				machine.onOp("files.write", (args: unknown) => {
					writes.push(args);
					return {
						entry: {
							name: "a.txt",
							path: "src/a.txt",
							type: "file",
							size: 14,
							mtime: "2026-11-03T09:00:00Z",
							revision: "1:2:14:5",
							hidden: false,
							ignored: false,
							redacted: false,
						},
					};
				});
				const res = await save(deviceId, workspace.id, {
					path: "src/a.txt",
					content: "SENTINEL é text",
					baseRevision: "1:2:3:4",
				});
				expect(res.status).toBe(200);
				const { entry } = await parse<{ entry: { revision: string } }>(res);
				expect(entry.revision).toBe("1:2:14:5");
				expect(writes).toEqual([
					{
						workspaceId: workspace.id,
						path: "src/a.txt",
						content: "SENTINEL é text",
						encoding: "utf-8",
						baseRevision: "1:2:3:4",
					},
				]);
				const audited = await collections.codeAudit
					.find({ deviceId: new ObjectId(deviceId) })
					.toArray();
				expect(audited.map((a) => [a.action, a.path, a.bytes, a.outcome])).toEqual([
					["files.write", "src/a.txt", 16, "ok"],
				]);
				expect(JSON.stringify(audited)).not.toContain("SENTINEL");
				machine.close();
			});

			it("answers a conflict 409 with the revision on disk", async () => {
				const machine = await connectAndPair(WRITABLE);
				const deviceId = machine.deviceId as string;
				const { workspace } = await createWorkspace(machine, deviceId);
				machine.onOp("files.write", () => {
					throw new OpError("conflict", "the file changed on disk since it was read", {
						revision: "9:9:9:9",
					});
				});
				const res = await save(deviceId, workspace.id, {
					path: "a.txt",
					content: "mine",
					baseRevision: null,
				});
				expect(res.status).toBe(409);
				expect(await parse<{ code: string; revision: string | null }>(res)).toMatchObject({
					code: "conflict",
					revision: "9:9:9:9",
				});
				const audited = await collections.codeAudit.findOne({ deviceId: new ObjectId(deviceId) });
				expect([audited?.action, audited?.outcome]).toEqual(["files.write", "conflict"]);
				machine.close();
			});

			it("refuses over 1 MiB before it reaches the machine, and maps the machine's own refusals", async () => {
				const machine = await connectAndPair(WRITABLE);
				const deviceId = machine.deviceId as string;
				const { workspace } = await createWorkspace(machine, deviceId);
				let forwarded = 0;
				machine.onOp("files.write", () => {
					forwarded += 1;
					throw new OpError("forbidden", "hidden by this machine's policy");
				});
				const big = await save(deviceId, workspace.id, {
					path: "big.txt",
					content: "a".repeat(1024 * 1024 + 1),
					baseRevision: null,
				});
				expect(big.status).toBe(413);
				expect(forwarded).toBe(0);
				const denied = await save(deviceId, workspace.id, {
					path: "id_rsa",
					content: "x",
					baseRevision: null,
				});
				expect(denied.status).toBe(403);
				expect(forwarded).toBe(1);
				const bad = await save(deviceId, workspace.id, { path: "a.txt", content: 3 });
				expect(bad.status).toBe(400);
				machine.close();
			});

			for (const [label, options, flag] of [
				[
					"a machine enrolled with --no-file-write",
					{ ...WRITABLE, policy: { ...WRITABLE.policy, fileWrite: "denied" as const } },
					"policy set --allow-file-write",
				],
				[
					"a machine whose policy predates fileWrite",
					{ ...WRITABLE, policy: { ...POLICY, files: "read" as const } },
					"policy set --allow-file-write",
				],
				[
					"a machine enrolled with --no-files",
					{ ...WRITABLE, policy: { ...WRITABLE.policy, files: "off" as const } },
					"--no-files",
				],
				[
					"a galopin that cannot write files",
					{ ...WRITABLE, machine: { capabilities: { files: true } } },
					"update",
				],
			] as const) {
				it(`refuses, naming the fix, on ${label}`, async () => {
					const machine = await connectAndPair(options as FakeMachineOptions);
					const deviceId = machine.deviceId as string;
					const { workspace } = await createWorkspace(machine, deviceId);
					let forwarded = false;
					machine.onOp("files.write", () => {
						forwarded = true;
						return {};
					});
					const res = await save(deviceId, workspace.id, {
						path: "a.txt",
						content: "x",
						baseRevision: null,
					});
					expect(res.status).toBe(403);
					expect(await res.text()).toContain(flag);
					expect(forwarded).toBe(false);
					const audited = await collections.codeAudit.findOne({
						deviceId: new ObjectId(deviceId),
					});
					expect(audited?.action).toBe("files.write.refused");
					machine.close();
				});
			}
		});

		describe("deleting a file (files.delete, the change review)", () => {
			const DELETABLE = {
				machine: { capabilities: { files: true, fileWrite: true, fileDelete: true } },
				policy: { ...POLICY, files: "read" as const, fileWrite: "allowed" as const },
			};
			function del(deviceId: string, workspaceId: string, body: Record<string, unknown>) {
				return forwarder(
					forwarderPOST,
					`/api/v2/code/v1/workspaces/${workspaceId}/files/delete?device=${deviceId}`,
					{ method: "POST", body: JSON.stringify(body), locals: user.locals }
				);
			}

			it("forwards the delete against the revision and audits the path", async () => {
				const machine = await connectAndPair(DELETABLE);
				const deviceId = machine.deviceId as string;
				const { workspace } = await createWorkspace(machine, deviceId);
				const asked: unknown[] = [];
				machine.onOp("files.delete", (args: unknown) => {
					asked.push(args);
					return {};
				});
				const res = await del(deviceId, workspace.id, { path: "c.txt", baseRevision: "1:2:3:4" });
				expect(res.status).toBe(200);
				expect(asked).toEqual([
					{ workspaceId: workspace.id, path: "c.txt", baseRevision: "1:2:3:4" },
				]);
				const audited = await collections.codeAudit.findOne({ deviceId: new ObjectId(deviceId) });
				expect([audited?.action, audited?.path, audited?.outcome]).toEqual([
					"files.delete",
					"c.txt",
					"ok",
				]);
				machine.close();
			});

			it("needs a baseRevision, and answers a conflict 409", async () => {
				const machine = await connectAndPair(DELETABLE);
				const deviceId = machine.deviceId as string;
				const { workspace } = await createWorkspace(machine, deviceId);
				machine.onOp("files.delete", () => {
					throw new OpError("conflict", "the file changed on disk since it was read", {});
				});
				expect((await del(deviceId, workspace.id, { path: "c.txt" })).status).toBe(400);
				const res = await del(deviceId, workspace.id, { path: "c.txt", baseRevision: "x" });
				expect(res.status).toBe(409);
				expect(await parse(res)).toMatchObject({ code: "conflict" });
				machine.close();
			});

			for (const [label, options, flag] of [
				[
					"a galopin without files.delete",
					{ ...DELETABLE, machine: { capabilities: { files: true, fileWrite: true } } },
					"update it to delete",
				],
				[
					"a machine enrolled with --no-file-write",
					{ ...DELETABLE, policy: { ...DELETABLE.policy, fileWrite: "denied" as const } },
					"policy set --allow-file-write",
				],
			] as const) {
				it(`refuses, naming the fix, on ${label}`, async () => {
					const machine = await connectAndPair(options as FakeMachineOptions);
					const deviceId = machine.deviceId as string;
					const { workspace } = await createWorkspace(machine, deviceId);
					let forwarded = false;
					machine.onOp("files.delete", () => {
						forwarded = true;
						return {};
					});
					const res = await del(deviceId, workspace.id, { path: "c.txt", baseRevision: "x" });
					expect(res.status).toBe(403);
					expect(await res.text()).toContain(flag);
					expect(forwarded).toBe(false);
					machine.close();
				});
			}
		});
	});

	it("forwards /effort as session.setEffort, null clearing it, and refuses a malformed body", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const calls: unknown[] = [];
		machine.onOp("session.setEffort", (args: unknown) => {
			calls.push(args);
			return { session: { id: agent.id } };
		});
		for (const effort of ["high", null]) {
			const res = await forwarder(
				forwarderPOST,
				`/api/v2/code/v1/agents/${agent.id}/effort?device=${deviceId}`,
				{ method: "POST", body: JSON.stringify({ effort }), locals: user.locals }
			);
			expect(res.status).toBe(200);
		}
		expect(calls).toEqual([
			{ sessionId: agent.id, effort: "high" },
			{ sessionId: agent.id, effort: null },
		]);
		const bad = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/effort?device=${deviceId}`,
			{ method: "POST", body: JSON.stringify({}), locals: user.locals }
		);
		expect(bad.status).toBe(400);

		machine.close();
	});

	it("forwards /revert and /unrevert, and refuses a revert with no messageId", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const calls: Array<{ op: string; args: unknown }> = [];
		machine.onOp("session.revert", (args: unknown) => {
			calls.push({ op: "revert", args });
			return {};
		});
		machine.onOp("session.unrevert", (args: unknown) => {
			calls.push({ op: "unrevert", args });
			return {};
		});

		const revert = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/revert?device=${deviceId}`,
			{ method: "POST", body: JSON.stringify({ messageId: "msg_2" }), locals: user.locals }
		);
		expect(revert.status).toBe(200);
		const unrevert = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/unrevert?device=${deviceId}`,
			{ method: "POST", body: JSON.stringify({}), locals: user.locals }
		);
		expect(unrevert.status).toBe(200);
		expect(calls).toEqual([
			{ op: "revert", args: { sessionId: agent.id, messageId: "msg_2" } },
			{ op: "unrevert", args: { sessionId: agent.id } },
		]);

		const bad = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/revert?device=${deviceId}`,
			{ method: "POST", body: JSON.stringify({}), locals: user.locals }
		);
		expect(bad.status).toBe(400);

		machine.close();
	});

	it("answers a machine question, translating accept/answers into question.reply (user-question tool)", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const replyArgs: unknown[] = [];
		machine.onOp("question.reply", (args: unknown) => {
			replyArgs.push(args);
			return {};
		});

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/questions/q-1?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ decision: "accept", answers: [["npm"]] }),
				locals: user.locals,
			}
		);
		expect(res.status).toBe(200);
		expect(replyArgs).toEqual([
			{ sessionId: agent.id, requestId: "q-1", decision: "answer", answers: [["npm"]] },
		]);

		machine.close();
	});

	it("translates a declined machine question into question.reply's reject, with no answers", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const replyArgs: unknown[] = [];
		machine.onOp("question.reply", (args: unknown) => {
			replyArgs.push(args);
			return {};
		});

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/questions/q-1?device=${deviceId}`,
			{ method: "POST", body: JSON.stringify({ decision: "decline" }), locals: user.locals }
		);
		expect(res.status).toBe(200);
		expect(replyArgs).toEqual([{ sessionId: agent.id, requestId: "q-1", decision: "reject" }]);

		machine.close();
	});

	it("rejects a malformed question decision before it ever reaches the machine", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const replyArgs: unknown[] = [];
		machine.onOp("question.reply", (args: unknown) => {
			replyArgs.push(args);
			return {};
		});

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/questions/q-1?device=${deviceId}`,
			{ method: "POST", body: JSON.stringify({ decision: "maybe" }), locals: user.locals }
		);
		expect(res.status).toBe(400);
		expect(replyArgs).toHaveLength(0);

		machine.close();
	});

	it("rejects a non-JSON POST body before it ever reaches the machine (C5)", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const res = await forwarder(forwarderPOST, `/api/v2/code/v1/workspaces?device=${deviceId}`, {
			method: "POST",
			body: JSON.stringify({ path: "/repo" }),
			json: false,
			locals: user.locals,
		});
		expect(res.status).toBe(400);
		expect(machine.model.workspaces).toHaveLength(0);
		machine.close();
	});

	it("answers instantly, never a hang, once the machine goes offline (R1)", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		machine.close();
		// One tick for the server's own `close` handler to evict the registry
		// entry — no arbitrary polling loop, just the microtask/close event.
		await new Promise<void>((resolve) => setTimeout(resolve, 100));

		const start = Date.now();
		const res = await forwarder(forwarderGET, `/api/v2/code/v1/agents?device=${deviceId}`, {
			locals: user.locals,
		});
		expect(res.status).toBe(502);
		expect(Date.now() - start).toBeLessThan(2000);
	});

	it("hides non-gateway models and refuses them unless the machine allows free models", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		machine.onOp("backend.models", () => ({
			models: [
				{ id: "pystino/coder", label: "Coder", providerId: "pystino", isDefault: true },
				{ id: "opencode/free-model", label: "Free", providerId: "opencode" },
			],
		}));
		const setModelCalls: unknown[] = [];
		machine.onOp("session.setModel", (args: unknown) => {
			setModelCalls.push(args);
			return { session: {} };
		});

		const list = await forwarder(
			forwarderGET,
			`/api/v2/code/v1/providers/opencode/models?device=${deviceId}`,
			{ locals: user.locals }
		);
		expect(list.status).toBe(200);
		const listed = await parse<{ models: Array<{ id: string }>; hidden: number }>(list);
		expect(listed.models.map((m) => m.id)).toEqual(["pystino/coder"]);
		expect(listed.hidden).toBe(1);

		const refused = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/model?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ modelId: "opencode/free-model" }),
				locals: user.locals,
			}
		);
		expect(refused.status).toBe(403);
		expect(setModelCalls).toHaveLength(0);

		machine.close();
	});

	it("drives a Vibe alias the machine offers under the gateway provider, and refuses an unoffered or free id", async () => {
		const machine = await connectAndPair({ backends: [VIBE_BACKEND] });
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		const offerCalls: Array<{ workspaceId?: string }> = [];
		machine.onOp("backend.models", (args: { workspaceId?: string }) => {
			offerCalls.push(args);
			return {
				models: [
					{ id: "Inkling-2-Mini", label: "Inkling-2-Mini", providerId: "pystino" },
					{ id: "free/x", label: "Free", providerId: "opencode" },
				],
			};
		});
		const setModelCalls: unknown[] = [];
		machine.onOp("session.setModel", (args: unknown) => {
			setModelCalls.push(args);
			return { session: {} };
		});
		const createWith = (modelId: string) =>
			forwarder(forwarderPOST, `/api/v2/code/v1/agents?device=${deviceId}`, {
				method: "POST",
				body: JSON.stringify({
					workspaceId: workspace.id,
					provider: "opencode",
					posture: "plan",
					modelId,
				}),
				locals: user.locals,
			});
		const switchTo = (modelId: string) =>
			forwarder(forwarderPOST, `/api/v2/code/v1/agents/${agent.id}/model?device=${deviceId}`, {
				method: "POST",
				body: JSON.stringify({ modelId }),
				locals: user.locals,
			});

		expect((await createWith("Inkling-2-Mini")).status).toBe(200);
		expect((await createWith("free/x")).status).toBe(403);
		expect((await createWith("never-offered")).status).toBe(403);

		expect((await switchTo("Inkling-2-Mini")).status).toBe(200);
		expect((await switchTo("free/x")).status).toBe(403);
		expect((await switchTo("never-offered")).status).toBe(403);
		expect(setModelCalls).toEqual([{ sessionId: agent.id, modelId: "Inkling-2-Mini" }]);
		// Every offer is asked for the session's own workspace — the set-model route
		// included, which learned it from the session.
		expect(offerCalls.length).toBeGreaterThan(0);
		expect(offerCalls.every((call) => call.workspaceId === workspace.id)).toBe(true);
		machine.close();
	});

	// The composer asks for an engine's lists with the id percent-encoded in the
	// URL; SvelteKit hands the `[...path]` rest param over decoded, so the
	// handler sees `acp:@mistralai/mistral-vibe` with its `@` and `/` in place.
	async function providerList(provider: string, kind: "models" | "modes", deviceId: string) {
		return testRequest(forwarderGET, {
			method: "GET",
			path: `/api/v2/code/v1/providers/${encodeURIComponent(provider)}/${kind}?device=${deviceId}`,
			locals: user.locals,
			params: { path: `v1/providers/${provider}/${kind}` },
		});
	}

	const VIBE_BACKEND = {
		id: "acp:@mistralai/mistral-vibe",
		version: "2.0.0",
		capabilities: {
			diff: false,
			children: false,
			usage: false,
			compact: false,
			images: false,
			files: false,
			worktrees: false,
			questions: false,
		},
	};

	it("serves a Mistral Vibe engine's models and modes by its registered id", async () => {
		const machine = await connectAndPair({ backends: [VIBE_BACKEND] });
		const deviceId = machine.deviceId as string;
		const modelCalls: unknown[] = [];
		const modeCalls: unknown[] = [];
		machine.onOp("backend.models", (args: unknown) => {
			modelCalls.push(args);
			return {
				models: [
					{ id: "pystino/devstral", label: "Devstral", providerId: "pystino", isDefault: true },
				],
			};
		});
		machine.onOp("backend.modes", (args: unknown) => {
			modeCalls.push(args);
			return { modes: [{ id: "default", label: "Default" }] };
		});

		const models = await providerList(VIBE_BACKEND.id, "models", deviceId);
		expect(models.status).toBe(200);
		const listed = await parse<{ models: Array<{ id: string }> }>(models);
		expect(listed.models.map((m) => m.id)).toEqual(["pystino/devstral"]);

		const modes = await providerList(VIBE_BACKEND.id, "modes", deviceId);
		expect(modes.status).toBe(200);
		expect(await parse<{ modes: Array<{ id: string }> }>(modes)).toEqual({
			modes: [{ id: "default", label: "Default" }],
		});

		expect(modelCalls).toEqual([{ backend: VIBE_BACKEND.id }]);
		expect(modeCalls).toEqual([{ backend: VIBE_BACKEND.id }]);
		machine.close();
	});

	it("shows a Vibe model that the machine stamps with the gateway provider, and hides a free one", async () => {
		const machine = await connectAndPair({ backends: [VIBE_BACKEND] });
		const deviceId = machine.deviceId as string;
		// Vibe's ids are bare aliases: only the providerId says they go through the gateway.
		machine.onOp("backend.models", () => ({
			models: [
				{ id: "Inkling-2-Mini", label: "Inkling-2-Mini", providerId: "pystino", isDefault: true },
				{ id: "my/paolo-code", label: "my/paolo-code", providerId: "pystino" },
				{ id: "free/x", label: "Free", providerId: "opencode" },
			],
		}));

		const models = await providerList(VIBE_BACKEND.id, "models", deviceId);
		expect(models.status).toBe(200);
		const listed = await parse<{ models: Array<{ id: string }>; hidden: number }>(models);
		expect(listed.models.map((m) => m.id)).toEqual(["Inkling-2-Mini", "my/paolo-code"]);
		expect(listed.hidden).toBe(1);
		machine.close();
	});

	it("forwards the composer's ?workspace= to the machine's model and mode lists", async () => {
		const machine = await connectAndPair({ backends: [VIBE_BACKEND] });
		const deviceId = machine.deviceId as string;
		// The fake machine answers a named workspace (and refuses an unknown one), so
		// the assertion below is the workspace really reaching it.
		machine.model.workspaces.push({
			id: "ws-42",
			name: "composer",
			path: "/work/composer",
			createdAt: new Date().toISOString(),
			isGitRepo: true,
		});
		const modelCalls: unknown[] = [];
		const modeCalls: unknown[] = [];
		machine.onOp("backend.models", (args: unknown) => {
			modelCalls.push(args);
			return { models: [{ id: "pystino/devstral", label: "Devstral", providerId: "pystino" }] };
		});
		machine.onOp("backend.modes", (args: unknown) => {
			modeCalls.push(args);
			return { modes: [{ id: "ask", label: "Ask" }] };
		});
		const withWorkspace = (kind: "models" | "modes") =>
			testRequest(forwarderGET, {
				method: "GET",
				path: `/api/v2/code/v1/providers/${encodeURIComponent(VIBE_BACKEND.id)}/${kind}?device=${deviceId}&workspace=ws-42`,
				locals: user.locals,
				params: { path: `v1/providers/${VIBE_BACKEND.id}/${kind}` },
			});

		const models = await withWorkspace("models");
		expect(models.status).toBe(200);
		expect(await parse<{ models: Array<{ id: string }> }>(models)).toMatchObject({
			models: [{ id: "pystino/devstral" }],
		});
		expect((await withWorkspace("modes")).status).toBe(200);
		expect(modelCalls).toEqual([{ backend: VIBE_BACKEND.id, workspaceId: "ws-42" }]);
		expect(modeCalls).toEqual([{ backend: VIBE_BACKEND.id, workspaceId: "ws-42" }]);

		// Without the parameter the calls are exactly what they were.
		modelCalls.length = 0;
		modeCalls.length = 0;
		expect((await providerList(VIBE_BACKEND.id, "models", deviceId)).status).toBe(200);
		expect((await providerList(VIBE_BACKEND.id, "modes", deviceId)).status).toBe(200);
		expect(modelCalls).toEqual([{ backend: VIBE_BACKEND.id }]);
		expect(modeCalls).toEqual([{ backend: VIBE_BACKEND.id }]);

		// A workspace that is not an id is refused before it reaches the machine.
		modelCalls.length = 0;
		const bad = await testRequest(forwarderGET, {
			method: "GET",
			path: `/api/v2/code/v1/providers/${encodeURIComponent(VIBE_BACKEND.id)}/models?device=${deviceId}&workspace=../etc`,
			locals: user.locals,
			params: { path: `v1/providers/${VIBE_BACKEND.id}/models` },
		});
		expect(bad.status).toBe(400);
		expect(modelCalls).toHaveLength(0);
		machine.close();
	});

	it("retries a model list without the workspace when the machine does not know it", async () => {
		const machine = await connectAndPair({ backends: [VIBE_BACKEND] });
		const deviceId = machine.deviceId as string;
		const modelCalls: unknown[] = [];
		machine.onOp("backend.models", (args: { workspaceId?: string }) => {
			modelCalls.push(args);
			if (args.workspaceId) throw new OpError("not_found", "workspace not found");
			return { models: [{ id: "pystino/devstral", label: "Devstral", providerId: "pystino" }] };
		});
		const res = await testRequest(forwarderGET, {
			method: "GET",
			path: `/api/v2/code/v1/providers/${encodeURIComponent(VIBE_BACKEND.id)}/models?device=${deviceId}&workspace=ws-gone`,
			locals: user.locals,
			params: { path: `v1/providers/${VIBE_BACKEND.id}/models` },
		});
		expect(res.status).toBe(200);
		expect(await parse<{ models: Array<{ id: string }> }>(res)).toMatchObject({
			models: [{ id: "pystino/devstral" }],
		});
		expect(modelCalls).toEqual([
			{ backend: VIBE_BACKEND.id, workspaceId: "ws-gone" },
			{ backend: VIBE_BACKEND.id },
		]);
		machine.close();
	});

	it("does not retry a provider list on an error other than not_found", async () => {
		const machine = await connectAndPair({ backends: [VIBE_BACKEND] });
		const deviceId = machine.deviceId as string;
		const calls: unknown[] = [];
		machine.onOp("backend.modes", (args: unknown) => {
			calls.push(args);
			throw new OpError("unavailable", "the backend is not answering");
		});
		const res = await testRequest(forwarderGET, {
			method: "GET",
			path: `/api/v2/code/v1/providers/${encodeURIComponent(VIBE_BACKEND.id)}/modes?device=${deviceId}&workspace=ws-42`,
			locals: user.locals,
			params: { path: `v1/providers/${VIBE_BACKEND.id}/modes` },
		});
		expect(res.status).toBe(502);
		expect(calls).toEqual([{ backend: VIBE_BACKEND.id, workspaceId: "ws-42" }]);
		machine.close();
	});

	it("answers 404 and forwards nothing for an engine the machine did not register", async () => {
		const machine = await connectAndPair({ backends: [VIBE_BACKEND] });
		const deviceId = machine.deviceId as string;
		const forwarded: unknown[] = [];
		machine.onOp("backend.models", (args: unknown) => {
			forwarded.push(args);
			return { models: [] };
		});
		machine.onOp("backend.modes", (args: unknown) => {
			forwarded.push(args);
			return { modes: [] };
		});

		for (const provider of ["opencode", "acp:@mistralai/other-engine", "x".repeat(201)]) {
			for (const kind of ["models", "modes"] as const) {
				const res = await providerList(provider, kind, deviceId);
				expect(res.status).toBe(404);
			}
		}
		const refused = await providerList("opencode", "models", deviceId);
		expect(await refused.text()).toContain("This machine has no engine opencode.");
		expect(forwarded).toHaveLength(0);
		machine.close();
	});

	it("refuses a device that belongs to a different user", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const otherUser = await createTestUser();

		const res = await forwarder(forwarderGET, `/api/v2/code/v1/agents?device=${deviceId}`, {
			locals: otherUser.locals,
		});
		expect(res.status).toBe(404);
		machine.close();
	});

	it("suggests directories from the machine, filtered by prefix (M8)", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		machine.model.directories = [
			{ path: "/home/you/repo-a", name: "repo-a", isGitRepo: true },
			{ path: "/home/you/repo-b", name: "repo-b", isGitRepo: false },
			{ path: "/home/you/other", name: "other", isGitRepo: false },
		];

		const res = await forwarder(
			forwarderGET,
			`/api/v2/code/v1/workspaces/suggest?prefix=${encodeURIComponent("/home/you/repo")}&device=${deviceId}`,
			{ locals: user.locals }
		);
		expect(res.status).toBe(200);
		const { directories } = await parse<{
			directories: Array<{ name: string; isGitRepo: boolean }>;
		}>(res);
		expect(directories.map((d) => d.name).sort()).toEqual(["repo-a", "repo-b"]);
		expect(directories.find((d) => d.name === "repo-a")?.isGitRepo).toBe(true);

		machine.close();
	});

	it("creates a git worktree workspace, and archives it with removeWorktree (M8)", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);

		const wtRes = await forwarder(forwarderPOST, `/api/v2/code/v1/workspaces?device=${deviceId}`, {
			method: "POST",
			body: JSON.stringify({ worktree: { from: workspace.id, branch: "feature/x" } }),
			locals: user.locals,
		});
		expect(wtRes.status).toBe(200);
		const { workspace: worktree } = await parse<{
			workspace: { id: string; worktreeOf?: string; branch?: string; isGitRepo: boolean };
		}>(wtRes);
		expect(worktree.worktreeOf).toBe(workspace.id);
		expect(worktree.branch).toBe("feature/x");
		expect(worktree.isGitRepo).toBe(true);
		expect(machine.model.workspaces).toHaveLength(2);

		const archiveRes = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/workspaces/${worktree.id}/archive?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ removeWorktree: true }),
				locals: user.locals,
			}
		);
		expect(archiveRes.status).toBe(200);
		expect(machine.model.workspaces.map((w) => w.id)).not.toContain(worktree.id);

		machine.close();
	});
});

/** The origin records of this test's user (ADR 0156). */
/** The prompts' records: the rows that say Cerea created a session are asked for on their own. */
const originRows = () =>
	collections.codeMessageOrigins
		.find({ userId: user.user._id, origin: { $ne: "created" } })
		.toArray();
const createdRows = async () =>
	(
		await collections.codeMessageOrigins
			.find({ userId: user.user._id, origin: "created" })
			.toArray()
	).map((r) => r.sessionId);

describe("who wrote the prompt (ADR 0156)", () => {
	it("the composer's message is recorded as typed, under the id the machine got, never its text", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		const sent: Array<{ clientMessageId?: string }> = [];
		machine.onOp("session.prompt", (args: { clientMessageId?: string }) => {
			sent.push(args);
			return {};
		});
		const post = (body: Record<string, unknown>) =>
			forwarder(forwarderPOST, `/api/v2/code/v1/agents/${agent.id}/messages?device=${deviceId}`, {
				method: "POST",
				body: JSON.stringify(body),
				locals: user.locals,
			});
		await post({ text: "my private words", messageId: "browser-mid-7" });
		await post({ text: "no id from the browser" });
		const rows = await originRows();
		expect(rows.map((r) => [r.sessionId, r.clientMessageId, r.origin, r.deviceId]).sort()).toEqual(
			[
				[agent.id, "browser-mid-7", "typed", deviceId],
				[agent.id, sent[1].clientMessageId, "typed", deviceId],
			].sort()
		);
		expect(JSON.stringify(rows)).not.toContain("my private words");
		machine.close();
	});

	it("a typed message and a slash command record the files that are not pictures", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		machine.model.commands = [{ name: "deploy", source: "command", origin: "project" } as never];
		machine.onOp("session.prompt", () => ({}));
		machine.onOp("session.command", () => ({}));
		const key = codeAttachmentKey(deviceId, agent.id);
		for (const id of ["m-files", "c-files"]) {
			await storeAttachment(new File(["x"], "a.txt", { type: "text/plain" }), key, id);
			await storeAttachment(new File(["y"], "p.png", { type: "image/png" }), key, id);
		}
		const post = (path: string, body: Record<string, unknown>) =>
			forwarder(forwarderPOST, `/api/v2/code/v1/agents/${agent.id}/${path}?device=${deviceId}`, {
				method: "POST",
				body: JSON.stringify(body),
				locals: user.locals,
			});
		await post("messages", { text: "read it", messageId: "m-files" });
		await post("command", { name: "deploy", arguments: "", messageId: "c-files" });
		expect((await originRows()).map((r) => [r.clientMessageId, r.files]).sort()).toEqual([
			["c-files", 1],
			["m-files", 1],
		]);
		machine.close();
	});

	it("a handoff's prompt (no native fork) gets a minted id and is recorded as typed on the new session", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent: source } = await createSession(machine, deviceId, workspace.id);
		const prompts: Array<{ sessionId: string; clientMessageId?: string }> = [];
		machine.onOp("session.prompt", (args: (typeof prompts)[number]) => {
			prompts.push(args);
			return {};
		});
		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${source.id}/handoff?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ prompt: "keep going", carry: false }),
				locals: user.locals,
			}
		);
		const { agent } = await parse<{ agent: { id: string } }>(res);
		expect(prompts[0].clientMessageId).toEqual(expect.any(String));
		expect(await originRows()).toMatchObject([
			{ sessionId: agent.id, clientMessageId: prompts[0].clientMessageId, origin: "typed" },
		]);
		expect((await originRows())[0]).not.toHaveProperty("files");
		expect(await createdRows()).toHaveLength(2);
		machine.close();
	});

	it("a handoff that carries the chat history records the file the reviewer cannot read", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent: source } = await createSession(machine, deviceId, workspace.id);
		machine.model.transcripts.set(source.id, {
			messages: [
				{
					message: { id: "m1", role: "user", createdAt: new Date().toISOString() },
					parts: [{ id: "p1", messageId: "m1", role: "user", type: "text", text: "hello" }],
				},
			],
			permissions: [],
			status: "idle",
			usage: null,
			todos: [],
		});
		machine.onOp("session.prompt", () => ({}));
		await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${source.id}/handoff?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ prompt: "keep going", carry: true }),
				locals: user.locals,
			}
		);
		expect(await originRows()).toMatchObject([{ origin: "typed", files: 1 }]);
		machine.close();
	});

	it.each([
		["a new session", false],
		["a native fork", true],
	])("records what the composer saw of a handoff's prompt on %s", async (_name, native) => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent: source } = await createSession(machine, deviceId, workspace.id);
		let forks = 0;
		machine.onOp("session.fork", () => ({
			session: {
				id: `forked-${++forks}`,
				workspaceId: workspace.id,
				backend: "opencode",
				title: "Fork",
				status: "idle",
				modeId: null,
				modelId: null,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			},
		}));
		machine.onOp("session.prompt", () => ({}));
		for (const pasted of [true, false]) {
			const res = await forwarder(
				forwarderPOST,
				`/api/v2/code/v1/agents/${source.id}/handoff?device=${deviceId}`,
				{
					method: "POST",
					body: JSON.stringify({ prompt: "keep going", carry: false, native, pasted }),
					locals: user.locals,
				}
			);
			expect(res.status).toBe(200);
			const { agent } = await parse<{ agent: { id: string } }>(res);
			expect((await originRows()).filter((r) => r.sessionId === agent.id)).toMatchObject([
				{ origin: "typed", pasted },
			]);
		}
		expect(forks).toBe(native ? 2 : 0);
		machine.close();
	});

	it("records a session the panel creates, and one a handoff creates, but no native fork", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		expect(await createdRows()).toEqual([agent.id]);
		machine.close();
	});

	it("marks a prompt it withdrew from the queue, and none when the machine did not answer so", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		machine.onOp("session.prompt", () => ({}));
		let fail = false;
		machine.onOp("session.dequeue", () => {
			if (fail) throw new OpError("not_found", "already sent");
			return {};
		});
		const post = (path: string, body: Record<string, unknown>) =>
			forwarder(forwarderPOST, `/api/v2/code/v1/agents/${agent.id}/${path}?device=${deviceId}`, {
				method: "POST",
				body: JSON.stringify(body),
				locals: user.locals,
			});
		await post("messages", { text: "a", messageId: "q1" });
		await post("messages", { text: "b", messageId: "q2" });
		expect((await post("dequeue", { id: "q1" })).status).toBe(200);
		fail = true;
		expect((await post("dequeue", { id: "q2" })).status).toBe(404);
		// Never a row of its own for an id that was not recorded.
		fail = false;
		await post("dequeue", { id: "nobody" });
		const rows = await originRows();
		expect(Object.fromEntries(rows.map((r) => [r.clientMessageId, r.withdrawn]))).toEqual({
			q1: true,
			q2: undefined,
		});
		machine.close();
	});

	it("the records go with the session", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		const other = await createSession(machine, deviceId, workspace.id);
		machine.onOp("session.prompt", () => ({}));
		for (const id of [agent.id, other.agent.id]) {
			await forwarder(forwarderPOST, `/api/v2/code/v1/agents/${id}/messages?device=${deviceId}`, {
				method: "POST",
				body: JSON.stringify({ text: "hello" }),
				locals: user.locals,
			});
		}
		expect(await originRows()).toHaveLength(2);
		machine.onOp("session.delete", () => ({}));
		await forwarder(forwarderDELETE, `/api/v2/code/v1/agents/${agent.id}?device=${deviceId}`, {
			method: "DELETE",
			locals: user.locals,
		});
		expect(await originRows()).toMatchObject([{ sessionId: other.agent.id }]);
		machine.close();
	});
});

describe("the handoff route (parity plan §4.2(a))", () => {
	it("hands off to a new session on the same device, carrying the chat history as an attachment", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent: source } = await createSession(machine, deviceId, workspace.id);

		machine.model.transcripts.set(source.id, {
			messages: [
				{
					message: { id: "m1", role: "user", createdAt: new Date().toISOString() },
					parts: [
						{
							id: "p1",
							messageId: "m1",
							role: "user",
							type: "text",
							text: "please refactor this",
						},
					],
				},
			],
			permissions: [],
			status: "idle",
			usage: null,
			todos: [],
		});

		const promptArgs: Array<{
			text: string;
			attachments?: Array<{ mime: string; filename: string; url: string }>;
		}> = [];
		machine.onOp("session.prompt", (args: (typeof promptArgs)[number]) => {
			promptArgs.push(args);
			return {};
		});

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${source.id}/handoff?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ prompt: "keep going", carry: true }),
				locals: user.locals,
			}
		);
		expect(res.status).toBe(200);
		const { agent, deviceId: answeredDeviceId } = await parse<{
			agent: { id: string; title: string; workspaceId: string };
			deviceId: string;
		}>(res);
		expect(answeredDeviceId).toBe(deviceId);
		expect(agent.title).toBe("Fork: New session");
		expect(agent.workspaceId).toBe(workspace.id);
		expect(agent.id).not.toBe(source.id);

		expect(promptArgs).toHaveLength(1);
		expect(promptArgs[0].text).toBe("keep going");
		expect(promptArgs[0].attachments).toHaveLength(1);
		const attachment = promptArgs[0].attachments?.[0];
		expect(attachment?.mime).toBe("text/markdown");
		expect(attachment?.filename).toBe("chat-history.md");
		const [, base64] = attachment?.url.split(",") ?? [];
		expect(Buffer.from(base64 ?? "", "base64").toString("utf8")).toContain("please refactor this");

		machine.close();
	});

	it("forks natively when the machine can, with no history file, and falls back when it cannot", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent: source } = await createSession(machine, deviceId, workspace.id);

		const forks: Array<{ sessionId: string; messageId?: string; title?: string }> = [];
		const prompts: Array<{
			sessionId: string;
			text: string;
			clientMessageId?: string;
			attachments?: unknown[];
		}> = [];
		machine.onOp("session.fork", (args: (typeof forks)[number]) => {
			forks.push(args);
			return {
				session: {
					id: "forked-1",
					workspaceId: workspace.id,
					backend: "opencode",
					title: args.title ?? "",
					status: "idle",
					modeId: null,
					modelId: null,
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
				},
			};
		});
		machine.onOp("session.prompt", (args: (typeof prompts)[number]) => {
			prompts.push(args);
			return {};
		});

		// What the user typed in the source session before the fork.
		await collections.codeMessageOrigins.insertMany([
			{
				_id: new ObjectId(),
				userId: user.user._id,
				deviceId,
				sessionId: source.id,
				clientMessageId: "inherited-1",
				origin: "typed",
				at: new Date(),
			},
		]);
		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${source.id}/handoff?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({
					prompt: "carry on",
					carry: true,
					native: true,
					uptoMessageId: "msg_9",
				}),
				locals: user.locals,
			}
		);
		expect(res.status).toBe(200);
		const { agent } = await parse<{ agent: { id: string } }>(res);
		expect(agent.id).toBe("forked-1");
		// The fork is not one Cerea created from nothing.
		expect(await createdRows()).not.toContain("forked-1");
		expect(forks).toEqual([
			{ sessionId: source.id, messageId: "msg_9", title: "Fork: New session" },
		]);
		expect(prompts).toEqual([
			{ sessionId: "forked-1", text: "carry on", clientMessageId: expect.any(String) },
		]);
		// The fork's prompt is typed by the user and recorded under the id the machine got (ADR 0156).
		const rows = await originRows();
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					sessionId: "forked-1",
					clientMessageId: prompts[0].clientMessageId,
					origin: "typed",
				}),
				// The fork's inherited typed message keeps its provenance under the fork's id.
				expect.objectContaining({
					sessionId: "forked-1",
					clientMessageId: "inherited-1",
					origin: "typed",
				}),
				expect.objectContaining({ sessionId: source.id, clientMessageId: "inherited-1" }),
			])
		);

		machine.close();
	});

	it("hands off across the caller's own paired devices", async () => {
		const source = await connectAndPair();
		// Two devices for the same user, so each needs its own machine id —
		// `connectAndPair` reuses whatever `principal.machineId` `beforeEach`
		// minted, which a second call without this would collide on and
		// resolve to the first device's already-`paired` row instead of a
		// fresh `pending` one.
		principal = { ...principal, machineId: randomUUID() };
		const target = await connectAndPair();
		const sourceDeviceId = source.deviceId as string;
		const targetDeviceId = target.deviceId as string;
		const { workspace: sourceWs } = await createWorkspace(source, sourceDeviceId);
		const { agent: sourceAgent } = await createSession(source, sourceDeviceId, sourceWs.id);
		const { workspace: targetWs } = await createWorkspace(target, targetDeviceId);

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${sourceAgent.id}/handoff?device=${sourceDeviceId}`,
			{
				method: "POST",
				body: JSON.stringify({
					prompt: "continue on this box",
					carry: false,
					targetDevice: targetDeviceId,
					workspaceId: targetWs.id,
				}),
				locals: user.locals,
			}
		);
		expect(res.status).toBe(200);
		const { agent, deviceId: answeredDeviceId } = await parse<{
			agent: { id: string; workspaceId: string };
			deviceId: string;
		}>(res);
		expect(answeredDeviceId).toBe(targetDeviceId);
		expect(agent.workspaceId).toBe(targetWs.id);
		expect(target.model.sessions.map((s) => s.id)).toContain(agent.id);
		expect(source.model.sessions.map((s) => s.id)).not.toContain(agent.id);

		source.close();
		target.close();
	});

	it("refuses a target device owned by a different user", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const otherUser = await createTestUser();
		principal = { ...principal, userId: otherUser.user._id };
		const foreign = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {});
		openMachines.push(foreign);
		const { deviceId: foreignDeviceId } = await foreign.hello();
		await testRequest(devicesPATCH, {
			method: "PATCH",
			path: `/api/v2/code/devices?id=${foreignDeviceId}`,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "confirm" }),
			locals: otherUser.locals,
		});
		await foreign.waitForPaired();
		principal = { ...principal, userId: user.user._id };

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/handoff?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ prompt: "steal this", carry: false, targetDevice: foreignDeviceId }),
				locals: user.locals,
			}
		);
		expect(res.status).toBe(404);

		machine.close();
		foreign.close();
	});

	it("refuses a model the target device's policy disallows", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const createArgs: unknown[] = [];
		machine.onOp("session.create", (args: unknown) => {
			createArgs.push(args);
			return { session: {} };
		});

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agent.id}/handoff?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ prompt: "go", carry: false, modelId: "opencode/free-model" }),
				locals: user.locals,
			}
		);
		expect(res.status).toBe(403);
		expect(createArgs).toHaveLength(0);

		machine.close();
	});
});

describe("the SSE bridge over a live machine link", () => {
	it("emits a session.sync's snapshot on connect, and a live event on the tail", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);

		const controller = new AbortController();
		const res = await testRequest(streamGET, {
			path: `/api/v2/code/agents/${agent.id}/stream?device=${deviceId}`,
			params: { id: agent.id },
			locals: user.locals,
			signal: controller.signal,
		});
		expect(res.status).toBe(200);

		const reader = res.body?.getReader();
		expect(reader).toBeTruthy();
		if (!reader) return;

		// The snapshot's own frames arrive first, with no live activity needed: the (empty)
		// follow-up list that replaces whatever a client showed, then the empty snapshot's
		// turn state ("idle" status -> done).
		const queuedFrame = await readOneFrame(reader);
		expect(JSON.parse(queuedFrame.data)).toMatchObject({ type: "queued", queued: [] });
		const first = await readOneFrame(reader);
		expect(first.event).toBe("update");

		// The replay ends with the bridge's own marker (Cerea-internal, like
		// reset): everything after it is the live tail.
		const marker = await readOneFrame(reader);
		expect(JSON.parse(marker.data).type).toBe("historyDone");

		// A live permission event, pushed after the snapshot — the tail.
		machine.pushEvent(agent.id, {
			kind: "permission.asked",
			request: {
				id: "perm-1",
				sessionId: agent.id,
				tool: "bash",
				title: "run rm -rf build/",
				patterns: [],
				metadata: {},
				always: [],
			},
		});
		const second = await readOneFrame(reader);
		expect(JSON.parse(second.data).type).toBe("elicitation");

		controller.abort();
		await reader.cancel().catch(() => {});
		machine.close();
	});
});

/**
 * Tool-output images (PROTOCOL.md §6 session.attachment, §7 attachments): the
 * raw route is the one place a machine's bytes become something a browser
 * renders, so its refusals are the spec. The machine is untrusted: the type
 * comes from the bytes, the pixel count from the header, and the content must
 * hash to the sha asked for.
 */
describe("tool-output images through the forwarder", () => {
	const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

	function png(width: number, height: number, extra = 0): Buffer {
		const b = Buffer.alloc(33 + extra);
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
		Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(b, 8);
		b.writeUInt32BE(width, 16);
		b.writeUInt32BE(height, 20);
		return b;
	}

	async function attachmentSession() {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		return { machine, deviceId, agentId: agent.id };
	}

	function fetchImage(deviceId: string, agentId: string, digest: string, locals = user.locals) {
		return forwarder(
			forwarderGET,
			`/api/v2/code/v1/agents/${agentId}/attachments/${digest}?device=${deviceId}`,
			{ locals }
		);
	}

	it("serves the image inline, sandboxed, cacheable per sha, and audits it without content", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		const image = png(64, 48, 100);
		const asked: unknown[] = [];
		machine.onOp("session.attachment", (args: unknown) => {
			asked.push(args);
			return { mime: "image/png", data: image.toString("base64") };
		});

		const res = await fetchImage(deviceId, agentId, sha(image));
		expect(res.status).toBe(200);
		expect(asked).toEqual([{ sessionId: agentId, sha256: sha(image) }]);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(res.headers.get("content-disposition")).toBe("inline");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		// The route's own policy, then the app-wide frame-ancestors one as a second policy
		// (ALLOW_IFRAME is off by default); a browser enforces both.
		expect(res.headers.get("content-security-policy")).toBe(
			"sandbox; default-src 'none', frame-ancestors 'self';"
		);
		expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
		expect(Buffer.from(await res.arrayBuffer()).equals(image)).toBe(true);

		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(deviceId) })
			.toArray();
		expect(audited.map((a) => [a.action, a.path, a.bytes])).toEqual([
			["attachment.raw", `${agentId}/${sha(image)}`, image.length],
		]);
		expect(JSON.stringify(audited)).not.toContain(image.toString("base64").slice(0, 20));
		machine.close();
	});

	it("decides the type from the bytes: a PNG claimed as HTML is a PNG", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		const image = png(10, 10);
		machine.onOp("session.attachment", () => ({
			mime: "text/html",
			data: image.toString("base64"),
		}));
		const res = await fetchImage(deviceId, agentId, sha(image));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		machine.close();
	});

	it("refuses SVG and HTML however they are labelled", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		for (const body of [
			'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
			"<!doctype html><script>alert(1)</script>",
		]) {
			const bytes = Buffer.from(body);
			machine.onOp("session.attachment", () => ({
				mime: "image/png",
				data: bytes.toString("base64"),
			}));
			const res = await fetchImage(deviceId, agentId, sha(bytes));
			expect(res.status).toBe(415);
			expect(res.headers.get("content-type")).not.toContain("image/");
		}
		machine.close();
	});

	it("refuses a decompression bomb by its header, before serving a byte", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		const bomb = png(60000, 60000); // ~3.6 gigapixels in 33 bytes
		machine.onOp("session.attachment", () => ({
			mime: "image/png",
			data: bomb.toString("base64"),
		}));
		const res = await fetchImage(deviceId, agentId, sha(bomb));
		expect(res.status).toBe(413);
		machine.close();
	});

	it("refuses an image over 8 MiB", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		const big = png(100, 100, 8 * 1024 * 1024);
		machine.onOp("session.attachment", () => ({ mime: "image/png", data: big.toString("base64") }));
		expect((await fetchImage(deviceId, agentId, sha(big))).status).toBe(413);
		machine.close();
	});

	it("refuses bytes that are not the image whose sha was asked for", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		const listed = png(20, 20, 5);
		const swapped = png(20, 20, 6);
		machine.onOp("session.attachment", () => ({
			mime: "image/png",
			data: swapped.toString("base64"),
		}));
		expect((await fetchImage(deviceId, agentId, sha(listed))).status).toBe(502);
		machine.close();
	});

	it("maps the machine's answers: gone or unknown is 404, no capability is 404", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		machine.onOp("session.attachment", () => {
			throw new OpError("not_found", "this image is no longer on the machine");
		});
		const gone = await fetchImage(deviceId, agentId, "c".repeat(64));
		expect(gone.status).toBe(404);
		machine.onOp("session.attachment", () => {
			throw new OpError("unsupported", "backend fake has no toolImages capability");
		});
		expect((await fetchImage(deviceId, agentId, "c".repeat(64))).status).toBe(404);
		machine.close();
	});

	it("only accepts a lowercase 64-hex sha in the path, and never asks the machine otherwise", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		let asked = false;
		machine.onOp("session.attachment", () => {
			asked = true;
			return { mime: "image/png", data: "" };
		});
		for (const bad of ["abc", "C".repeat(64), "c".repeat(63), "c".repeat(65), "..%2F..%2Fetc"]) {
			const res = await fetchImage(deviceId, agentId, bad);
			expect(res.status).toBeGreaterThanOrEqual(400);
		}
		expect(asked).toBe(false);
		machine.close();
	});

	it("is not a capability: another person's request for this machine's image is refused", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		let asked = false;
		const image = png(8, 8);
		machine.onOp("session.attachment", () => {
			asked = true;
			return { mime: "image/png", data: image.toString("base64") };
		});
		const other = await createTestUser();
		const res = await fetchImage(deviceId, agentId, sha(image), other.locals);
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(res.status).not.toBe(200);
		expect(asked).toBe(false);
		machine.close();
	});

	it("carries the images to a reloaded view as urls, with no bytes on the stream", async () => {
		const { machine, deviceId, agentId } = await attachmentSession();
		const image = png(32, 32, 50);
		const digest = sha(image);
		machine.onOp("session.sync", () => ({
			epoch: "e1",
			seq: 3,
			snapshot: {
				messages: [
					{
						message: { id: "m1", role: "assistant", createdAt: new Date().toISOString() },
						parts: [
							{
								id: "p1",
								messageId: "m1",
								role: "assistant",
								type: "tool",
								callId: "call-1",
								tool: "playwright_screenshot",
								status: "completed",
								input: {},
								output: "ok",
								attachments: [{ sha256: digest, mime: "image/png", size: image.length }],
							},
						],
					},
				],
				permissions: [],
				questions: [],
				status: "idle",
				usage: null,
				todos: [],
			},
		}));

		const controller = new AbortController();
		const res = await testRequest(streamGET, {
			path: `/api/v2/code/agents/${agentId}/stream?device=${deviceId}`,
			params: { id: agentId },
			locals: user.locals,
			signal: controller.signal,
		});
		expect(res.status).toBe(200);
		const reader = res.body?.getReader();
		if (!reader) throw new Error("no stream body");
		let seen = "";
		for (let i = 0; i < 6 && !seen.includes(digest); i++) seen += (await readOneFrame(reader)).data;
		expect(seen).toContain(
			`/api/v2/code/v1/agents/${agentId}/attachments/${digest}?device=${deviceId}`
		);
		expect(seen).not.toContain(image.toString("base64").slice(0, 24));
		controller.abort();
		await reader.cancel().catch(() => {});
		machine.close();
	});
});

async function createWorkspace(
	_machine: FakeMachine,
	deviceId: string
): Promise<{ workspace: { id: string; name: string; path: string } }> {
	const res = await forwarder(forwarderPOST, `/api/v2/code/v1/workspaces?device=${deviceId}`, {
		method: "POST",
		body: JSON.stringify({ path: "/repo", title: "repo" }),
		locals: user.locals,
	});
	return parse(res);
}

async function createSession(
	_machine: FakeMachine,
	deviceId: string,
	workspaceId: string
): Promise<{ agent: { id: string } }> {
	const res = await forwarder(forwarderPOST, `/api/v2/code/v1/agents?device=${deviceId}`, {
		method: "POST",
		body: JSON.stringify({ workspaceId, provider: "opencode", posture: "plan" }),
		locals: user.locals,
	});
	return parse(res);
}

interface SseFrame {
	id?: string;
	event: string;
	data: string;
}

/** Read from the SSE stream until one full `\n\n`-terminated frame (an
 * `event:`/`data:` pair, or a heartbeat comment) is available, and return it
 * parsed. Heartbeats (`: heartbeat`) are skipped. */
async function readOneFrame(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	timeoutMs = 10_000
): Promise<SseFrame> {
	const decoder = new TextDecoder();
	let buffer = "";
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (Date.now() > deadline) throw new Error("timed out waiting for an SSE frame");
		const { value, done } = await reader.read();
		if (done) throw new Error("stream ended before a frame arrived");
		buffer += decoder.decode(value, { stream: true });
		const sep = buffer.indexOf("\n\n");
		if (sep === -1) continue;
		const raw = buffer.slice(0, sep);
		buffer = buffer.slice(sep + 2);
		if (raw.startsWith(":")) continue; // heartbeat comment
		const frame: SseFrame = { event: "message", data: "" };
		for (const line of raw.split("\n")) {
			if (line.startsWith("id: ")) frame.id = line.slice(4);
			else if (line.startsWith("event: ")) frame.event = line.slice(7);
			else if (line.startsWith("data: ")) frame.data = line.slice(6);
		}
		return frame;
	}
}

/**
 * The slash commands' two rows (PROTOCOL.md §6 backend.commands /
 * session.command): the listing maps the machine's Command shape onto the
 * panel's (and never carries a template), a run is zod-shaped, audited with
 * the command's own facts and never its arguments, and the machine's gate
 * refusals land on their statuses — 404 unknown, 409 changed-since-review,
 * 403 policy (the copy names the enroll flag), 400 invalid.
 */
describe("the slash commands' forwarder rows", () => {
	function commandFixture(overrides: Record<string, unknown> = {}) {
		return {
			name: "deploy",
			description: "ship it",
			source: "command",
			origin: "project",
			hints: ["$ARGUMENTS"],
			shell: true,
			shellSnippets: ["echo hello"],
			fileRefs: ["notes.md"],
			templateHash: "a".repeat(64),
			...overrides,
		};
	}

	async function machineWithCommands(options: Record<string, unknown> = {}) {
		const machine = await connectAndPair();
		machine.model.commands = [commandFixture(options) as never];
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		return { machine, deviceId, agentId: agent.id };
	}

	it("lists the session workspace's commands with their shell facts, and never a template", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		const res = await forwarder(
			forwarderGET,
			`/api/v2/code/v1/agents/${agentId}/commands?device=${deviceId}`,
			{ locals: user.locals }
		);
		expect(res.status).toBe(200);
		const { commands } = await parse<{ commands: Array<Record<string, unknown>> }>(res);
		expect(commands).toHaveLength(1);
		expect(commands[0]).toMatchObject({
			name: "deploy",
			origin: "project",
			shell: true,
			shellSnippets: ["echo hello"],
			templateHash: "a".repeat(64),
		});
		// The template itself never crosses this wire (PROTOCOL.md §6): the
		// snippets are what a person must see.
		expect(JSON.stringify(commands[0])).not.toContain("template:");
		machine.close();
	});

	it("maps a capability-less machine to 404, which the menu reads as panel-only", async () => {
		const machine = await connectAndPair();
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const { agent } = await createSession(machine, deviceId, workspace.id);
		// An old galopin without the capability answers `unsupported`
		// (PROTOCOL.md §6) — the forwarder maps that to the 404 the
		// composer reads as "panel commands only".
		machine.onOp("backend.commands", () => {
			throw new OpError("unsupported", "backend fake cannot list commands");
		});
		const res = await forwarder(
			forwarderGET,
			`/api/v2/code/v1/agents/${agent.id}/commands?device=${deviceId}`,
			{ locals: user.locals }
		);
		expect(res.status).toBe(404);
		machine.close();
	});

	it("runs a command: the op carries the arguments verbatim, a minted clientMessageId, and the templateHash", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		const commandArgs: Array<Record<string, unknown>> = [];
		machine.onOp("session.command", (args: Record<string, unknown>) => {
			commandArgs.push(args);
			return {};
		});

		const res = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ name: "deploy", arguments: "--env prod" }),
				locals: user.locals,
			}
		);
		expect(res.status).toBe(200);
		expect(commandArgs).toHaveLength(1);
		expect(commandArgs[0].name).toBe("deploy");
		expect(commandArgs[0].arguments).toBe("--env prod");
		expect(commandArgs[0].clientMessageId).toEqual(expect.any(String));
		// No templateHash travels unless the caller confirmed one (the
		// confirmation sheet's accept): the machine answers conflict on a
		// hash it disagrees with, and this run confirmed nothing.
		expect(commandArgs[0].templateHash).toBeUndefined();
		machine.close();
	});

	it("records what the composer saw of pasted text, and its pictures, with a message and a command", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		machine.onOp("session.prompt", () => ({}));
		machine.onOp("session.command", () => ({}));
		const post = (path: string, body: Record<string, unknown>) =>
			forwarder(forwarderPOST, `/api/v2/code/v1/agents/${agentId}/${path}?device=${deviceId}`, {
				method: "POST",
				body: JSON.stringify(body),
				locals: user.locals,
			});
		await post("messages", { text: "a", messageId: "p1", pasted: true });
		await post("messages", { text: "b", messageId: "p2", pasted: false });
		await post("messages", { text: "c", messageId: "p3" });
		await post("command", { name: "deploy", arguments: "", messageId: "p4", pasted: true });
		const rows = await originRows();
		expect(Object.fromEntries(rows.map((r) => [r.clientMessageId, r.pasted]))).toEqual({
			p1: true,
			p2: false,
			p3: undefined,
			p4: true,
		});
		const bad = await post("messages", { text: "d", pasted: "yes" });
		expect(bad.status).toBe(400);
		machine.close();
	});

	it("marks a slash command the machine refused, not one that may have gone through", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		let code: "conflict" | "forbidden" | "not_found" | "backend" = "conflict";
		machine.onOp("session.command", () => {
			throw new OpError(code, "no");
		});
		for (code of ["conflict", "forbidden", "not_found", "backend"] as const) {
			await forwarder(
				forwarderPOST,
				`/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`,
				{
					method: "POST",
					body: JSON.stringify({ name: "deploy", arguments: "", messageId: `r-${code}` }),
					locals: user.locals,
				}
			);
		}
		const rows = await originRows();
		expect(Object.fromEntries(rows.map((r) => [r.clientMessageId, r.withdrawn]))).toEqual({
			"r-conflict": true,
			"r-forbidden": true,
			"r-not_found": true,
			"r-backend": undefined,
		});
		machine.close();
	});

	it("records a slash command as its own origin, `command`, not `typed` (ADR 0156)", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		const sent: Array<{ clientMessageId?: string }> = [];
		machine.onOp("session.command", (args: { clientMessageId?: string }) => {
			sent.push(args);
			return {};
		});
		await forwarder(forwarderPOST, `/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`, {
			method: "POST",
			body: JSON.stringify({ name: "deploy", arguments: "--env prod", messageId: "cmd-1" }),
			locals: user.locals,
		});
		expect(sent[0].clientMessageId).toBe("cmd-1");
		expect(await originRows()).toMatchObject([
			{ sessionId: agentId, clientMessageId: "cmd-1", origin: "command" },
		]);
		machine.close();
	});

	it("audits the run with the command's own facts, and never its arguments", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		machine.onOp("session.command", () => ({}));
		await forwarder(forwarderPOST, `/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`, {
			method: "POST",
			body: JSON.stringify({ name: "deploy", arguments: "--env SECRET-VALUE" }),
			locals: user.locals,
		});
		const rows = await collections.codeAudit
			.find({ action: "code.command" })
			.sort({ _id: -1 })
			.limit(1)
			.toArray();
		expect(rows).toHaveLength(1);
		const row = rows[0] as Record<string, unknown>;
		expect(row.name).toBe("deploy");
		expect(row.origin).toBe("project");
		expect(row.shell).toBe("true");
		expect(row.outcome).toBe("run");
		expect(String(row.deviceId)).toBe(deviceId);
		expect(JSON.stringify(row)).not.toContain("SECRET-VALUE");
		expect(JSON.stringify(rows[0])).not.toContain("SECRET-VALUE");
		machine.close();
	});

	it("audits a wire-null shell as unknown, not false", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		machine.model.commands = [
			commandFixture({ name: "plain", shell: undefined, shellSnippets: undefined }) as never,
		];
		machine.onOp("session.command", () => ({}));
		await forwarder(forwarderPOST, `/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`, {
			method: "POST",
			body: JSON.stringify({ name: "plain", arguments: "" }),
			locals: user.locals,
		});
		const rows = await collections.codeAudit
			.find({ action: "code.command" })
			.sort({ _id: -1 })
			.limit(1)
			.toArray();
		expect(rows).toHaveLength(1);
		expect((rows[0] as Record<string, unknown>).shell).toBe("unknown");
		machine.close();
	});

	it("audits a refused run with the machine's refusal code", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		machine.onOp("session.command", () => {
			throw new OpError("conflict", "changed");
		});
		await forwarder(forwarderPOST, `/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`, {
			method: "POST",
			body: JSON.stringify({ name: "deploy", arguments: "" }),
			locals: user.locals,
		});
		const rows = await collections.codeAudit
			.find({ action: "code.command" })
			.sort({ _id: -1 })
			.limit(1)
			.toArray();
		expect(rows).toHaveLength(1);
		expect((rows[0] as Record<string, unknown>).outcome).toBe("conflict");
		machine.close();
	});

	it("refuses a malformed name with 400, and an unknown one with 404", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		const bad = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ name: "-nope", arguments: "" }),
				locals: user.locals,
			}
		);
		expect(bad.status).toBe(400);

		const unknown = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ name: "absent", arguments: "" }),
				locals: user.locals,
			}
		);
		expect(unknown.status).toBe(404);
		machine.close();
	});

	it("maps the machine's gate refusals: 409 conflict, 403 policy with the enroll flag named", async () => {
		const { machine, deviceId, agentId } = await machineWithCommands();
		machine.onOp("session.command", () => {
			throw new OpError(
				"conflict",
				"this command changed on the machine since it was reviewed; review it again"
			);
		});
		const conflict = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ name: "deploy", arguments: "" }),
				locals: user.locals,
			}
		);
		expect(conflict.status).toBe(409);
		expect(((await conflict.json()) as { message: string }).message).toContain("review it again");

		machine.onOp("session.command", () => {
			throw new OpError(
				"forbidden",
				"this command's template runs shell, and this machine denies command shell: re-enroll without --no-command-shell to allow it"
			);
		});
		const forbidden = await forwarder(
			forwarderPOST,
			`/api/v2/code/v1/agents/${agentId}/command?device=${deviceId}`,
			{
				method: "POST",
				body: JSON.stringify({ name: "deploy", arguments: "" }),
				locals: user.locals,
			}
		);
		expect(forbidden.status).toBe(403);
		expect(((await forbidden.json()) as { message: string }).message).toContain(
			"--no-command-shell"
		);
		machine.close();
	});
});

describe("uploading a file in chunks (files.upload.*)", () => {
	const POLICY = { workspaceRoots: [], allowFreeModels: false };
	const UPLOADER = {
		machine: { capabilities: { files: true, fileWrite: true, fileUpload: true } },
		policy: { ...POLICY, files: "read" as const, fileWrite: "allowed" as const },
	};
	const ENTRY = {
		name: "pic.bin",
		path: "docs/pic.bin",
		type: "file",
		size: 6,
		mtime: "2026-11-16T09:00:00Z",
		revision: "1:2:3:4",
		hidden: false,
		ignored: false,
		redacted: false,
	};

	function post(
		deviceId: string,
		workspaceId: string,
		phase: string,
		body: unknown,
		query = "",
		locals: App.Locals = user.locals
	) {
		const raw = body instanceof Uint8Array;
		return forwarder(
			forwarderPOST,
			`/api/v2/code/v1/workspaces/${workspaceId}/files/upload/${phase}?device=${deviceId}${query}`,
			{
				method: "POST",
				body: (raw ? body : JSON.stringify(body)) as unknown as string,
				json: !raw,
				locals,
			}
		);
	}

	it("forwards begin, ordered chunks as base64, and commit, and audits path and size without content", async () => {
		const machine = await connectAndPair(UPLOADER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const calls: Array<[string, unknown]> = [];
		machine.onOp(
			"files.upload.begin",
			(a: unknown) => (calls.push(["begin", a]), { uploadId: "u1" })
		);
		machine.onOp("files.upload.chunk", (a: { offset: number; content: string }) => {
			calls.push(["chunk", a]);
			return { received: a.offset + Buffer.from(a.content, "base64").length };
		});
		machine.onOp(
			"files.upload.commit",
			(a: unknown) => (calls.push(["commit", a]), { entry: ENTRY })
		);
		const begin = await post(deviceId, workspace.id, "begin", {
			dir: "docs",
			path: "sub/pic.bin",
			size: 6,
			overwrite: true,
			mkdirs: true,
		});
		expect(begin.status).toBe(200);
		expect(
			(
				await post(
					deviceId,
					workspace.id,
					"chunk",
					new Uint8Array([0, 255, 7]),
					"&uploadId=u1&offset=0"
				)
			).status
		).toBe(200);
		const second = await post(
			deviceId,
			workspace.id,
			"chunk",
			new Uint8Array([1, 2, 3]),
			"&uploadId=u1&offset=3"
		);
		expect((await parse<{ received: number }>(second)).received).toBe(6);
		const commit = await post(deviceId, workspace.id, "commit", {
			uploadId: "u1",
			path: "docs/sub/pic.bin",
		});
		expect(commit.status).toBe(200);
		expect(calls).toEqual([
			[
				"begin",
				{
					workspaceId: workspace.id,
					dir: "docs",
					path: "sub/pic.bin",
					size: 6,
					overwrite: true,
					mkdirs: true,
				},
			],
			[
				"chunk",
				{ uploadId: "u1", offset: 0, content: Buffer.from([0, 255, 7]).toString("base64") },
			],
			["chunk", { uploadId: "u1", offset: 3, content: Buffer.from([1, 2, 3]).toString("base64") }],
			["commit", { uploadId: "u1" }],
		]);
		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(deviceId) })
			.toArray();
		expect(audited.map((a) => [a.action, a.path, a.bytes, a.outcome])).toEqual([
			["files.upload", "docs/sub/pic.bin", 6, "ok"],
		]);
		machine.close();
	});

	it("answers an existing file 409 conflict at begin, and passes the machine's other refusals through", async () => {
		const machine = await connectAndPair(UPLOADER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		let mode = "conflict";
		machine.onOp("files.upload.begin", () => {
			throw mode === "conflict"
				? new OpError("conflict", "pic.bin exists", { revision: "1:2:3:4" })
				: new OpError("forbidden", "hidden by this machine's policy");
		});
		const body = { dir: ".", path: "pic.bin", size: 1 };
		expect((await post(deviceId, workspace.id, "begin", body)).status).toBe(409);
		mode = "forbidden";
		expect((await post(deviceId, workspace.id, "begin", { ...body, path: "id_rsa" })).status).toBe(
			403
		);
		machine.close();
	});

	it("refuses over 200 MiB at begin and a chunk over 16 MiB, before the machine", async () => {
		const machine = await connectAndPair(UPLOADER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		let forwarded = 0;
		machine.onOp("files.upload.begin", () => (forwarded++, { uploadId: "u" }));
		machine.onOp("files.upload.chunk", () => (forwarded++, { received: 0 }));
		const big = await post(deviceId, workspace.id, "begin", {
			dir: ".",
			path: "big.iso",
			size: 200 * 1024 * 1024 + 1,
		});
		expect(big.status).toBe(413);
		const chunk = await post(
			deviceId,
			workspace.id,
			"chunk",
			new Uint8Array(16 * 1024 * 1024 + 1),
			"&uploadId=u&offset=0"
		);
		expect(chunk.status).toBe(413);
		expect(forwarded).toBe(0);
		machine.close();
	});

	it("takes exactly 200 MiB declared, and abort reaches the machine", async () => {
		const machine = await connectAndPair(UPLOADER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const aborted: unknown[] = [];
		machine.onOp("files.upload.begin", () => ({ uploadId: "u9" }));
		machine.onOp("files.upload.abort", (a: unknown) => (aborted.push(a), {}));
		const ok = await post(deviceId, workspace.id, "begin", {
			dir: ".",
			path: "max.bin",
			size: 200 * 1024 * 1024,
		});
		expect(ok.status).toBe(200);
		expect((await post(deviceId, workspace.id, "abort", { uploadId: "u9" })).status).toBe(200);
		expect(aborted).toEqual([{ uploadId: "u9" }]);
		machine.close();
	});

	const REFUSED: Array<[string, typeof UPLOADER]> = [
		[
			"fileWrite is denied",
			{ ...UPLOADER, policy: { ...UPLOADER.policy, fileWrite: "denied" as never } },
		],
		["files are off", { ...UPLOADER, policy: { ...UPLOADER.policy, files: "off" as never } }],
		[
			"galopin has no fileUpload capability",
			{ ...UPLOADER, machine: { capabilities: { files: true, fileWrite: true } } as never },
		],
	];
	for (const [label, options] of REFUSED) {
		it(`is refused, and never reaches the machine, when ${label}`, async () => {
			const machine = await connectAndPair(options);
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			let forwarded = false;
			machine.onOp("files.upload.begin", () => ((forwarded = true), { uploadId: "u" }));
			const res = await post(deviceId, workspace.id, "begin", { dir: ".", path: "a.bin", size: 1 });
			expect(res.status).toBe(403);
			expect(forwarded).toBe(false);
			machine.close();
		});
	}

	it("refuses a device that belongs to a different user", async () => {
		const machine = await connectAndPair(UPLOADER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		let forwarded = false;
		machine.onOp("files.upload.begin", () => ((forwarded = true), { uploadId: "u" }));
		const other = await createTestUser();
		const res = await post(
			deviceId,
			workspace.id,
			"begin",
			{ dir: ".", path: "a.bin", size: 1 },
			"",
			other.locals
		);
		expect(res.status).toBe(404);
		expect(forwarded).toBe(false);
		machine.close();
	});
});

describe("downloading a folder as a zip (files.zip.*)", () => {
	const POLICY = { workspaceRoots: [], allowFreeModels: false };
	const READER = {
		machine: { capabilities: { files: true, folderDownload: true } },
		policy: { ...POLICY, files: "read" as const, fileWrite: "denied" as const },
	};
	function zip(deviceId: string, workspaceId: string, path: string, locals = user.locals) {
		return forwarder(
			forwarderGET,
			`/api/v2/code/v1/workspaces/${workspaceId}/files/zip?device=${deviceId}&path=${encodeURIComponent(path)}`,
			{ locals }
		);
	}

	it("streams the zip sequentially as an attachment named after the folder, with safe headers", async () => {
		const machine = await connectAndPair(READER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		machine.onOp("files.zip.begin", () => ({
			zipId: "z1",
			name: "my proj",
			files: 2,
			bytes: 9,
			skipped: 0,
		}));
		const parts = [Buffer.from("PK\x03"), Buffer.from("tail")];
		let i = 0;
		machine.onOp("files.zip.read", () => {
			const p = parts[i++];
			return { length: p.length, eof: i === parts.length, content: p.toString("base64") };
		});
		const res = await zip(deviceId, workspace.id, "my proj");
		expect(res.status).toBe(200);
		expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.concat(parts));
		expect(res.headers.get("content-type")).toBe("application/zip");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("content-security-policy")).toContain("sandbox");
		expect(res.headers.get("content-disposition")).toContain("filename*=UTF-8''my%20proj.zip");
		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(deviceId) })
			.toArray();
		expect(audited.map((a) => [a.action, a.path, a.bytes])).toEqual([["files.zip", "my proj", 9]]);
		machine.close();
	});

	it("maps the caps and refusals from galopin", async () => {
		const machine = await connectAndPair(READER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		let code: "too_large" | "forbidden" = "too_large";
		machine.onOp("files.zip.begin", () => {
			throw new OpError(code, "a folder is downloaded up to 20000 files");
		});
		expect((await zip(deviceId, workspace.id, "big")).status).toBe(413);
		code = "forbidden";
		expect((await zip(deviceId, workspace.id, "secrets")).status).toBe(403);
		machine.close();
	});

	const REFUSED: Array<[string, typeof READER]> = [
		["files are off", { ...READER, policy: { ...READER.policy, files: "off" as never } }],
		[
			"galopin has no folderDownload capability",
			{ ...READER, machine: { capabilities: { files: true } } as never },
		],
	];
	for (const [label, options] of REFUSED) {
		it(`is refused, and never reaches the machine, when ${label}`, async () => {
			const machine = await connectAndPair(options);
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			let forwarded = false;
			machine.onOp(
				"files.zip.begin",
				() => ((forwarded = true), { zipId: "z", name: "x", files: 0, bytes: 0, skipped: 0 })
			);
			expect((await zip(deviceId, workspace.id, ".")).status).toBe(403);
			expect(forwarded).toBe(false);
			machine.close();
		});
	}

	it("refuses a device that belongs to a different user", async () => {
		const machine = await connectAndPair(READER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		let forwarded = false;
		machine.onOp(
			"files.zip.begin",
			() => ((forwarded = true), { zipId: "z", name: "x", files: 0, bytes: 0, skipped: 0 })
		);
		const other = await createTestUser();
		expect((await zip(deviceId, workspace.id, ".", other.locals)).status).toBe(404);
		expect(forwarded).toBe(false);
		machine.close();
	});
});

describe("downloading a file (files.download)", () => {
	const POLICY = { workspaceRoots: [], allowFreeModels: false };
	// Reading is enough: fileWrite is denied here on purpose.
	const READER = {
		machine: { capabilities: { files: true, fileDownload: true } },
		policy: { ...POLICY, files: "read" as const, fileWrite: "denied" as const },
	};
	const result = (over: Record<string, unknown>) => ({
		path: "a.bin",
		revision: "r1",
		size: 6,
		offset: 0,
		length: 3,
		eof: false,
		kind: "binary",
		mime: "application/octet-stream",
		encoding: "base64",
		content: Buffer.from([0, 255, 7]).toString("base64"),
		...over,
	});
	function download(deviceId: string, workspaceId: string, path: string, locals = user.locals) {
		return forwarder(
			forwarderGET,
			`/api/v2/code/v1/workspaces/${workspaceId}/files/download?device=${deviceId}&path=${encodeURIComponent(path)}`,
			{ locals }
		);
	}

	it("streams the chunks as one attachment with safe headers, and audits the path and size", async () => {
		const machine = await connectAndPair(READER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		const offsets: number[] = [];
		machine.onOp("files.download", (args: { offset: number }) => {
			offsets.push(args.offset);
			return args.offset === 0
				? result({})
				: result({
						offset: 3,
						eof: true,
						content: Buffer.from([1, 2, 3]).toString("base64"),
					});
		});
		const res = await download(deviceId, workspace.id, "dir/ré port.html");
		expect(res.status).toBe(200);
		expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([0, 255, 7, 1, 2, 3]));
		expect(offsets).toEqual([0, 3]);
		expect(res.headers.get("content-type")).toBe("application/octet-stream");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("content-length")).toBe("6");
		const disposition = res.headers.get("content-disposition") ?? "";
		expect(disposition).toContain("attachment");
		expect(disposition).toContain("filename*=UTF-8''r%C3%A9%20port.html");
		const audited = await collections.codeAudit
			.find({ deviceId: new ObjectId(deviceId) })
			.toArray();
		expect(audited.map((a) => [a.action, a.path, a.bytes])).toEqual([
			["files.download", "dir/ré port.html", 6],
		]);
		machine.close();
	});

	it("maps the machine's refusals (deny list, too large) and never serves a script as itself", async () => {
		const machine = await connectAndPair(READER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		let mode = "deny";
		machine.onOp("files.download", () => {
			if (mode === "deny") throw new OpError("forbidden", "hidden by this machine's policy");
			if (mode === "big") throw new OpError("too_large", "a file is downloaded up to 100 MiB");
			return result({ mime: "image/svg+xml", eof: true, size: 3 });
		});
		expect((await download(deviceId, workspace.id, "id_rsa")).status).toBe(403);
		mode = "big";
		expect((await download(deviceId, workspace.id, "huge.iso")).status).toBe(413);
		mode = "svg";
		const svg = await download(deviceId, workspace.id, "x.svg");
		expect(svg.headers.get("content-type")).toBe("application/octet-stream");
		machine.close();
	});

	const REFUSED: Array<[string, typeof READER]> = [
		["files are off", { ...READER, policy: { ...READER.policy, files: "off" as never } }],
		[
			"galopin has no fileDownload capability",
			{ ...READER, machine: { capabilities: { files: true } } as never },
		],
	];
	for (const [label, options] of REFUSED) {
		it(`is refused, and never reaches the machine, when ${label}`, async () => {
			const machine = await connectAndPair(options);
			const deviceId = machine.deviceId as string;
			const { workspace } = await createWorkspace(machine, deviceId);
			let forwarded = false;
			machine.onOp("files.download", () => {
				forwarded = true;
				return result({ eof: true });
			});
			expect((await download(deviceId, workspace.id, "a.bin")).status).toBe(403);
			expect(forwarded).toBe(false);
			machine.close();
		});
	}

	it("refuses a device that belongs to a different user", async () => {
		const machine = await connectAndPair(READER);
		const deviceId = machine.deviceId as string;
		const { workspace } = await createWorkspace(machine, deviceId);
		let forwarded = false;
		machine.onOp("files.download", () => {
			forwarded = true;
			return result({ eof: true });
		});
		const other = await createTestUser();
		expect((await download(deviceId, workspace.id, "a.bin", other.locals)).status).toBe(404);
		expect(forwarded).toBe(false);
		machine.close();
	});
});

describe("how many files the reviewer cannot read went with a prompt (ADR 0156)", () => {
	it("counts what is not a picture", () => {
		const of = (mime: string) => ({ type: "file" as const, mime, filename: "f", url: "data:," });
		expect(unseenFiles([])).toBe(0);
		expect(unseenFiles([of("image/png"), of("image/jpeg")])).toBe(0);
		expect(
			unseenFiles([of("text/plain"), of("image/png"), of("image/svg+xml"), of("application/pdf")])
		).toBe(3);
	});
});
