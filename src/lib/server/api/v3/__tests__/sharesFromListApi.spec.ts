/**
 * From a list to a public link: what `GET /artifacts` and `GET /agents/artifacts` give is what
 * `POST /shares` takes, and the link shows that version.
 */
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: async (userId: unknown) => ({
		value: `gw-${String(userId)}`,
		expiresAt: new Date(Date.now() + 3_600_000),
	}),
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));
vi.mock("#lib/server/codeDevices.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeDevices.ts")>()),
	requireCodeAgents: async () => {},
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	codeAgentsAllowedFor: async () => true,
	codeAgentsAllowedForOwner: () => true,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData, createTestConversation } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const { putContentBlob } = await import("#lib/server/blobs/contentAddressed.ts");
const { registerVersion } = await import("#lib/server/transfer/fileRegistry.ts");
const { storeDeliverable } = await import("#lib/server/execution/deliverables.ts");
const { createAgentShare, findViewableShare } = await import("#lib/server/sharing/shares.ts");
const shares = await import("../../../../../routes/api/v3/shares/+server.ts");
const share = await import("../../../../../routes/api/v3/shares/[id]/+server.ts");
const artifacts = await import("../../../../../routes/api/v3/artifacts/+server.ts");
const copies = await import("../../../../../routes/api/v3/agents/artifacts/+server.ts");

type Who = Awaited<ReturnType<typeof testCaller>>;

const DEVICE = new ObjectId();
const PAGE = '<link rel="stylesheet" href="page.css"><p>page</p>';
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

afterEach(async () => {
	await collections.sharedArtifacts.deleteMany({});
	await collections.fileRegistry.deleteMany({});
	await collections.codeExecutionOutputs.deleteMany({});
	await collections.codeDevices.deleteMany({});
	await cleanupTestData();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response) => (await res.json()) as Record<string, any>;

const listed = async (who: Who) =>
	(await json(await who.app(artifacts.GET, "/api/v3/artifacts?projectId=none"))).items;

async function make(who: Who, body: unknown) {
	const res = await who.app(shares.POST, "/api/v3/shares", { method: "POST", body });
	expect(res.status, await res.clone().text()).toBe(201);
	const made = await json(res);
	return { id: made.share.id as string, token: made.url.split("/").at(-1) as string };
}

/** What the link's page holds, as a visitor is served it. */
async function shown(token: string): Promise<string | null> {
	const link = await findViewableShare(token);
	return link?.snapshot.kind === "text" ? link.snapshot.content : null;
}

/** One version of the page, its style kept beside it. */
async function show(who: Who, style: string, over: { body?: string; turn?: string } = {}) {
	const body = over.body ?? PAGE;
	await putContentBlob(collections.blobStore, who.user._id, Buffer.from(body));
	await putContentBlob(collections.blobStore, who.user._id, Buffer.from(style));
	const { file } = await registerVersion({
		userId: who.user._id,
		scope: { kind: "agentSession", deviceId: DEVICE.toHexString(), sessionId: "s1" },
		path: "index.html",
		provenance: {
			kind: "machine",
			deviceId: DEVICE.toHexString(),
			sessionId: "s1",
			workspaceId: "w1",
			path: "index.html",
		},
		replaceSameTurn: over.turn !== undefined,
		version: {
			sha256: sha(body),
			size: body.length,
			mime: "text/html",
			author: "agent",
			...(over.turn ? { turn: over.turn } : {}),
			at: new Date(),
			files: [{ relPath: "page.css", sha256: sha(style), size: style.length }],
		},
	});
	return file._id;
}

/** The ids `GET /agents/artifacts` gives the copy's versions, oldest first. */
async function versionIds(who: Who): Promise<string[]> {
	await collections.codeDevices.updateOne(
		{ _id: DEVICE },
		{ $set: { userId: who.user._id, machineId: "m", name: "Studio", status: "paired" } as never },
		{ upsert: true }
	);
	const res = await who.app(
		copies.GET,
		`/api/v3/agents/artifacts?computerId=${DEVICE.toHexString()}&sessionId=s1`
	);
	return (await json(res)).items[0].versions.map((v: { id: string }) => v.id);
}

const agentLink = (artifactId: unknown, versionId: string) => ({
	kind: "agent",
	artifactId: String(artifactId),
	versionId,
});

const RED = "p{color:red}";
const BLUE = "p{color:blue}";

describe("sharing what a list gave", () => {
	it("takes an agent's file, and tells apart versions with the same main file", async () => {
		const who = await testCaller();
		await show(who, RED);
		await show(who, BLUE);
		const [item] = await listed(who);
		const latest = await make(who, agentLink(item.agent.artifactId, item.versionId));
		expect(await shown(latest.token)).toContain(BLUE);
		await collections.sharedArtifacts.deleteMany({});

		const [first, second] = await versionIds(who);
		expect(second).toBe(item.versionId);
		const older = await make(who, agentLink(item.agent.artifactId, first));
		expect(await shown(older.token)).toContain(RED);
	});

	it("keeps a link made by digest, which shows the first version that has it", async () => {
		const who = await testCaller();
		const fileId = await show(who, RED);
		await show(who, BLUE);
		const made = await createAgentShare(who.user, { fileId, sha256: sha(PAGE), type: "html" });
		expect(await shown(made.token)).toContain(RED);
	});

	it("moves a link with its version when a turn replaces it, and to the latest on request", async () => {
		const who = await testCaller();
		const fileId = await show(who, RED, { turn: "t1" });
		const link = await make(who, agentLink(fileId, (await versionIds(who))[0]));

		await show(who, BLUE, { turn: "t1" });
		expect(await shown(link.token)).toContain(BLUE);

		await show(who, BLUE, { body: `${PAGE}<p>two</p>` });
		await show(who, "p{color:green}");
		expect(await shown(link.token)).toContain(BLUE);
		const moved = await who.app(share.PATCH, `/api/v3/shares/${link.id}`, {
			method: "PATCH",
			params: { id: link.id },
			body: { toLatest: true },
		});
		expect(moved.status).toBe(200);
		expect(await shown(link.token)).toContain("p{color:green}");
	});

	it("drops the link with its version, though another has the same main file", async () => {
		const who = await testCaller();
		const fileId = await show(who, RED);
		await show(who, BLUE);
		await make(who, agentLink(fileId, (await versionIds(who))[0]));
		// Twenty are kept: the first goes, the second stays.
		for (let i = 0; i < 19; i++) await show(who, BLUE, { body: `${PAGE}${i}` });
		expect(await collections.sharedArtifacts.countDocuments()).toBe(0);
	});

	it("takes a document and a produced file of a chat", async () => {
		const who = await testCaller();
		const chat = await createTestConversation(who.locals, {
			title: "Chat",
			messages: [
				{
					id: "m1",
					from: "assistant",
					content: '<artifact identifier="n" type="markdown" title="Notes"># n</artifact>',
					createdAt: new Date(),
					updatedAt: new Date(),
					children: [],
				} as never,
			],
		});
		for (const bytes of ["a,1", "a,2"]) {
			const stored = await storeDeliverable({
				conversationId: chat._id,
				userId: who.user._id,
				name: "report.csv",
				mime: "text/csv",
				bytes: Buffer.from(bytes),
				messageId: "m1",
			});
			expect(stored.ok).toBe(true);
		}
		const items = await listed(who);
		const document = items.find((item: { kind: string }) => item.kind === "artifact");
		const file = items.find((item: { kind: string }) => item.kind === "file");

		const text = await make(who, {
			kind: document.kind,
			conversationId: document.conversationId,
			identifier: document.identifier,
			version: document.version,
		});
		expect(await shown(text.token)).toBe("# n");

		const body = {
			kind: file.kind,
			conversationId: file.conversationId,
			fileId: file.fileId,
			versionId: file.versionId,
		};
		const produced = await make(who, body);
		expect((await findViewableShare(produced.token))?.snapshot).toMatchObject({
			kind: "file",
			name: "report.csv",
			sha256: sha("a,2"),
		});

		for (const wrong of [
			{ ...body, fileId: `file_${"a".repeat(32)}` },
			{ ...body, versionId: `fver_${"0".repeat(24)}` },
		]) {
			const res = await who.app(shares.POST, "/api/v3/shares", { method: "POST", body: wrong });
			expect(res.status).toBe(404);
		}
	});
});
