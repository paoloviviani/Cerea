/**
 * A version is counted on a branch: two sibling answers (Try again) each with their own versions.
 * Saving, exporting, sharing and listing give the number and content the page shows on each.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ObjectId } from "mongodb";

// Making the file needs a converter the tests do not have; which answer gets the card does not.
vi.mock("./exportDocument", async (original) => ({
	...(await original<typeof import("./exportDocument")>()),
	makeDocumentFile: vi.fn(async () => ({
		bytes: Buffer.from("PK"),
		contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	})),
}));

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
const { stubArtifactHistory } = await import("#lib/server/textGeneration/artifactHistory.ts");
const { withArtifactEdits } = await import("./rows");
const { makeWordFile } = await import("./documentFile");
const { userEditPlacements } = await import("#lib/utils/userEditCards.ts");
const { exportConversationToMarkdown } = await import("#lib/utils/exportConversationMarkdown.ts");
const messagesRoute = await import("../../../routes/api/v3/conversations/[id]/messages/+server.ts");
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
		expect(await content(1, "a1")).toBe("alpha base");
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
			// A version of the branch, but one another message made.
			[1, "a2"],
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
		await expect(share(s, { version: 1, messageId: "a2" })).rejects.toMatchObject({
			status: 404,
		});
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
		expect((await documentOf(req, "memo", 1, "a1")).version.content).toBe("base");
		expect((await documentOf(req, "memo")).version.content).toBe("base 2");
		await expect(save(id, "a1", 1)).rejects.toMatchObject({ status: 409 });
		expect(await save(id, "a2", 2)).toMatchObject({ version: 3 });
		const list = await allArtifacts({ owner: { userId: owner.user._id }, projectId: null });
		expect(list[0]).toMatchObject({ version: 3, versionCount: 3 });
	});
});

/**
 * A hand edit is stored on the answer its version belongs to, which two branches can share: it
 * counts only on the branch it was made on.
 */
describe("a hand edit on an answer that two branches share", () => {
	// h makes v1; below it, a updates the document. The other branch b does not write it.
	const retried = () => [
		node("q", [], "Write a memo"),
		node("h", ["q"], create("base")),
		node("q2", ["q", "h"], "Go on"),
		node("a", ["q", "h", "q2"], update("base", "base A")),
		node("b", ["q", "h", "q2"], "Nothing to change."),
	];
	// The same, with the other branch starting at a question of its own.
	const asked = () => [
		node("q", [], "Write a memo"),
		node("h", ["q"], create("base")),
		node("q2", ["q", "h"], "Change it"),
		node("a", ["q", "h", "q2"], update("base", "base A")),
		node("q3", ["q", "h"], "Thanks"),
		node("b", ["q", "h", "q3"], "You are welcome."),
	];

	const versionsOn = async (id: ObjectId, leaf: string) => {
		const conv = await collections.conversations.findOne({ _id: id });
		const messages = await withArtifactEdits(id, conv?.messages ?? []);
		return (
			collectArtifacts(pathTo(messages, leaf) ?? [])
				.artifacts.get("memo")
				?.versions.map((v) => [v.version, v.messageId, v.content]) ?? []
		);
	};

	it.each([
		["the answer that does not write it", retried, "b"],
		["the question the other branch starts with", asked, "q3"],
	])("counts from %s", async (_name, tree, branchId) => {
		const s = await setup(tree());
		const before = await versionsOn(s.id, "a");
		const saved = await save(s.id, "h", 1, "b");
		expect(saved).toMatchObject({ version: 2, edit: { branchId } });
		expect(await versionsOn(s.id, "a")).toEqual(before);
		expect(await versionsOn(s.id, "b")).toEqual([
			[1, "h", "base"],
			[2, "h", "edited on h"],
		]);

		// The server's own reads of each branch.
		const content = async (messageId: string, version?: number) =>
			(await documentOf(s.req, "memo", version, messageId)).version.content;
		expect(await content("a")).toBe("base A");
		expect(await content(branchId, 2)).toBe("edited on h");
		await expect(content("h", 2)).rejects.toMatchObject({ status: 404 });
		await share(s, { version: 2, messageId: branchId });
		expect(await sharedContent()).toBe("edited on h");

		const conv = await collections.conversations.findOne({ _id: s.id });
		const messages = await withArtifactEdits(s.id, conv?.messages ?? []);
		for (const [leaf, shown] of [
			["a", false],
			["b", true],
		] as const) {
			const path = pathTo(messages, leaf) ?? [];
			expect([...userEditPlacements(path).values()].flat()).toHaveLength(shown ? 1 : 0);
			const markdown = exportConversationToMarkdown({
				title: "Memo",
				messages: path,
				includeToolCalls: false,
			} as never);
			expect(markdown.includes("by hand (v2)")).toBe(shown);
			const told = stubArtifactHistory(path as never, { mode: "tags" }).registry;
			expect(told.artifacts.get("memo")?.versions.at(-1)?.content).toBe(
				shown ? "edited on h" : "base A"
			);
			// The turn that writes into the leaf reads the same, though it leaves that message out.
			const { history } = await artifactHistory(
				{ conversationId: s.id, messageId: leaf } as never,
				[]
			);
			expect(collectArtifacts(history).artifacts.get("memo")?.versions.at(-1)?.content).toBe(
				shown ? "edited on h" : "base"
			);
		}
	});

	it("says which message it counts from to the page", async () => {
		const s = await setup(retried());
		const { accessToken: token } = await signIn(s.owner.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
		});
		const params = { id: s.id.toString() };
		const made = await call(
			versionsRoute.POST,
			{ token },
			{
				params,
				body: {
					identifier: "memo",
					key: crypto.randomUUID(),
					messageId: "h",
					leafId: "b",
					baseVersion: 1,
					content: "x",
				},
			}
		);
		expect(made.body.edit.branchId).toBe("b");
		const read = await call(messagesRoute.GET, { token }, { params });
		expect(read.body.items.find((m: { id: string }) => m.id === "h").artifactEdits).toEqual([
			expect.objectContaining({ branchId: "b" }),
		]);
	});

	it("is the newest branch's in the list, also when a question carries it", async () => {
		const s = await setup(asked());
		await save(s.id, "h", 1, "b");
		const scope = { userId: s.owner.user._id };
		expect((await latestArtifactFile(scope, s.id, "memo"))?.content).toBe("edited on h");
		expect((await allArtifacts({ owner: scope, projectId: null }))[0]).toMatchObject({
			version: 2,
		});
	});

	it("puts the Word file of it on the answer it is stored on, when a question carries it", async () => {
		const s = await setup(asked());
		await save(s.id, "h", 1, "b");
		await makeWordFile(
			s.req,
			{ identifier: "memo", version: 2, messageId: "q3" },
			new AbortController().signal
		);
		const [row] = await collections.codeRunFiles.find({ conversationId: s.id }).toArray();
		expect(row.messageId).toBe("h");
		await collections.codeRunFiles.deleteMany({});
	});

	it("is updated by its session on its branch, and made anew on another", async () => {
		const s = await setup(retried());
		const session = crypto.randomUUID();
		const write = (content: string, leafId: string, baseVersion = 1) =>
			store.saveUserVersion(s.id, {
				identifier: "memo",
				messageId: "h",
				leafId,
				baseVersion,
				content,
				session,
			});
		const first = await write("one", "b");
		expect((await write("two", "b")).edit.id).toBe(first.edit.id);
		// On a, the save made on b does not count.
		await expect(write("three", "a")).rejects.toMatchObject({ status: 409 });
		const other = await setup([...retried(), node("c", ["q", "h", "q2"], "No.")]);
		const onB = await save(other.id, "h", 1, "b");
		const onC = await store.saveUserVersion(other.id, {
			identifier: "memo",
			messageId: "h",
			leafId: "c",
			baseVersion: 1,
			content: "on c",
			session: onB.edit.session ?? "",
		});
		expect(onC.edit.id).not.toBe(onB.edit.id);
		expect(onC.edit.branchId).toBe("c");
		expect((await versionsOn(other.id, "b")).map((v) => v[2])).toEqual(["base", "edited on h"]);
		expect((await versionsOn(other.id, "c")).map((v) => v[2])).toEqual(["base", "on c"]);
	});

	it("counts on every branch when none below writes the document", async () => {
		const s = await setup(retried().filter((m) => m.id !== "a"));
		const saved = await save(s.id, "h", 1, "b");
		expect(saved.edit.branchId).toBeUndefined();
	});
});

/** The versions of "memo" on the branch ending at `leaf`, as the page reads them. */
const contentsOn = async (id: ObjectId, leaf: string) => {
	const conv = await collections.conversations.findOne({ _id: id });
	const messages = await withArtifactEdits(id, conv?.messages ?? []);
	return (
		collectArtifacts(pathTo(messages, leaf) ?? [])
			.artifacts.get("memo")
			?.versions.map((v) => v.content) ?? []
	);
};

const addMessage = (id: ObjectId, message: ReturnType<typeof node>) =>
	collections.conversations.updateOne({ _id: id }, { $push: { messages: message as never } });

const sessionWrite = (
	id: ObjectId,
	session: string,
	leafId: string,
	content: string,
	baseVersion = 1
) =>
	store.saveUserVersion(id, {
		identifier: "memo",
		messageId: "h",
		leafId,
		baseVersion,
		content,
		session,
	});

describe("hand edits after an earlier one on the same branch", () => {
	it("are all kept by a retry of the message the first one counts from", async () => {
		const s = await setup([
			node("q", [], "Write a memo"),
			node("h", ["q"], create("base")),
			node("q2", ["q", "h"], "Change it"),
			node("a", ["q", "h", "q2"], update("base", "base A")),
			node("q3", ["q", "h"], "Thanks"),
			node("b", ["q", "h", "q3"], "You are welcome."),
		]);
		await sessionWrite(s.id, crypto.randomUUID(), "b", "first");
		await sessionWrite(s.id, crypto.randomUUID(), "b", "second", 2);
		await addMessage(s.id, node("c", ["q", "h", "q3"], "Any time."));
		expect(await contentsOn(s.id, "c")).toEqual(["base", "first", "second"]);
		expect(await contentsOn(s.id, "a")).toEqual(["base", "base A"]);
	});
});

describe("a session that saves again after another branch wrote the document", () => {
	it("leaves that branch as it was, and goes on with a new edit", async () => {
		const s = await setup([
			node("q", [], "Write a memo"),
			node("h", ["q"], create("base")),
			node("q2", ["q", "h"], "Go on"),
			node("b", ["q", "h", "q2"], "Nothing to change."),
		]);
		const session = crypto.randomUUID();
		const first = await sessionWrite(s.id, session, "b", "one");
		expect(first.edit.branchId).toBeUndefined();
		await addMessage(s.id, node("c", ["q", "h", "q2"], update("one", "one C")));
		const onC = await contentsOn(s.id, "c");

		const second = await sessionWrite(s.id, session, "b", "two");
		expect(second).toMatchObject({ version: 3, edit: { branchId: "b" } });
		expect(second.edit.id).not.toBe(first.edit.id);
		expect(await contentsOn(s.id, "c")).toEqual(onC);
		expect(await contentsOn(s.id, "b")).toEqual(["base", "one", "two"]);

		const third = await sessionWrite(s.id, session, "b", "three");
		expect(third).toMatchObject({ version: 3, edit: { id: second.edit.id } });
		expect(await sessionWrite(s.id, session, "b", "three")).toMatchObject({
			version: 3,
			unchanged: true,
		});
		expect(await contentsOn(s.id, "b")).toEqual(["base", "one", "three"]);
		expect(await contentsOn(s.id, "c")).toEqual(onC);
	});
});
