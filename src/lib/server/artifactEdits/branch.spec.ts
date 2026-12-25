/**
 * A version is counted on a branch: two sibling answers (Try again) each with their own versions.
 * Saving, exporting, sharing and listing give the number and content the page shows on each.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ObjectId } from "mongodb";

const { ready } = await import("#lib/server/database.ts");
await ready;
const { collections } = await import("#lib/server/database.ts");
const { cleanupTestData, createTestConversation, createTestUser } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { call } = await import("#lib/server/api/v3/__tests__/apiHarness.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const store = await import("./store");
const { documentOf } = await import("./documentFile");
const { pathTo, extendNewest, newestArtifacts } = await import("./branch");
const { artifactHistory } = await import("#lib/server/textGeneration/builtinTools/artifactTool.ts");
const { collectArtifacts } = await import("#lib/utils/artifacts.ts");
const shares = await import("#lib/server/sharing/shares.ts");
const { allArtifacts, latestArtifactFile } = await import("#lib/server/artifactsList.ts");
const versionsRoute =
	await import("../../../routes/api/v3/conversations/[id]/documents/versions/+server.ts");
const exportRoute =
	await import("../../../routes/api/v3/conversations/[id]/documents/export/+server.ts");
const sharesRoute = await import("../../../routes/api/v3/shares/+server.ts");
const shareRoute = await import("../../../routes/api/v3/shares/[id]/+server.ts");

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	await cleanupTestData();
	await collections.artifactEdits.deleteMany({});
	await collections.sharedArtifacts.deleteMany({});
});

const create = (body: string) =>
	`<artifact identifier="memo" type="markdown" title="Memo">${body}</artifact>`;
const update = (from: string, to: string) =>
	`<artifact identifier="memo" type="update"><old_str>${from}</old_str><new_str>${to}</new_str></artifact>`;

const node = (id: string, ancestors: string[] | undefined, content: string) => ({
	id,
	from: id.startsWith("q") ? ("user" as const) : ("assistant" as const),
	content,
	...(ancestors ? { ancestors } : {}),
	children: [] as string[],
	createdAt: new Date(),
	updatedAt: new Date(),
});

/** Branch A (q, a1, qa, a2), then a retry of the first answer: branch B (q, b1, qb, b2). */
const tree = () => [
	node("q", [], "Write a memo"),
	node("a1", ["q"], create("alpha base")),
	node("qa", ["q", "a1"], "Change it"),
	node("a2", ["q", "a1", "qa"], update("base", "base A2")),
	node("b1", ["q"], create("beta base")),
	node("qb", ["q", "b1"], "Change it"),
	node("b2", ["q", "b1", "qb"], update("base", "base B2")),
];

async function setup(messages = tree(), extra: object = {}) {
	const owner = await createTestUser();
	const chat = await createTestConversation(owner.locals, {
		messages: messages as never,
		...extra,
	});
	const id = chat._id as ObjectId;
	const req = { locals: owner.locals, params: { id: id.toString() } };
	return { owner, id, req };
}

const save = (id: ObjectId, messageId: string, baseVersion: number, leafId?: string) =>
	store.saveUserVersion(id, {
		identifier: "memo",
		messageId,
		leafId,
		baseVersion,
		content: `edited on ${messageId}`,
		session: crypto.randomUUID(),
	});

const share = (
	s: Awaited<ReturnType<typeof setup>>,
	target: { version?: number; messageId?: string }
) =>
	shares.createShare(s.owner.user, {
		conversationId: s.id,
		target: { kind: "text", identifier: "memo", ...target },
	});

const sharedContent = async () => {
	const [row] = await collections.sharedArtifacts.find({}).toArray();
	return row.snapshot.kind === "text" ? row.snapshot.content : undefined;
};

describe("branch paths", () => {
	const ids = (list?: { id?: string }[]) => list?.map((m) => m.id);

	it("is the message's ancestors and itself, extended through the newest child", () => {
		const messages = tree();
		expect(ids(pathTo(messages, "a2"))).toEqual(["q", "a1", "qa", "a2"]);
		expect(ids(extendNewest(messages, pathTo(messages, "q") ?? []))).toEqual([
			"q",
			"b1",
			"qb",
			"b2",
		]);
		expect(pathTo(messages, "nope")).toBeUndefined();
	});

	it("takes a chat without ancestors as one branch", () => {
		const messages = [node("a1", undefined, ""), node("a2", undefined, "")];
		expect(ids(pathTo(messages, "a1"))).toEqual(["a1"]);
		expect(ids(extendNewest(messages, pathTo(messages, "a1") ?? []))).toEqual(["a1", "a2"]);
	});

	it("takes each artifact from the newest branch that writes it", () => {
		const latest = newestArtifacts(tree()).get("memo")?.versions;
		expect(latest?.map((v) => v.content)).toEqual(["beta base", "beta base B2"]);
	});
});

describe("saving a hand edit", () => {
	it("gives the page's number on each branch", async () => {
		const { id } = await setup();
		expect(await save(id, "a2", 2, "a2")).toMatchObject({ version: 3 });
		expect(await save(id, "b2", 2)).toMatchObject({ version: 3 });
	});

	it("conflicts with a later version on the branch, not on a sibling", async () => {
		const { id } = await setup();
		await expect(save(id, "a1", 1)).rejects.toMatchObject({ status: 409 });
		// The same edited message, with the only later answer on the sibling.
		const siblings = tree().filter((m) => m.id !== "a2" && m.id !== "qa");
		const other = await setup(siblings);
		expect(await save(other.id, "a1", 1, "a1")).toMatchObject({ version: 2 });
	});

	it("falls back to the edited message when the leaf is unknown or on another branch", async () => {
		const { id } = await setup();
		expect(await save(id, "a2", 2, "not-stored-yet")).toMatchObject({ version: 3 });
		expect(await save(id, "b2", 2, "a2")).toMatchObject({ version: 3 });
	});

	it("takes the leaf the public API is given", async () => {
		// Two answers under one question of branch A: the leaf says which one the editor is on.
		const forked = [...tree(), node("a3", ["q", "a1", "qa"], "No artifact here")];
		const { owner, id } = await setup(forked);
		const { accessToken: token } = await signIn(owner.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
		});
		const request = { identifier: "memo", baseVersion: 1, content: "x", messageId: "a1" };
		const post = (leafId?: string) =>
			call(
				versionsRoute.POST,
				{ token },
				{ params: { id: id.toString() }, body: { ...request, key: crypto.randomUUID(), leafId } }
			);
		// Without a leaf the newest child (a3) is followed, which has no later version.
		expect((await post("a2")).status).toBe(409);
		expect((await post()).body).toMatchObject({ version: 2 });
	});
});

describe("exporting a version", () => {
	it("gives the content of the branch asked for", async () => {
		const { req } = await setup();
		const content = async (version?: number, messageId?: string) =>
			(await documentOf(req, "memo", version, messageId)).version.content;
		expect(await content(2, "a2")).toBe("alpha base A2");
		expect(await content(1, "a2")).toBe("alpha base");
		expect(await content(2, "b2")).toBe("beta base B2");
		// No message named: the newest branch that has it.
		expect(await content(1)).toBe("beta base");
		expect(await content()).toBe("beta base B2");
		expect(await content(undefined, "a2")).toBe("alpha base A2");
	});

	it("answers 404 for a number the branch has not", async () => {
		const { req, owner, id } = await setup();
		for (const [version, messageId] of [
			[3, "a2"],
			[2, "a1"],
			[0, undefined],
			[1, "not-stored-yet"],
		] as const) {
			await expect(documentOf(req, "memo", version, messageId)).rejects.toMatchObject({
				status: 404,
			});
		}
		const { accessToken: token } = await signIn(owner.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
		});
		const res = await call(
			exportRoute.GET,
			{ token },
			{
				params: { id: id.toString() },
				query: "identifier=memo&version=2&messageId=a1&format=docx",
			}
		);
		expect(res.status).toBe(404);
	});

	it("counts hand edits on their own branch", async () => {
		const { req, id } = await setup();
		await save(id, "a2", 2);
		const content = async (messageId: string) =>
			(await documentOf(req, "memo", undefined, messageId)).version.content;
		expect(await content("a2")).toBe("edited on a2");
		expect(await content("b2")).toBe("beta base B2");
	});
});

describe("the assistant's tool", () => {
	it("reads the versions of the branch being answered", async () => {
		const answer = node("a3", ["q", "a1", "qa", "a2", "qc"], "");
		const { id } = await setup([...tree(), node("qc", ["q", "a1", "qa", "a2"], "Show"), answer]);
		const { history } = await artifactHistory({ conversationId: id, messageId: "a3" } as never, []);
		const versions = collectArtifacts(history).artifacts.get("memo")?.versions;
		expect(versions?.map((v) => v.content)).toEqual(["alpha base", "alpha base A2"]);
	});
});

describe("sharing a version", () => {
	it("freezes the content of its own branch", async () => {
		const s = await setup();
		await share(s, { version: 2, messageId: "b2" });
		expect(await sharedContent()).toBe("beta base B2");
	});

	it("answers 404 for a number the branch has not, or a deleted version", async () => {
		const s = await setup();
		await expect(share(s, { version: 3, messageId: "a2" })).rejects.toMatchObject({ status: 404 });
		await expect(share(s, { version: 3 })).rejects.toMatchObject({ status: 404 });
		const pruned = await setup(tree(), { prunedArtifactVersions: ["a1:0"] });
		await expect(share(pruned, { version: 1, messageId: "a2" })).rejects.toMatchObject({
			status: 404,
		});
	});

	it("moves to the latest version of the branch named, else of the newest branch", async () => {
		const s = await setup();
		const made = await share(s, { version: 1, messageId: "a1" });
		const id = (await collections.sharedArtifacts.find({}).toArray())[0]._id;
		expect(made.listing.version).toBe(1);
		await shares.updateShare(s.owner.user, id, { toLatest: true, messageId: "a2" });
		expect(await sharedContent()).toBe("alpha base A2");
		await shares.updateShare(s.owner.user, id, { toLatest: true });
		expect(await sharedContent()).toBe("beta base B2");
	});

	it("takes the message on the public API", async () => {
		const { owner, id } = await setup();
		const { accessToken: token } = await signIn(owner.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
		});
		const made = await call(
			sharesRoute.POST,
			{ token },
			{
				body: {
					kind: "artifact",
					conversationId: id.toString(),
					identifier: "memo",
					version: 1,
					messageId: "a1",
				},
			}
		);
		expect(made.status).toBe(201);
		expect(await sharedContent()).toBe("alpha base");
		const moved = await call(
			shareRoute.PATCH,
			{ token },
			{ params: { id: made.body.share.id }, body: { toLatest: true, messageId: "a2" } }
		);
		expect(moved.status).toBe(200);
		expect(await sharedContent()).toBe("alpha base A2");
	});
});

describe("the artifacts list", () => {
	it("shows the newest branch that writes each artifact", async () => {
		const { owner, id } = await setup();
		const scope = { owner: { userId: owner.user._id }, projectId: null };
		expect((await allArtifacts({ ...scope, projectId: null }))[0]).toMatchObject({
			version: 2,
			versionCount: 2,
		});
		const file = await latestArtifactFile(scope.owner, id, "memo");
		expect(file?.content).toBe("beta base B2");
	});
});

describe("a chat without ancestors", () => {
	it("counts as one linear branch, as before", async () => {
		const linear = [
			node("a1", undefined, create("base")),
			node("a2", undefined, update("base", "base 2")),
		];
		const { owner, id, req } = await setup(linear);
		expect((await documentOf(req, "memo", 1)).version.content).toBe("base");
		expect((await documentOf(req, "memo", 1, "a2")).version.content).toBe("base");
		expect((await documentOf(req, "memo")).version.content).toBe("base 2");
		await expect(save(id, "a1", 1)).rejects.toMatchObject({ status: 409 });
		expect(await save(id, "a2", 2)).toMatchObject({ version: 3 });
		const list = await allArtifacts({ owner: { userId: owner.user._id }, projectId: null });
		expect(list[0]).toMatchObject({ version: 3, versionCount: 3 });
	});
});
