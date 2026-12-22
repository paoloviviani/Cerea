/**
 * Drafts and frame sizes on a reply's stream (ADR 0169, section 7), through the real request hook
 * with real MongoDB.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";
import serverJs from "../../../../../../server.js?raw";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { appToken, call, conversationOf, eventReader, twoUsers } = await import("./apiHarness.ts");
const { publishDraft, clearDraft } = await import("#lib/server/generation/drafts.ts");
const { createGenerationWriter } = await import("#lib/server/generation/writer.ts");
const { streamEvents } = await import("#lib/api/v3/replyEvents.ts");
const { BUCKET } = await import("../serialize/pad.ts");
const route =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/[messageId]/events/+server.ts");

afterEach(async () => {
	await Promise.all(
		[collections.generationEvents, collections.generations, collections.turnStates].map((c) =>
			c.deleteMany({})
		)
	);
	await cleanupTestData();
});

const GET = route.GET as RequestHandler;

/** A reply being written, as a running turn leaves it. */
async function running() {
	const { owner, stranger } = await twoUsers();
	const conversationId = await conversationOf(owner);
	const generationId = new ObjectId().toString();
	const writer = await createGenerationWriter({
		generationId,
		conversationId,
		messageId: "a",
		initialContentLength: 0,
		userId: owner.user._id,
		snapshot: () => ({ content: "", updates: [] }),
	});
	await collections.turnStates.insertOne({
		_id: new ObjectId(),
		conversationId,
		messageId: "a",
		producerId: generationId,
		userId: owner.user._id,
		status: "running",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const params = { id: conversationId.toString(), messageId: "a" };
	return { owner, stranger, params, writer, turn: { conversationId, messageId: "a" } };
}

const draft = (content: string) => ({
	type: MessageUpdateType.ArtifactDraft as const,
	toolCallId: "call-1",
	content,
});

describe("drafts on a reply's stream", { concurrent: false }, () => {
	it("sends the newest one without a number, then each change, and drops it at the end", async () => {
		const { owner, params, writer, turn } = await running();
		publishDraft(turn, draft("first"));
		const { res } = await call(GET, await appToken(owner), { params });
		const reader = eventReader(res);
		const until = async (name: string) => {
			for (;;) {
				const event = await reader.next();
				if (event === "closed") throw new Error("closed");
				if (event.event === name) return event.data;
			}
		};
		const first = await until("draft");
		expect(streamEvents.draft.parse(first)).toMatchObject({
			type: "artifactDraft",
			id: "call-1",
			artifactDraft: { content: "first" },
		});
		publishDraft(turn, draft("first and more"));
		expect((await until("draft")).artifactDraft).toMatchObject({ content: "first and more" });
		clearDraft(turn);
		await writer.finish({ status: "completed" });
		await collections.turnStates.updateMany({}, { $set: { status: "done" } });
		await until("end");
		expect(await reader.next()).toBe("closed");
	});

	it("is not for another user or a caller signed out", async () => {
		const { stranger, params, turn } = await running();
		publishDraft(turn, draft("private"));
		expect((await call(GET, "signedOut", { params })).status).toBe(401);
		expect((await call(GET, stranger, { params })).status).toBe(404);
		expect((await call(GET, await appToken(stranger), { params })).status).toBe(404);
		clearDraft(turn);
	});

	it("is not sent for a reply that is over", async () => {
		const { owner, params, writer, turn } = await running();
		writer.push({ type: MessageUpdateType.Stream, token: "done" });
		await writer.finish({ status: "completed" });
		await collections.turnStates.updateMany({}, { $set: { status: "done" } });
		publishDraft(turn, draft("stale"));
		const { res } = await call(GET, owner, { params });
		const text = await res.text();
		expect(text).toContain("event: end");
		expect(text).not.toContain("event: draft");
		clearDraft(turn);
	});
});

describe("the size of a sent frame", { concurrent: false }, () => {
	it("does not follow the length of a text piece, ASCII or not", async () => {
		const { owner, params, writer } = await running();
		const tokens = ["a", "ab cd ef", 'quote " and \\ back', "é", "日本語テキスト", "🙂🙂", "\n\n"];
		for (const token of tokens) writer.push({ type: MessageUpdateType.Stream, token });
		await writer.finish({ status: "completed" });
		await collections.turnStates.updateMany({}, { $set: { status: "done" } });
		// Event by event, so that each piece is a frame of its own.
		const { res } = await call(GET, owner, { params });
		const frames = (await res.text())
			.split("\n\n")
			.filter((f) => f.startsWith("event:") || f.startsWith("id:"));
		expect(frames.length).toBeGreaterThan(1);
		for (const frame of frames) {
			const data = /^data: (.*)$/m.exec(frame)?.[1] as string;
			expect(Buffer.byteLength(data) % BUCKET, data).toBe(0);
			expect(data).not.toContain("\\u0000");
		}
	});

	it("is not undone by compression", async () => {
		const { owner, params, writer } = await running();
		await writer.finish({ status: "completed" });
		await collections.turnStates.updateMany({}, { $set: { status: "done" } });
		const { res } = await call(GET, owner, { params });
		expect(res.headers.get("cache-control")).toContain("no-transform");
		const mimes = /const mimes =\s*\/(.*)\/i;/.exec(serverJs)?.[1] as string;
		expect(new RegExp(mimes, "i").test("text/event-stream")).toBe(false);
		expect(new RegExp(mimes, "i").test("application/json")).toBe(true);
		await res.body?.cancel();
	});
});
