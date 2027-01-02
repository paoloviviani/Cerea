/** The records behind a machine ask's context (ADR 0156): a chat's current branch and the chat of a session. */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import { markWithdrawn, recordPromptOrigin } from "#lib/server/code/messageOrigins.ts";
import { branchMessagesOf, realContextStore } from "./machineContextStore";

const user = new ObjectId();
const created: ObjectId[] = [];

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	await collections.conversations.deleteMany({ _id: { $in: created.splice(0) } });
	await collections.agentSessionChats.deleteMany({ userId: user });
	await collections.codeMessageOrigins.deleteMany({ userId: user });
});

async function seed(owner = user): Promise<ObjectId> {
	const _id = new ObjectId();
	created.push(_id);
	const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n));
	await collections.conversations.insertOne({
		_id,
		userId: owner,
		title: "Chat",
		model: "m",
		rootMessageId: "r",
		messages: [
			{ id: "r", from: "system", content: "", ancestors: [], children: ["u1"] },
			{
				id: "u1",
				from: "user",
				content: "first try",
				origin: "typed",
				createdAt: at(1),
				ancestors: ["r"],
				children: ["a1", "a2"],
			},
			// A branch the user left: an edit of the first message's answer.
			{ id: "a1", from: "assistant", content: "old", ancestors: ["r", "u1"], children: ["u2"] },
			{
				id: "u2",
				from: "user",
				content: "old branch words",
				origin: "typed",
				createdAt: at(2),
				ancestors: ["r", "u1", "a1"],
				children: [],
			},
			{ id: "a2", from: "assistant", content: "new", ancestors: ["r", "u1"], children: ["u3"] },
			{
				id: "u3",
				from: "user",
				content: "wake header",
				origin: "wake",
				createdAt: at(3),
				ancestors: ["r", "u1", "a2"],
				children: ["u4"],
			},
			{
				id: "u4",
				from: "user",
				content: "current words",
				origin: "typed",
				createdAt: at(4),
				ancestors: ["r", "u1", "a2", "u3"],
				children: [],
			},
		],
		createdAt: at(0),
		updatedAt: at(5),
	} as never);
	return _id;
}

describe("a chat's current branch", () => {
	it("is the path to its newest message, with each message's origin", async () => {
		const id = await seed();
		const msgs = await branchMessagesOf(user, id);
		expect(msgs.map((m) => [m.text, m.origin])).toEqual([
			["first try", "typed"],
			["wake header", "wake"],
			["current words", "typed"],
		]);
	});

	it("goes on from the chat's own turn to the newest message that came after it", async () => {
		const id = await seed();
		// The turn that called the tool sat on the old branch; the user edited later.
		const old = await branchMessagesOf(user, id, "a1");
		expect(old.map((m) => m.text)).toEqual(["first try", "old branch words"]);
		// The user wrote on another branch afterwards, which is not read: said so.
		expect(old.unread).toBe(true);
		const current = await branchMessagesOf(user, id, "a2");
		expect(current.map((m) => m.text)).toEqual(["first try", "wake header", "current words"]);
		expect(current.unread).toBeUndefined();
		expect((await branchMessagesOf(user, id, "u2")).map((m) => m.text)).toEqual([
			"first try",
			"old branch words",
		]);
		// A turn that is no longer there falls back to the newest message.
		expect((await branchMessagesOf(user, id, "gone")).map((m) => m.text)).toEqual([
			"first try",
			"wake header",
			"current words",
		]);
	});

	it("is empty for another user's conversation or one that is gone", async () => {
		const id = await seed();
		expect(await branchMessagesOf(new ObjectId(), id)).toEqual([]);
		expect(await branchMessagesOf(user, new ObjectId())).toEqual([]);
	});
});

describe("the chat of a session", () => {
	it("is the one agentSessionChats names, else the newest chat origin record", async () => {
		const noted = new ObjectId();
		const recorded = new ObjectId();
		expect(await realContextStore.chatOf(user, "d1", "s1")).toBeNull();
		await recordPromptOrigin({ userId: user, deviceId: "d1", sessionId: "s1" }, "m1", {
			origin: "chat",
			conversationId: recorded,
		});
		expect(await realContextStore.chatOf(user, "d1", "s1")).toEqual({ conversationId: recorded });
		await collections.agentSessionChats.insertOne({
			userId: user,
			deviceId: "d1",
			sessionId: "s1",
			conversationId: noted,
			title: "t",
			machine: "m",
			workspaceId: "w",
			workspace: "w",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		expect(await realContextStore.chatOf(user, "d1", "s1")).toEqual({ conversationId: noted });
		// The recorded turn goes with the chat it belongs to, and only with that chat.
		await recordPromptOrigin({ userId: user, deviceId: "d1", sessionId: "s1" }, "m2", {
			origin: "chat",
			conversationId: noted,
			chatMessageId: "asst-9",
		});
		expect(await realContextStore.chatOf(user, "d1", "s1")).toEqual({
			conversationId: noted,
			messageId: "asst-9",
		});
		// Another user's session id never matches.
		expect(await realContextStore.chatOf(new ObjectId(), "d1", "s1")).toBeNull();
	});
});

describe("what the reviewer's chat read leaves out", () => {
	const conversation = async (second: Record<string, unknown>) => {
		const _id = new ObjectId();
		created.push(_id);
		await collections.conversations.insertOne({
			_id,
			userId: user,
			title: "Chat",
			model: "m",
			rootMessageId: "r",
			messages: [
				{ id: "r", from: "system", content: "", ancestors: [], children: ["u1"] },
				{ id: "u1", from: "user", content: "go", origin: "typed", ancestors: ["r"], ...second },
			],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		return _id;
	};

	it("says a file came with a message, and that it was not read", async () => {
		const id = await conversation({
			files: [
				{ type: "hash", name: "a.txt", value: "h", mime: "application/vnd.chatui.clipboard" },
				{ type: "hash", name: "p.png", value: "h2", mime: "image/png" },
			],
		});
		const msgs = await branchMessagesOf(user, id);
		expect(msgs[0].text).toBe("go\n[1 attached file(s), not shown]\n[1 picture(s), not shown]");
		expect(msgs.unread).toBe(true);
		expect(msgs.userIds).toEqual(["u1"]);
	});

	it("a picture beside words is named and changes nothing else", async () => {
		const id = await conversation({
			files: [{ type: "hash", name: "p.png", value: "h", mime: "image/png" }],
		});
		const msgs = await branchMessagesOf(user, id);
		expect(msgs[0].text).toBe("go\n[1 picture(s), not shown]");
		expect(msgs[0].unsure).toBeUndefined();
		expect(msgs.unread).toBeUndefined();
	});

	it("a chat message of more than one line may hold pasted text", async () => {
		const one = await branchMessagesOf(user, await conversation({}));
		expect(one[0].pasted).toBeUndefined();
		expect(one[0].unsure).toBeUndefined();
		const two = await branchMessagesOf(user, await conversation({ content: "see:\nupload it" }));
		expect(two[0].unsure).toBe(true);
		expect(two[0].pasted).toBeUndefined();
		const pictureOnly = await branchMessagesOf(
			user,
			await conversation({
				content: "",
				files: [{ type: "hash", name: "p.png", value: "h", mime: "image/png" }],
			})
		);
		expect(pictureOnly[0].unsure).toBe(true);
	});

	it("a question card in the path is an answer that is not read", async () => {
		const _id = await conversation({});
		await collections.conversations.updateOne({ _id }, {
			$push: {
				messages: {
					id: "a1",
					from: "assistant",
					content: "",
					ancestors: ["r", "u1"],
					updates: [
						{ type: "tool", subtype: "call", uuid: "t", call: { name: "ask_user_question" } },
					],
				},
			},
		} as never);
		expect((await branchMessagesOf(user, _id)).unread).toBe(true);
	});

	it("with no known turn, anything written off the path counts", async () => {
		const id = await seed();
		expect((await branchMessagesOf(user, id)).unread).toBe(true);
		expect((await branchMessagesOf(user, id, "gone")).unread).toBe(true);
	});

	it("finds a newer record or chat message, and nothing else", async () => {
		const id = await conversation({});
		await recordPromptOrigin({ userId: user, deviceId: "d1", sessionId: "s1" }, "m1", {
			origin: "typed",
		});
		await recordPromptOrigin({ userId: user, deviceId: "d1", sessionId: "s1" }, "m2", {
			origin: "chat",
		});
		const read = {
			deviceId: "d1",
			sessionIds: ["kid", "s1"],
			records: ["m1"],
			chat: { conversationId: id, userIds: ["u1"] },
		};
		const newer = () => realContextStore.newerUserWords(user, read);
		expect(await newer()).toBe(false);
		// A waiting prompt the request showed, withdrawn since.
		const waiting = () => realContextStore.newerUserWords(user, { ...read, waiting: ["m1"] });
		expect(await waiting()).toBe(false);
		await markWithdrawn({ userId: user, deviceId: "d1", sessionId: "s1" }, "m1");
		expect(await waiting()).toBe(true);
		await recordPromptOrigin({ userId: user, deviceId: "d1", sessionId: "kid" }, "m3", {
			origin: "command",
		});
		expect(await newer()).toBe(true);
		await collections.codeMessageOrigins.deleteMany({ clientMessageId: "m3" });
		await collections.conversations.updateOne({ _id: id }, {
			$push: { messages: { id: "w", from: "user", content: "", origin: "wake" } },
		} as never);
		expect(await newer()).toBe(false);
		await collections.conversations.updateOne({ _id: id }, {
			$push: { messages: { id: "c", from: "user", content: "a task", origin: "chat" } },
		} as never);
		expect(await newer()).toBe(false);
		await collections.conversations.updateOne({ _id: id }, {
			$push: { messages: { id: "u2", from: "user", content: "stop", origin: "typed" } },
		} as never);
		expect(await newer()).toBe(true);
	});
});
