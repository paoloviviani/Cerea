/** The `helpers` tool: the chat's sub-agents and background tasks, listed, archived and deleted. */
import { ObjectId } from "mongodb";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { MessageUpdateType, type SubAgentStatus } from "#lib/types/MessageUpdate.ts";
import type { BackgroundTask, BackgroundTaskState } from "#lib/types/BackgroundTask.ts";
import { createHelpersTool } from "./helpersTool";
import type { BuiltinToolContext } from "./types";

type Person = Awaited<ReturnType<typeof createTestUser>>;
let owner: Person;
let stranger: Person;
let conversationId: ObjectId;
let otherConversationId: ObjectId;

const card = (uuid: string, title: string, status: SubAgentStatus = "done") => ({
	type: MessageUpdateType.SubAgent,
	uuid,
	title,
	model: "m",
	status,
	steps: [],
});

async function chat(_id: ObjectId, who: object, updates: object[]) {
	await collections.conversations.insertOne({
		_id,
		...who,
		title: "Chat",
		model: "m",
		rootMessageId: "r",
		messages: [{ id: "a1", from: "assistant", content: "Hello", updates }],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
}

async function transcript(
	uuid: string,
	title: string,
	over: { status?: SubAgentStatus; messageId?: string; conversationId?: ObjectId } = {}
) {
	await collections.subAgentTranscripts.insertOne({
		_id: new ObjectId(),
		conversationId: over.conversationId ?? conversationId,
		messageId: over.messageId ?? "a1",
		uuid,
		title,
		model: "m",
		status: over.status ?? "done",
		entries: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	});
}

async function task(
	title: string,
	over: {
		state?: BackgroundTaskState;
		userId?: ObjectId;
		conversationId?: ObjectId;
		archived?: boolean;
	} = {}
): Promise<string> {
	const _id = new ObjectId();
	const row: BackgroundTask = {
		_id,
		userId: over.userId ?? owner.user._id,
		conversationId: over.conversationId ?? conversationId,
		title,
		task: "brief",
		tools: [],
		state: over.state ?? "done",
		thread: [],
		runs: 1,
		...(over.archived ? { archivedAt: new Date() } : {}),
		createdAt: new Date(),
		updatedAt: new Date(),
	};
	await collections.backgroundTasks.insertOne(row);
	return _id.toString();
}

const conversation = async () => collections.conversations.findOne({ _id: conversationId });

function run(args: Record<string, unknown>, over: Partial<BuiltinToolContext> = {}, tasks = true) {
	return createHelpersTool({ tasks }).execute(args, {
		uuid: "u",
		toolCallId: "c",
		conversationId,
		userId: owner.user._id,
		...over,
	});
}

const text = async (...params: Parameters<typeof run>): Promise<string> => {
	const result = await run(...params);
	if (!("resultText" in result)) throw new Error(JSON.stringify(result));
	return result.resultText;
};
const failure = async (...params: Parameters<typeof run>): Promise<string> => {
	const result = await run(...params);
	if (!("error" in result)) throw new Error(JSON.stringify(result));
	return result.error;
};

beforeAll(async () => {
	await ready;
});

beforeEach(async () => {
	await cleanupTestData();
	await collections.subAgentTranscripts.deleteMany({});
	await collections.subAgentRuns.deleteMany({});
	await collections.backgroundTasks.deleteMany({});
	await collections.turnStates.deleteMany({});
	owner = await createTestUser();
	stranger = await createTestUser();
	conversationId = new ObjectId();
	otherConversationId = new ObjectId();
	await chat(conversationId, { userId: owner.user._id }, [
		card("card-a", "Read the sources"),
		card("card-b", "Compare prices"),
		card("card-moved", "Long read", "background"),
	]);
	await chat(otherConversationId, { userId: owner.user._id }, [card("card-other", "Another chat")]);
	await transcript("card-a", "Read the sources");
});

describe("helpers list", () => {
	it("lists sub-agents and background tasks of this chat, archived ones marked", async () => {
		const done = await task("Watch the feed");
		const old = await task("Old read", { archived: true });
		await transcript("card-now", "Started this turn");
		await transcript("card-moved", "Long read", { status: "background" });
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{ $set: { archivedSubAgents: ["card-b"] } }
		);
		const listed = await text({ action: "list" });
		expect(listed).toContain('card-a "Read the sources": helper, done');
		expect(listed).toContain('card-b "Compare prices": helper, done, archived');
		expect(listed).toContain('card-now "Started this turn": helper, done');
		expect(listed).toContain(`${done} "Watch the feed": background task, done`);
		expect(listed).toContain(`${old} "Old read": background task, done, archived`);
		expect(listed).not.toContain("card-moved");
	});

	it("never lists deleted ones, another chat's or another user's", async () => {
		const theirs = await task("Theirs", { userId: stranger.user._id });
		const elsewhere = await task("Elsewhere", { conversationId: otherConversationId });
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{ $set: { deletedSubAgents: ["card-b"] } }
		);
		const listed = await text({ action: "list" });
		expect(listed).toContain("card-a");
		for (const id of ["card-b", "card-other", theirs, elsewhere]) {
			expect(listed).not.toContain(id);
		}
		// Another user's turn cannot read this chat at all.
		expect(await failure({ action: "list" }, { userId: stranger.user._id })).toContain(
			"no such conversation"
		);
	});

	it("says how many it left out", async () => {
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{
				$set: {
					"messages.0.updates": Array.from({ length: 45 }, (_, i) => card(`c${i}`, `Helper ${i}`)),
				},
			}
		);
		await collections.subAgentTranscripts.deleteMany({});
		const listed = await text({ action: "list" });
		expect(listed).toContain("(5 more not shown");
		expect(listed.match(/^- /gm)).toHaveLength(40);
	});

	it("covers sub-agents only where background tasks are off", async () => {
		const done = await task("Watch the feed");
		const listed = await text({ action: "list" }, {}, false);
		expect(listed).toContain("card-a");
		expect(listed).not.toContain(done);
		expect(await text({ action: "archive" }, {}, false)).toContain("card-a");
	});

	it("claims nothing about background tasks in an empty list where they are off", async () => {
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{ $set: { "messages.0.updates": [] } }
		);
		await collections.subAgentTranscripts.deleteMany({});
		expect(await text({ action: "list" }, {}, false)).toBe("This conversation has no helpers.");
		expect(await text({ action: "list" })).toContain("and no background tasks");
	});

	it("takes the transcript's end over a stored card that is behind", async () => {
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{
				$set: {
					"messages.0.updates": [
						card("card-ran", "Ran", "running"),
						card("card-asked", "Asked", "waiting"),
						card("card-left", "Left", "waiting"),
					],
				},
			}
		);
		await collections.subAgentTranscripts.deleteMany({});
		await transcript("card-ran", "Ran");
		await transcript("card-asked", "Asked", { status: "failed" });
		// No transcript end and no turn alive: nothing is waiting any more.
		const listed = await text({ action: "list" });
		expect(listed).toContain('card-ran "Ran": helper, done');
		expect(listed).toContain('card-asked "Asked": helper, failed');
		expect(listed).toContain('card-left "Left": helper, stopped');
	});

	it("works for an anonymous chat, by its session only", async () => {
		const anon = new ObjectId();
		await chat(anon, { sessionId: "anon-1" }, [card("card-anon", "Anonymous helper")]);
		const who = { conversationId: anon, userId: undefined, sessionId: "anon-1" };
		expect(await text({ action: "archive" }, who)).toContain("card-anon");
		expect(await failure({ action: "list" }, { ...who, sessionId: "anon-2" })).toContain(
			"no such conversation"
		);
	});
});

describe("helpers archive and restore", () => {
	it("archives every finished one without ids, and restores by id", async () => {
		const done = await task("Watch the feed");
		const report = await text({ action: "archive" });
		expect(report).toContain("card-a");
		expect(report).toContain("restored under Archived in In this chat");
		expect((await conversation())?.archivedSubAgents?.sort()).toEqual(["card-a", "card-b"]);
		expect(
			(await collections.backgroundTasks.findOne({ _id: new ObjectId(done) }))?.archivedAt
		).toBeInstanceOf(Date);
		// The other chat's is untouched.
		const other = await collections.conversations.findOne({ _id: otherConversationId });
		expect(other?.archivedSubAgents).toBeUndefined();

		expect(await text({ action: "archive" })).toContain("Nothing to archive");

		const back = await text({ action: "restore", ids: ["card-a", done] });
		expect(back).toContain("restored");
		expect((await conversation())?.archivedSubAgents).toEqual(["card-b"]);
		expect(
			(await collections.backgroundTasks.findOne({ _id: new ObjectId(done) }))?.archivedAt
		).toBeUndefined();
	});

	it("leaves out unfinished tasks without ids, and takes them by id", async () => {
		const asking = await task("Asking", { state: "needs_user" });
		const cut = await task("Cut off", { state: "interrupted" });
		const report = await text({ action: "archive" });
		expect(report).toContain(`${asking} "Asking": needs the user, not archived`);
		expect(report).toContain(`${cut} "Cut off": interrupted, not archived`);
		const archivedCount = () =>
			collections.backgroundTasks.countDocuments({ archivedAt: { $exists: true } });
		expect(await archivedCount()).toBe(0);

		const none = await text({ action: "archive" });
		expect(none).toContain("Nothing to archive");
		expect(none).toContain(`${asking} "Asking": needs the user, not archived`);
		expect(none).toContain(`${cut} "Cut off": interrupted, not archived`);

		await text({ action: "archive", ids: [asking, cut] });
		expect(await archivedCount()).toBe(2);
	});

	it("archives by id, and says what was already archived", async () => {
		await text({ action: "archive", ids: ["card-a"] });
		expect((await conversation())?.archivedSubAgents).toEqual(["card-a"]);
		const again = await text({ action: "archive", ids: ["card-a", "card-b"] });
		expect(again).toMatch(/card-a "Read the sources": already archived/);
		expect(again).toMatch(/card-b "Compare prices": archived/);
	});

	it("refuses a working one and lets the others through", async () => {
		await transcript("card-busy", "Still reading", { status: "running", messageId: "a2" });
		await collections.turnStates.insertOne({
			conversationId,
			messageId: "a2",
			status: "awaiting_input",
		} as never);
		const running = await task("Running", { state: "running" });
		const report = await text({ action: "archive" });
		expect(report).toContain('card-busy "Still reading": still working, not archived');
		expect(report).toContain(`${running} "Running": still working, not archived`);
		expect((await conversation())?.archivedSubAgents?.sort()).toEqual(["card-a", "card-b"]);

		const gone = await text({ action: "delete", ids: ["card-busy", running, "card-a"] });
		expect(gone).toContain('card-busy "Still reading": still working, not deleted');
		expect(gone).toContain('card-a "Read the sources": deleted');
		expect(await collections.subAgentTranscripts.countDocuments({ uuid: "card-busy" })).toBe(1);
		expect(await collections.backgroundTasks.countDocuments()).toBe(1);
	});

	it("reports unknown ids and another chat's, and claims nothing when nothing changed", async () => {
		const elsewhere = await task("Elsewhere", { conversationId: otherConversationId });
		const report = await failure({ action: "delete", ids: ["nope", "card-other", elsewhere] });
		expect(report).toContain("Nothing was deleted");
		expect(report).toContain("- nope: unknown id");
		expect(report).toContain("- card-other: unknown id");
		expect(report).toContain(`- ${elsewhere}: unknown id`);
		const other = await collections.conversations.findOne({ _id: otherConversationId });
		expect(other?.deletedSubAgents).toBeUndefined();
		expect(await collections.backgroundTasks.countDocuments()).toBe(1);
	});

	it("does not take ids that hold none as every one", async () => {
		await failure({ action: "archive", ids: "card-a" });
		await failure({ action: "archive", ids: [1] });
		expect((await conversation())?.archivedSubAgents).toBeUndefined();
	});
});

describe("helpers delete", () => {
	it("removes the transcript and keeps the messages", async () => {
		const done = await task("Watch the feed");
		const before = (await conversation())?.messages;
		const report = await text({ action: "delete", ids: ["card-a", done] });
		expect(report).toContain("gone for good; the chat's messages stay");
		expect(await collections.subAgentTranscripts.countDocuments({ uuid: "card-a" })).toBe(0);
		expect(await collections.backgroundTasks.countDocuments()).toBe(0);
		const after = await conversation();
		expect(after?.deletedSubAgents).toEqual(["card-a"]);
		expect(after?.messages).toEqual(before);
		expect(await text({ action: "list" })).not.toContain("card-a");
	});

	it("deletes nothing in a turn nobody sent, and still archives", async () => {
		const tool = createHelpersTool({ tasks: true, unattended: true });
		const ctx = { uuid: "u", toolCallId: "c", conversationId, userId: owner.user._id };
		const refused = await tool.execute({ action: "delete", ids: ["card-a"] }, ctx);
		expect("error" in refused && refused.error).toContain("only when the user is there to ask");
		expect(await collections.subAgentTranscripts.countDocuments({ uuid: "card-a" })).toBe(1);
		expect((await conversation())?.deletedSubAgents).toBeUndefined();
		await tool.execute({ action: "archive", ids: ["card-a"] }, ctx);
		expect((await conversation())?.archivedSubAgents).toEqual(["card-a"]);
	});

	it("needs ids to delete or restore", async () => {
		expect(await failure({ action: "delete" })).toContain("list");
		expect(await failure({ action: "restore", ids: [] })).toContain("list");
		expect((await conversation())?.deletedSubAgents).toBeUndefined();
		expect(await collections.subAgentTranscripts.countDocuments()).toBe(1);
	});
});
