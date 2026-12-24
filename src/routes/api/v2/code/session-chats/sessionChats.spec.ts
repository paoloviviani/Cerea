/** The caller's session-to-chat links: owner-scoped, without deleted or archived chats. */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import superjson from "superjson";

vi.mock("#lib/server/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		config: new Proxy(actual.config, {
			get: (t, k) => (k === "CODE_AGENTS_ENABLED" ? "true" : Reflect.get(t, k)),
		}),
	};
});

import { collections, ready } from "#lib/server/database.ts";
import { GET } from "./+server";

const alice = new ObjectId();
const bob = new ObjectId();

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	await collections.agentSessionChats.deleteMany({});
	await collections.conversations.deleteMany({});
});

async function chat(userId: ObjectId, over: Record<string, unknown> = {}) {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		userId,
		title: "c",
		model: "m",
		messages: [],
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	} as never);
	return _id;
}

const link = (userId: ObjectId, sessionId: string, conversationId: ObjectId) =>
	collections.agentSessionChats.insertOne({
		_id: new ObjectId(),
		userId,
		deviceId: "d1",
		sessionId,
		conversationId,
		title: "t",
		machine: "m",
		workspaceId: "w",
		workspace: "repo",
		createdAt: new Date(),
		updatedAt: new Date(),
	});

const call = async (user: ObjectId | null) => {
	const response = await GET({
		locals: user ? { user: { _id: user }, sessionId: "x" } : {},
	} as never);
	return superjson.parse<{
		links: { deviceId: string; sessionId: string; conversationId: string }[];
	}>(await response.text());
};

describe("GET /api/v2/code/session-chats", () => {
	it("answers 401 without a signed-in user", async () => {
		await expect(call(null)).rejects.toMatchObject({ status: 401 });
	});

	it("lists only the caller's links", async () => {
		const mine = await chat(alice);
		const theirs = await chat(bob);
		await link(alice, "s-alice", mine);
		await link(bob, "s-bob", theirs);
		expect(await call(alice)).toEqual({
			links: [{ deviceId: "d1", sessionId: "s-alice", conversationId: String(mine) }],
		});
	});

	it("leaves out a link to a deleted, archived or someone else's chat", async () => {
		const live = await chat(alice);
		await link(alice, "live", live);
		await link(alice, "deleted", new ObjectId());
		await link(alice, "archived", await chat(alice, { archivedAt: new Date() }));
		await link(alice, "not-mine", await chat(bob));
		expect((await call(alice)).links.map((l) => l.sessionId)).toEqual(["live"]);
	});
});
