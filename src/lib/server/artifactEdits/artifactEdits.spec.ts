/**
 * Native documents (C273): a hand edit is one `user` version per editing session, an editor open
 * on an artifact is locked out by the assistant's first touch in a turn (saving first), and the
 * turn's end gives the document back. Real Mongo (TEST_MONGODB_URL).
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";

const { ready } = await import("$lib/server/database");
await ready;
const { collections } = await import("$lib/server/database");
const { cleanupTestData, createTestConversation, createTestUser } =
	await import("$lib/server/api/__tests__/testHelpers");
const store = await import("./store");
const lock = await import("./turnLock");
const { collectArtifacts } = await import("$lib/utils/artifacts");

beforeAll(async () => {
	await ready;
	lock.timing.ackWaitMs = 1500;
	lock.timing.pollMs = 20;
}, 30000);
afterEach(cleanupTestData);

const tag = (body: string) =>
	`<artifact identifier="memo" type="markdown" title="Memo">${body}</artifact>`;

async function memoChat() {
	const owner = await createTestUser();
	const chat = await createTestConversation(owner.locals, {
		messages: [
			{
				id: "a1",
				from: "assistant",
				content: tag("# Memo\n\nBody"),
				oneVersionPerTurn: true,
				createdAt: new Date(),
				updatedAt: new Date(),
				children: [],
			},
		] as never,
	});
	return chat._id as ObjectId;
}

async function versions(id: ObjectId) {
	const conv = await collections.conversations.findOne({ _id: id });
	return collectArtifacts(conv?.messages as never).artifacts.get("memo")?.versions ?? [];
}

const key1 = "11111111-1111-4111-8111-111111111111";
const key2 = "22222222-2222-4222-8222-222222222222";

describe("saveUserVersion", () => {
	it("one editing session is one version, later saves change it", async () => {
		const id = await memoChat();
		const first = await store.saveUserVersion(id, {
			identifier: "memo",
			messageId: "a1",
			baseVersion: 1,
			content: "# Memo\n\nBody one",
			session: key1,
		});
		expect(first).toMatchObject({ version: 2, unchanged: false });
		const again = await store.saveUserVersion(id, {
			identifier: "memo",
			messageId: "a1",
			baseVersion: 2,
			content: "# Memo\n\nBody two",
			session: key1,
		});
		expect(again).toMatchObject({ version: 2, unchanged: false });
		const v = await versions(id);
		expect(v.map((x) => x.content)).toEqual(["# Memo\n\nBody", "# Memo\n\nBody two"]);
		// A second session is a version of its own.
		await store.saveUserVersion(id, {
			identifier: "memo",
			messageId: "a1",
			baseVersion: 2,
			content: "# Memo\n\nBody three",
			session: key2,
		});
		expect(await versions(id)).toHaveLength(3);
	});

	it("saving the text that is already there makes no version", async () => {
		const id = await memoChat();
		const res = await store.saveUserVersion(id, {
			identifier: "memo",
			messageId: "a1",
			baseVersion: 1,
			content: "# Memo\n\nBody",
			session: key1,
		});
		expect(res.unchanged).toBe(true);
		expect(await versions(id)).toHaveLength(1);
	});

	it("refuses a save built on a version that is no longer the latest", async () => {
		const id = await memoChat();
		await collections.conversations.updateOne({ _id: id }, {
			$push: {
				messages: {
					id: "a2",
					from: "assistant",
					content: `<artifact identifier="memo" type="update"><old_str>Body</old_str><new_str>Changed</new_str></artifact>`,
					oneVersionPerTurn: true,
					createdAt: new Date(),
					updatedAt: new Date(),
					children: [],
				},
			},
		} as never);
		await expect(
			store.saveUserVersion(id, {
				identifier: "memo",
				messageId: "a1",
				baseVersion: 1,
				content: "mine",
				session: key1,
			})
		).rejects.toMatchObject({ status: 409 });
	});

	it("only a text document of the conversation can be edited", async () => {
		const id = await memoChat();
		await expect(
			store.saveUserVersion(id, {
				identifier: "nope",
				messageId: "a1",
				baseVersion: 1,
				content: "x",
				session: key1,
			})
		).rejects.toMatchObject({ status: 404 });
		await expect(
			store.saveUserVersion(id, {
				identifier: "memo",
				messageId: "ghost",
				baseVersion: 1,
				content: "x",
				session: key1,
			})
		).rejects.toMatchObject({ status: 404 });
	});
});

describe("the assistant's turn and an open editor", () => {
	it("locks the open editor, waits for its last save, and gives it back at the turn's end", async () => {
		const id = await memoChat();
		await store.beat(id, "memo", key1);
		const taking = lock.lockForAssistantTurn({ conversationId: id, messageId: "t1" }, "memo");
		// The editor sees the lock on its next heartbeat, saves, and acknowledges.
		for (let i = 0; i < 50; i++) {
			if ((await store.beat(id, "memo", key1)).locked) break;
			await new Promise((r) => setTimeout(r, 20));
		}
		await store.saveUserVersion(id, {
			identifier: "memo",
			messageId: "a1",
			baseVersion: 1,
			content: "# Memo\n\nTyped",
			session: key1,
			beforeAssistant: true,
		});
		await store.ackLock(id, key1);
		expect(await taking).toBe(true);
		expect((await versions(id)).at(-1)?.beforeAssistant).toBe(true);
		expect(await store.beat(id, "memo", key1)).toMatchObject({ locked: true, messageId: "t1" });
		await lock.releaseTurnLock(id, "t1");
		expect((await store.beat(id, "memo", key1)).locked).toBe(false);
		expect(lock.__test.held.size).toBe(0);
	});

	it("locks nothing when no editor is open, or the editor is gone", async () => {
		const id = await memoChat();
		expect(await lock.lockForAssistantTurn({ conversationId: id, messageId: "t1" }, "memo")).toBe(
			false
		);
		await store.beat(id, "memo", key1);
		await collections.conversations.updateOne(
			{ _id: id },
			{
				$set: { "artifactEditors.0.beatAt": new Date(Date.now() - 60_000) },
			}
		);
		expect(await lock.lockForAssistantTurn({ conversationId: id, messageId: "t1" }, "memo")).toBe(
			false
		);
	});

	it("a lock the turn never released stops counting when its lease runs out", async () => {
		const id = await memoChat();
		await store.beat(id, "memo", key1);
		void lock.lockForAssistantTurn({ conversationId: id, messageId: "t9" }, "memo");
		await new Promise((r) => setTimeout(r, 100));
		await collections.conversations.updateOne(
			{ _id: id },
			{
				$set: { "artifactEditors.0.lock.leaseUntil": new Date(Date.now() - 1) },
			}
		);
		expect((await store.beat(id, "memo", key1)).locked).toBe(false);
		await lock.releaseTurnLock(id, "t9");
	});
});
