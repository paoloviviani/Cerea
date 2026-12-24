/**
 * The artifact, MCP app and dashboard endpoints of `/api/v3`, through the real request hook, with a
 * real MongoDB and blob store. The computer is replaced by what each test says it answers, and the
 * page's tool call by a stand-in for the gate, which `pageCall.spec.ts` covers.
 */
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";
import type { TestUser } from "#lib/server/api/__tests__/testHelpers.ts";

const world = vi.hoisted(() => ({
	agents: true,
	apps: "all",
	link: {} as Record<string, unknown>,
	caps: { fileTransfer: true, fileWrite: true } as Record<string, boolean> | null,
	gate: vi.fn(),
	origin: undefined as string | undefined,
	space: vi.fn(async () => "live"),
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const actual = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...actual,
		appConfig: new Proxy(actual.appConfig, {
			get: (target, p) =>
				p === "PUBLIC_ORIGIN" && world.origin !== undefined ? world.origin : Reflect.get(target, p),
		}),
	};
});
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => world.agents,
	codeAgentsAllowedFor: async () => world.agents,
	codeFilesEnabled: () => true,
	codeFileWriteEnabled: () => true,
}));
vi.mock("#lib/server/mcp/appsMode.ts", async (original) => ({
	...(await original<typeof import("#lib/server/mcp/appsMode.ts")>()),
	appsMode: () => world.apps,
}));
vi.mock("#lib/server/code/machines.ts", async (original) => ({
	...(await original<typeof import("#lib/server/code/machines.ts")>()),
	deviceMachineCapabilities: () => world.caps,
	MachineLink: class {
		constructor() {
			return new Proxy(this, { get: (_t, k) => world.link[k as string] });
		}
	},
}));
vi.mock("#lib/server/mcp/apps/pageCall.ts", () => ({ callToolFromPage: world.gate }));
vi.mock("#lib/server/trackioSpace.ts", () => ({ fetchTrackioSpaceStatus: world.space }));

const { ready } = await import("#lib/server/database.ts");
await ready;
const { collections } = await import("#lib/server/database.ts");
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { conversationOf, message } = await import("./apiHarness.ts");
const { putContentBlob } = await import("#lib/server/blobs/contentAddressed.ts");
const { deleteVersions, registerVersion } = await import("#lib/server/transfer/fileRegistry.ts");
const { storeDeliverable, MCP_APP_FILE_TOOL } =
	await import("#lib/server/execution/deliverables.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { OpError } = await import("#lib/types/machineProtocol.ts");
const { ENDPOINTS } = await import("#lib/api/v3/registry.ts");
const contract = await import("#lib/api/v3/artifacts.ts");

const routes = import.meta.glob(
	"/src/routes/api/v3/{artifacts,trackio,agents/artifacts,conversations/\\[id\\]/{artifacts,mcp-apps,messages,files}}/**/+server.ts",
	{ eager: true }
) as Record<string, Record<string, RequestHandler>>;
const handler = (path: string, method = "GET") => {
	const found = routes[`/src/routes/api/v3${path}/+server.ts`]?.[method];
	if (!found) throw new Error(`no route ${method} ${path}`);
	return found;
};

/** A user's three callers, the app's sign-in one that needs no gateway to stay good. */
async function caller() {
	const made = await testCaller();
	const { accessToken } = await signIn(made.user._id, {
		boundUntil: new Date(Date.now() + 3_600_000),
	});
	const app: typeof made.app = (route, path, options = {}) =>
		made.signedOut(route, path, {
			...options,
			headers: { authorization: `Bearer ${accessToken}`, ...options.headers },
		});
	return { ...made, app };
}

type Caller = Awaited<ReturnType<typeof testCaller>>;
type As = Caller["app"];

/** Call a route as one of the callers, with the path's `[names]` filled in. */
function go(
	as: As,
	method: string,
	route: string,
	{
		params = {},
		query = {},
		body,
		headers,
	}: {
		params?: Record<string, string>;
		query?: Record<string, string>;
		body?: unknown;
		headers?: Record<string, string>;
	} = {}
) {
	const path = `/api/v3${route.replace(/\[(\w+)\]/g, (_, name) => params[name])}`;
	const search = new URLSearchParams(query).toString();
	return as(handler(route, method), `${path}${search ? `?${search}` : ""}`, {
		method,
		params,
		body,
		headers,
	});
}

const code = async (res: Response) => (await res.json()).code as string;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

afterEach(async () => {
	Object.assign(world, { agents: true, apps: "all", link: {}, origin: undefined });
	world.caps = { fileTransfer: true, fileWrite: true };
	world.gate.mockReset();
	world.space.mockClear();
	await cleanupTestData();
	await collections.fileRegistry.deleteMany({});
	await collections.fileScopeUsage.deleteMany({});
	await collections.codeDevices.deleteMany({});
	await collections.codeExecutionOutputs.deleteMany({});
});

const artifactTag = (body: string) =>
	`<artifact identifier="notes" type="markdown" title="Meeting notes">${body}</artifact>`;

/** A chat with two versions of a text artifact and two of a produced file. */
async function chatWithArtifacts(owner: Caller, extra: object = {}) {
	const id = await conversationOf(owner as unknown as TestUser, {
		title: "Planning",
		projectId: null,
		rootMessageId: "s",
		messages: [
			message("s", "system", "", { children: ["u"] }),
			message("u", "user", "Write", { ancestors: ["s"], children: ["a"] }),
			message("a", "assistant", artifactTag("first"), {
				ancestors: ["s", "u"],
				children: ["u2"],
			}),
			message("u2", "user", "Again", { ancestors: ["s", "u", "a"], children: ["a2"] }),
			message("a2", "assistant", artifactTag("second"), { ancestors: ["s", "u", "a", "u2"] }),
		],
		...extra,
	});
	for (const [bytes, messageId] of [
		["v1", "a"],
		["v2", "a2"],
	]) {
		const stored = await storeDeliverable({
			conversationId: id,
			userId: owner.user._id,
			name: "report.csv",
			mime: "text/csv",
			bytes: Buffer.from(bytes),
			messageId,
		});
		expect(stored.ok).toBe(true);
	}
	return id;
}

const list = (as: As, query: Record<string, string> = { projectId: "none" }) =>
	go(as, "GET", "/artifacts", { query });
const items = async (as: As, query?: Record<string, string>) => {
	const res = await list(as, query);
	expect(res.status).toBe(200);
	return contract.listArtifactsEndpoint.response.parse(await res.json());
};

describe("the artifacts list", () => {
	it("gives a produced file's digest to the web session alone", async () => {
		const me = await caller();
		await chatWithArtifacts(me);
		const fileOf = async (as: As) => (await items(as)).items.find((item) => item.kind === "file");
		expect((await fileOf(me.web))?.web).toEqual({ sha256: sha("v2") });
		expect((await fileOf(me.app))?.web).toBeUndefined();
	});

	it("lists the user's own, with ids the files endpoints answer to", async () => {
		const me = await caller();
		const id = await chatWithArtifacts(me);

		const page = await items(me.app);
		expect(page.items.map((item) => [item.kind, item.name, item.versionCount]).sort()).toEqual([
			["artifact", "Meeting notes", 2],
			["file", "report.csv", 2],
		]);
		const file = page.items.find((item) => item.kind === "file");
		const content = await go(
			me.app,
			"GET",
			"/conversations/[id]/files/[fileId]/versions/[versionId]/content",
			{
				params: {
					id: id.toString(),
					fileId: file?.fileId ?? "",
					versionId: file?.versionId ?? "",
				},
			}
		);
		expect(await content.text()).toBe("v2");

		const stranger = await caller();
		expect((await items(stranger.app)).items).toEqual([]);
		expect((await list(me.signedOut)).status).toBe(401);
	});

	it("finds rows stored under the user's person key", async () => {
		const me = await caller();
		const id = await chatWithArtifacts(me);
		const key = `gw-${me.user._id}`;
		await collections.users.updateOne({ _id: me.user._id }, { $set: { gatewayUserId: key } });
		await collections.conversations.updateOne({ _id: id }, { $set: { userId: key } });
		await collections.codeExecutionOutputs.updateMany(
			{ conversationId: id },
			{ $set: { userId: key } }
		);

		const page = await items(me.app);
		expect(page.items.map((item) => item.name).sort()).toEqual(["Meeting notes", "report.csv"]);
	});

	it("says which file a privacy rule withheld", async () => {
		const me = await caller();
		await chatWithArtifacts(me);
		const fileOf = async () => (await items(me.app)).items.find((item) => item.kind === "file");
		expect((await fileOf())?.withheld).toBeUndefined();

		await collections.codeExecutionOutputs.updateOne(
			{ sha256: sha("v2") },
			{ $set: { withheld: { rule: "secrets" } } }
		);

		expect((await fileOf())?.withheld).toEqual({ rule: "secrets" });
	});

	it("filters by name and pages with a cursor", async () => {
		const me = await caller();
		await chatWithArtifacts(me);

		expect((await items(me.web, { projectId: "none", q: "MEET" })).items).toHaveLength(1);
		const first = await items(me.web, { projectId: "none", limit: "1" });
		expect(first.nextCursor).not.toBeNull();
		const rest = await items(me.web, {
			projectId: "none",
			limit: "1",
			cursor: first.nextCursor ?? "",
		});
		expect(rest.items).toHaveLength(1);
		expect(rest.items[0].name).not.toBe(first.items[0].name);
		expect(rest.nextCursor).toBeNull();
		expect((await list(me.web, {})).status).toBe(400);
	});

	it("shows a shared project's member only their own chats", async () => {
		const owner = await caller();
		const member = await caller();
		await collections.users.updateOne(
			{ _id: member.user._id },
			{ $set: { email: "member@example.test" } }
		);
		const projectId = new ObjectId();
		await collections.projects.insertOne({
			_id: projectId,
			userId: owner.user._id,
			name: "Shared",
			shares: [{ kind: "user", email: "member@example.test" }],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await chatWithArtifacts(owner, { projectId });
		const query = { projectId: projectId.toString() };

		expect((await items(owner.app, query)).items).toHaveLength(2);
		expect((await items(member.app, query)).items).toEqual([]);
		await chatWithArtifacts(member, { projectId, title: "Mine" });
		const theirs = await items(member.app, query);
		expect(theirs.items.map((item) => item.conversationTitle)).toEqual(["Mine", "Mine"]);
		const stranger = await caller();
		expect((await list(stranger.app, query)).status).toBe(404);
	});
});

describe("a text artifact's download and older versions", () => {
	const TEXT = "/conversations/[id]/artifacts/content";
	const OLDER = "/conversations/[id]/artifacts/older-versions";

	it("downloads the latest version, never to be rendered, for the owner alone", async () => {
		const me = await caller();
		const params = { id: (await chatWithArtifacts(me)).toString() };
		const query = { identifier: "notes" };

		const res = await go(me.app, "GET", TEXT, { params, query });
		expect(await res.text()).toBe("second");
		expect(res.headers.get("content-disposition")).toContain("attachment");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");

		const stranger = await caller();
		expect((await go(stranger.app, "GET", TEXT, { params, query })).status).toBe(404);
		expect((await go(me.signedOut, "GET", TEXT, { params, query })).status).toBe(401);
		expect((await go(me.app, "GET", TEXT, { params, query: { identifier: "none" } })).status).toBe(
			404
		);
	});

	it("deletes the older versions, and tells only the web which", async () => {
		const me = await caller();
		const id = (await chatWithArtifacts(me)).toString();
		const params = { id };

		const stranger = await caller();
		const query = { identifier: "notes" };
		expect((await go(stranger.app, "DELETE", OLDER, { params, query })).status).toBe(404);
		expect((await go(me.signedOut, "DELETE", OLDER, { params, query })).status).toBe(401);

		const app = await (await go(me.app, "DELETE", OLDER, { params, query })).json();
		expect(app).toEqual({ deleted: 1, keptShared: 0, freedFiles: 0 });
		const web = await (await go(me.web, "DELETE", OLDER, { params, query })).json();
		expect(web.web.pruned).toHaveLength(1);
	});
});

const DEVICE = new ObjectId();
const PAGE = "<p>1</p>";

async function computer(userId: ObjectId, over: object = {}) {
	await collections.codeDevices.insertOne({
		_id: DEVICE,
		userId,
		machineId: `m-${DEVICE}`,
		name: "Studio",
		status: "paired",
		policy: { files: "on", fileWrite: "allowed" },
		machine: { capabilities: { fileWrite: true, fileTransfer: true } },
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	} as never);
}

async function copy(
	userId: ObjectId,
	path = "notes/plan.md",
	bodies = ["# Plan\n"],
	styles: string[] = []
) {
	for (const [index, body] of bodies.entries()) {
		const style = styles[index];
		if (style !== undefined) {
			await putContentBlob(collections.blobStore, userId, Buffer.from(style));
		}
		await putContentBlob(collections.blobStore, userId, Buffer.from(body));
		await registerVersion({
			userId,
			scope: { kind: "agentSession", deviceId: DEVICE.toHexString(), sessionId: "s1" },
			path,
			provenance: {
				kind: "machine",
				deviceId: DEVICE.toHexString(),
				sessionId: "s1",
				workspaceId: "w1",
				path,
			},
			version: {
				sha256: sha(body),
				size: body.length,
				mime: "text/markdown",
				author: "agent",
				at: new Date(),
				revision: "r1",
				shownRevision: "r1",
				callId: `call_${index}`,
				...(style !== undefined
					? { files: [{ relPath: "page.css", sha256: sha(style), size: style.length }] }
					: {}),
			},
		});
	}
	const row = await collections.fileRegistry.findOne({ userId, path });
	if (!row) throw new Error("not registered");
	return row._id.toHexString();
}

const COPIES = "/agents/artifacts";
const VERSIONS = "/agents/artifacts/[id]/versions";
const BYTES = "/agents/artifacts/[id]/versions/[versionId]/content";
const PRUNE = "/agents/artifacts/[id]/older-versions";
const session = { computerId: DEVICE.toHexString(), sessionId: "s1" };

/** A copy's versions as the API names them, oldest first. */
async function versionsOf(as: As): Promise<string[]> {
	const res = await go(as, "GET", COPIES, { query: session });
	return (await res.json()).items[0].versions.map((v: { id: string }) => v.id);
}

async function owns() {
	const me = await caller();
	await computer(me.user._id);
	return { me, stranger: await caller(), id: await copy(me.user._id) };
}

describe("an agent's copies", () => {
	it("lists them with the computer's name, a revoked computer's too", async () => {
		const { me, stranger, id } = await owns();

		const res = await go(me.app, "GET", COPIES, { query: session });
		const body = contract.listAgentArtifactsEndpoint.response.parse(await res.json());
		expect(body.computerName).toBe("Studio");
		expect(body.items).toMatchObject([
			{ id, path: "notes/plan.md", versions: [{ author: "agent" }] },
		]);

		await collections.codeDevices.updateOne({ _id: DEVICE }, { $set: { status: "revoked" } });
		expect((await go(me.app, "GET", COPIES, { query: session })).status).toBe(200);
		expect((await go(stranger.app, "GET", COPIES, { query: session })).status).toBe(404);
		expect((await go(me.signedOut, "GET", COPIES, { query: session })).status).toBe(401);
		world.agents = false;
		expect((await go(me.app, "GET", COPIES, { query: session })).status).toBe(404);
		// Nor in the list of everything, where they are otherwise one item each.
		expect((await items(me.app)).items).toEqual([]);
		world.agents = true;
		const [versionId] = await versionsOf(me.app);
		expect((await items(me.app)).items).toMatchObject([
			{ kind: "agent", versionId, agent: { artifactId: id } },
		]);
	});

	it("adds a version's digest for the web session alone", async () => {
		const { me } = await owns();
		await collections.sessions.updateMany({}, { $set: { authTime: new Date() } });
		const first = async (as: As) =>
			(await (await go(as, "GET", COPIES, { query: session })).json()).items[0].versions[0];
		expect((await first(me.web)).web.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(await first(me.app)).not.toHaveProperty("web");
	});

	it("asks for a recent sign-in", async () => {
		const { me, id } = await owns();
		const stale = await signIn(me.user._id, {
			authTime: new Date(Date.now() - 8 * 86_400_000),
			boundUntil: new Date(Date.now() + 3_600_000),
		});
		const res = await go(me.app, "GET", BYTES, {
			params: { id, versionId: (await versionsOf(me.app))[0] },
			headers: { authorization: `Bearer ${stale.accessToken}` },
		});
		expect(await code(res)).toBe("reauth_required");
	});

	it("serves a version as a download, to its owner alone", async () => {
		const { me, stranger, id } = await owns();
		const params = { id, versionId: (await versionsOf(me.app))[0] };

		const res = await go(me.app, "GET", BYTES, { params });
		expect(await res.text()).toBe("# Plan\n");
		expect(res.headers.get("content-type")).toBe("application/octet-stream");
		expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
		expect((await go(stranger.app, "GET", BYTES, { params })).status).toBe(404);
		expect((await go(me.signedOut, "GET", BYTES, { params })).status).toBe(401);
		expect((await go(me.app, "GET", BYTES, { params, query: { file: "x" } })).status).toBe(404);
		world.agents = false;
		expect((await go(me.app, "GET", BYTES, { params })).status).toBe(404);
	});

	it("answers the copy already made for a show, and refuses a show the computer does not list", async () => {
		const { me, stranger } = await owns();
		const body = {
			...session,
			workspaceId: "w1",
			path: "notes/plan.md",
			callId: "call_0",
		};

		const done = await (await go(me.app, "POST", COPIES, { body })).json();
		expect(done).toMatchObject({ copied: true, artifact: { path: "notes/plan.md" } });
		expect((await go(stranger.app, "POST", COPIES, { body })).status).toBe(404);
		expect((await go(me.signedOut, "POST", COPIES, { body })).status).toBe(401);

		world.link.sessionGet = async () => ({ session: { workspaceId: "elsewhere" } });
		const other = { ...body, path: "other.md" };
		expect((await go(me.app, "POST", COPIES, { body: other })).status).toBe(404);
		world.link.sessionGet = async () => {
			throw new OpError("unavailable", "gone");
		};
		const offline = await (await go(me.app, "POST", COPIES, { body: other })).json();
		expect(offline).toEqual({ copied: false, reason: "unavailable" });
		expect((await go(me.app, "POST", COPIES, { body: { ...body, path: "../up" } })).status).toBe(
			400
		);
	});

	const editOf = async (as: As) => ({
		baseVersionId: (await versionsOf(as))[0],
		content: "# Plan\nMore\n",
		editSession: "e1",
	});

	it("writes an edit back against the copy's revision", async () => {
		const { me, stranger, id } = await owns();
		const pulled: unknown[] = [];
		world.link.filesPull = async (args: { sha256: string; size: number }) => {
			pulled.push(args);
			return { entry: { revision: "r2" }, sha256: args.sha256, size: args.size };
		};
		const params = { id };
		const edit = await editOf(me.app);

		expect((await go(stranger.app, "POST", VERSIONS, { params, body: edit })).status).toBe(404);
		expect((await go(me.signedOut, "POST", VERSIONS, { params, body: edit })).status).toBe(401);
		const same = { ...edit, content: "# Plan\n" };
		expect(await (await go(me.app, "POST", VERSIONS, { params, body: same })).json()).toEqual({
			saved: false,
		});
		expect(pulled).toEqual([]);

		const res = await go(me.app, "POST", VERSIONS, { params, body: edit });
		const body = await res.json();
		expect(body.saved).toBe(true);
		expect(body.artifact.versions.at(-1)).toMatchObject({ author: "user", revision: "r2" });
		expect(pulled).toMatchObject([{ path: "notes/plan.md", ifRevision: "r1" }]);
	});

	it("never overwrites a file that changed, and says what is in the way", async () => {
		const { me, id } = await owns();
		const params = { id };
		const edit = await editOf(me.app);
		world.link.filesPull = async () => {
			throw new OpError("conflict", "changed", { revision: "r9" });
		};
		const res = await go(me.app, "POST", VERSIONS, { params, body: edit });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			code: "file_changed",
			details: { revision: "r9" },
		});

		world.caps = null;
		expect(await code(await go(me.app, "POST", VERSIONS, { params, body: edit }))).toBe(
			"computer_offline"
		);
		await collections.codeDevices.updateOne(
			{ _id: DEVICE },
			{ $set: { "policy.fileWrite": "denied" } }
		);
		expect(await code(await go(me.app, "POST", VERSIONS, { params, body: edit }))).toBe(
			"refused_by_computer"
		);
		world.agents = false;
		expect((await go(me.app, "POST", VERSIONS, { params, body: edit })).status).toBe(404);
	});

	it("deletes older versions of the owner's copy", async () => {
		const me = await caller();
		await computer(me.user._id);
		const id = await copy(me.user._id, "a.md", ["1", "2"]);
		const stranger = await caller();

		expect((await go(stranger.app, "DELETE", PRUNE, { params: { id } })).status).toBe(404);
		expect((await go(me.signedOut, "DELETE", PRUNE, { params: { id } })).status).toBe(401);
		world.agents = false;
		expect((await go(me.app, "DELETE", PRUNE, { params: { id } })).status).toBe(404);
		world.agents = true;
		const [, latest] = await versionsOf(me.app);
		const res = await go(me.app, "DELETE", PRUNE, { params: { id } });
		expect(await res.json()).toEqual({ deleted: 1, keptShared: 0, keptVersionIds: [latest] });
	});

	it("gives each version its own id, also with the same page and another stylesheet", async () => {
		const me = await caller();
		await computer(me.user._id);
		const id = await copy(me.user._id, "p.html", ["<p>", "<p>"], ["a{}", "b{}"]);

		const ids = await versionsOf(me.app);
		expect(new Set(ids).size).toBe(2);
		for (const [index, css] of ["a{}", "b{}"].entries()) {
			const res = await go(me.app, "GET", BYTES, {
				params: { id, versionId: ids[index] },
				query: { file: "page.css" },
			});
			expect(await res.text()).toBe(css);
		}
		expect((await items(me.app)).items).toMatchObject([{ versionId: ids[1] }]);
	});

	it("tells a returned content from its first appearance, and edits from the latest", async () => {
		const me = await caller();
		await computer(me.user._id);
		const id = await copy(me.user._id, "a.md", ["A\n", "B\n", "A\n"]);
		const ids = await versionsOf(me.app);
		expect(new Set(ids).size).toBe(3);
		world.link.filesPull = async (args: { sha256: string; size: number }) => ({
			entry: { revision: "r2" },
			sha256: args.sha256,
			size: args.size,
		});
		const save = (baseVersionId: string) =>
			go(me.app, "POST", VERSIONS, {
				params: { id },
				body: { baseVersionId, content: "C\n", editSession: "e1" },
			});

		expect(await code(await save(ids[0]))).toBe("file_changed");
		expect((await (await save(ids[2])).json()).saved).toBe(true);
	});

	it("never deletes the version that is latest when the delete is written", async () => {
		const me = await caller();
		await computer(me.user._id);
		const id = await copy(me.user._id, "a.md", ["1", "2"]);

		await deleteVersions(me.user._id, new ObjectId(id), [sha("1"), sha("2")], {
			keepLatest: true,
		});

		const row = await collections.fileRegistry.findOne({ _id: new ObjectId(id) });
		expect(row?.versions.map((v) => v.sha256)).toEqual([sha("2")]);
	});
});

/** A chat holding a page of a connector on the user's computer, and the reply that shows it. */
async function chatWithApp() {
	const me = await caller();
	await computer(me.user._id);
	const connector = `local:${DEVICE.toHexString()}:maps`;
	const bytes = Buffer.from(PAGE);
	const snapshot = {
		connector,
		server: "Maps",
		tool: "show",
		uri: "ui://maps/page",
		sha256: sha(PAGE),
		size: bytes.length,
		csp: { connectDomains: ["https://api.example.test", "not a domain"] },
	};
	const id = await conversationOf(me as unknown as TestUser, {
		rootMessageId: "s",
		messages: [
			message("s", "system", "", { children: ["u"] }),
			message("u", "user", "Map", { ancestors: ["s"], children: ["a"] }),
			message("a", "assistant", "Here", {
				ancestors: ["s", "u"],
				updates: [
					{
						type: "tool",
						subtype: "result",
						uuid: "t1",
						result: {
							status: "success",
							call: { name: "show", parameters: {} },
							outputs: [{ text: "ok" }],
							app: snapshot,
						},
					},
				],
			}),
		],
	});
	const stored = await storeDeliverable({
		conversationId: id,
		userId: me.user._id,
		name: "mcp-app.html",
		mime: "text/html",
		bytes,
		tool: MCP_APP_FILE_TOOL,
		appPage: { connector, uri: snapshot.uri },
	});
	expect(stored.ok).toBe(true);
	const params = { id: id.toString() };
	return { me, stranger: await caller(), params, connector, appId: snapshot.sha256 };
}

const PAGE_ROUTE = "/conversations/[id]/mcp-apps/[appId]/content";
const CALLS = "/conversations/[id]/mcp-apps/calls";
const REPORTS = "/conversations/[id]/mcp-apps/reports";

describe("MCP apps", () => {
	it("takes the web session's calls and reports from this site's own pages only", async () => {
		const { me, params, connector } = await chatWithApp();
		for (const [route, body] of [
			[CALLS, { connector, tool: "show", arguments: {} }],
			[REPORTS, { connector, uri: "ui://x", errors: [{ kind: "error" }] }],
		] as const) {
			for (const origin of ["https://elsewhere.example.test", "null"]) {
				const res = await go(me.web, "POST", route, { params, body, headers: { origin } });
				expect(await code(res)).toBe("forbidden_origin");
			}
			// Stricter than the API's other writes, as these two were: an origin has to be named.
			const bare = await go(me.signedOut, "POST", route, {
				params,
				body,
				headers: { cookie: me.cookie },
			});
			expect(bare.status).toBe(403);
			expect(await code(bare)).toBe("forbidden");
		}
		expect(world.gate).not.toHaveBeenCalled();
	});

	it("tells the web page a refusal in the gate's words, and an app in the API's", async () => {
		const { me, params, connector } = await chatWithApp();
		world.gate.mockResolvedValue({
			ok: false,
			status: 502,
			code: "failed",
			message: "The connector took too long.",
		});
		const body = { connector, tool: "show", arguments: {} };
		const detail = async (as: As) =>
			(await (await go(as, "POST", CALLS, { params, body })).json()).detail;
		expect(await detail(me.web)).toBe("The connector took too long.");
		expect(await detail(me.app)).toBe("The call failed.");
	});

	it("tells an app a result has a page, and the rules to hold it to", async () => {
		const { me, params, connector, appId } = await chatWithApp();

		const res = await go(me.app, "GET", "/conversations/[id]/messages", { params });
		const reply = (await res.json()).items.find((item: { id: string }) => item.id === "a");
		const app = reply.updates.find((u: { type: string }) => u.type === "tool").tool.result.app;
		expect(app).toMatchObject({
			id: appId,
			connector,
			permissions: [],
			network: { connect: ["https://api.example.test"], resources: [], frames: [] },
		});
		expect(app.contentSecurityPolicy).toContain("connect-src https://api.example.test");
		expect(app.csp).toBeUndefined();
		expect(app.input).toBeUndefined();
	});

	it("gives the page its input as sent, cut in messages and whole in tool-updates", async () => {
		const { me, params } = await chatWithApp();
		const sent = { note: null, rows: { first: "x".repeat(30_000) } };
		const stored = await collections.conversations.findOne({ _id: new ObjectId(params.id) });
		const reply = stored?.messages.find((m) => m.id === "a");
		await collections.conversations.updateOne(
			{ _id: new ObjectId(params.id), "messages.id": "a" },
			{
				$set: {
					"messages.$.updates": [
						{
							type: "tool",
							subtype: "call",
							uuid: "t1",
							call: { name: "show", parameters: { rows: "cut" } },
							argumentsRaw: JSON.stringify(sent),
						},
						...(reply?.updates ?? []),
					] as never,
				},
			}
		);
		const appOf = (updates: Array<{ subtype?: string; tool?: { result?: { app?: object } } }>) =>
			updates.find((u) => u.subtype === "result")?.tool as {
				truncated?: boolean;
				result: { app: { input: typeof sent } };
			};

		const res = await go(me.app, "GET", "/conversations/[id]/messages", { params });
		const items = (await res.json()).items;
		const short = appOf(items.find((item: { id: string }) => item.id === "a").updates);
		expect(short.truncated).toBe(true);
		expect(short.result.app.input.note).toBeNull();
		expect(short.result.app.input.rows.first.length).toBeLessThan(30_000);

		const route = "/conversations/[id]/messages/[messageId]/tool-updates";
		const token = (await signIn(me.user._id, { boundUntil: new Date(Date.now() + 3_600_000) }))
			.accessToken;
		const whole = await testRequest(handler(route), {
			path: `/api/v3/conversations/${params.id}/messages/a/tool-updates`,
			params: { ...params, messageId: "a" },
			routeId: `/api/v3${route}` as never,
			headers: { authorization: `Bearer ${token}` },
		});
		expect(appOf((await whole.json()).updates).result.app.input).toEqual(sent);
	});

	it("never lets a page's rules name Cerea's own origin", async () => {
		const { me, params } = await chatWithApp();
		const token = (await signIn(me.user._id, { boundUntil: new Date(Date.now() + 3_600_000) }))
			.accessToken;
		const named = async (declared: string, at = "https://proxy.example.test") => {
			await collections.conversations.updateOne(
				{ _id: new ObjectId(params.id) },
				{
					$set: {
						"messages.$[m].updates.0.result.app.csp": { connectDomains: [declared] },
					},
				},
				{ arrayFilters: [{ "m.id": "a" }] }
			);
			const res = await testRequest(handler("/conversations/[id]/messages"), {
				path: `${at}/api/v3/conversations/${params.id}/messages`,
				params,
				routeId: "/api/v3/conversations/[id]/messages" as never,
				headers: { authorization: `Bearer ${token}` },
			});
			const reply = (await res.json()).items.find((item: { id: string }) => item.id === "a");
			return reply.updates.find((u: { type: string }) => u.type === "tool").tool.result.app.network
				.connect;
		};

		world.origin = "https://Chat.example.test:443/";
		expect(await named("https://chat.example.test")).toEqual([]);
		// Without the setting, the address the request came to.
		world.origin = "";
		expect(await named("https://proxy.example.test")).toEqual([]);
	});

	it("serves the page as a download while apps are allowed, to the owner alone", async () => {
		const { me, stranger, params, appId } = await chatWithApp();
		const where = { params: { ...params, appId } };

		const res = await go(me.app, "GET", PAGE_ROUTE, where);
		expect(await res.text()).toBe(PAGE);
		expect(res.headers.get("content-type")).toContain("text/plain");
		expect(res.headers.get("content-disposition")).toBe("attachment");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect((await go(stranger.app, "GET", PAGE_ROUTE, where)).status).toBe(404);
		expect((await go(me.signedOut, "GET", PAGE_ROUTE, where)).status).toBe(401);
		world.apps = "off";
		expect((await go(me.app, "GET", PAGE_ROUTE, where)).status).toBe(403);
	});

	it("passes a page's call to the gate, and words its answers for the API", async () => {
		const { me, stranger, params, connector } = await chatWithApp();
		const body = { connector, tool: "refresh", arguments: { a: 1 } };
		const call = (as: As = me.app, over: object = {}) =>
			go(as, "POST", CALLS, { params, body: { ...body, ...over } });

		world.gate.mockResolvedValue({ ok: true, result: { content: [] } });
		expect(await (await call()).json()).toEqual({ status: "done", result: { content: [] } });
		expect(world.gate).toHaveBeenCalledWith(
			expect.objectContaining({ connector, tool: "refresh", args: { a: 1 } })
		);
		expect((await call(stranger.app)).status).toBe(404);
		expect((await call(me.signedOut)).status).toBe(401);
		expect((await call(me.app, { connector: "connector:other" })).status).toBe(404);
		expect(world.gate).toHaveBeenCalledTimes(1);

		const approval = { id: "i", tool: "Maps:refresh", server: "Maps", toolName: "refresh" };
		world.gate.mockResolvedValue({
			ok: false,
			status: 409,
			code: "approval_required",
			message: "needs approval",
			approval,
		});
		expect(await (await call()).json()).toEqual({ status: "approval_required", approval });

		world.gate.mockResolvedValue({
			ok: false,
			status: 502,
			code: "failed",
			message: "secret text of the connector",
		});
		const failed = await (await call()).json();
		expect(failed).toMatchObject({ code: "upstream_error", detail: "The call failed." });

		world.gate.mockResolvedValue({
			ok: false,
			status: 429,
			code: "rate_limited",
			message: "m",
			retryAfterMs: 4200,
		});
		const limited = await call();
		expect(limited.headers.get("retry-after")).toBe("5");
		expect(await code(limited)).toBe("rate_limited");
	});

	it("takes a failure report of a page the chat holds", async () => {
		const { me, stranger, params, connector } = await chatWithApp();
		const body = { connector, uri: "ui://maps/page", errors: [{ kind: "csp" }] };
		const report = (as: As, over: object = {}) =>
			go(as, "POST", REPORTS, { params, body: { ...body, ...over } });

		expect((await report(me.app)).status).toBe(204);
		expect((await report(me.app, { uri: "ui://other" })).status).toBe(404);
		expect((await report(stranger.app)).status).toBe(404);
		expect((await report(me.signedOut)).status).toBe(401);
	});
});

describe("the dashboard's status", () => {
	it("says whether a Space is up, without sending a gateway's token to it", async () => {
		const me = await caller();
		const res = await go(me.app, "GET", "/trackio", { query: { space: "a/b" } });
		expect(await res.json()).toEqual({ status: "live" });
		expect(world.space).toHaveBeenCalledWith("a/b", undefined);
		expect((await go(me.app, "GET", "/trackio", { query: { space: "a" } })).status).toBe(400);
		expect((await go(me.signedOut, "GET", "/trackio", { query: { space: "a/b" } })).status).toBe(
			401
		);
	});
});

describe("the entries", () => {
	it("are all registered", () => {
		for (const entry of contract.artifactEndpoints) expect(ENDPOINTS).toContain(entry);
	});
});
