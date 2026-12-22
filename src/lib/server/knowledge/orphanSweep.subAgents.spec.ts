/** The sweep's backstop for a sub-agent transcript written as its chat was deleted. */
import { ObjectId } from "mongodb";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { sweepKnowledgeOrphans } from "./orphanSweep";

beforeAll(async () => {
	await ready;
});

beforeEach(async () => {
	await cleanupTestData();
	await collections.subAgentTranscripts.deleteMany({});
});

const DAY = 86_400_000;

async function keep(conversationId: ObjectId, uuid: string, ageMs: number) {
	const at = new Date(Date.now() - ageMs);
	await collections.subAgentTranscripts.insertOne({
		_id: new ObjectId(),
		conversationId,
		messageId: "m1",
		uuid,
		title: "t",
		model: "m",
		status: "done",
		entries: [],
		createdAt: at,
		updatedAt: at,
	});
}

describe("orphaned sub-agent transcripts", () => {
	it("are listed by conversation from the index alone, reading no transcript", async () => {
		await collections.subAgentTranscripts.createIndex(
			{ conversationId: 1, uuid: 1 },
			{ unique: true }
		);
		const gone = new ObjectId();
		for (let i = 0; i < 20; i += 1) await keep(gone, `u${i}`, 2 * DAY);
		const aggregate = vi.spyOn(collections.subAgentTranscripts, "aggregate");

		await sweepKnowledgeOrphans();

		const [pipeline] = aggregate.mock.calls[0] as [object[]];
		aggregate.mockRestore();
		await keep(gone, "again", 2 * DAY);
		await keep(gone, "and-again", 2 * DAY);
		const plan = JSON.stringify(
			await collections.subAgentTranscripts.aggregate(pipeline as never).explain("executionStats")
		);
		expect(plan).toContain("DISTINCT_SCAN");
		expect(plan.match(/"totalDocsExamined":\d+/g)).toEqual(['"totalDocsExamined":0']);
	});

	it("go once a day old, and those of a chat that is there stay", async () => {
		const live = new ObjectId();
		const gone = new ObjectId();
		await collections.conversations.insertOne({
			_id: live,
			title: "Chat",
			model: "m",
			rootMessageId: "r",
			messages: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await keep(live, "live-old", 3 * DAY);
		await keep(gone, "gone-old", 2 * DAY);
		await keep(gone, "gone-new", DAY / 2);

		const counts = await sweepKnowledgeOrphans();

		expect(counts.orphanSubAgentTranscripts).toBe(1);
		const left = await collections.subAgentTranscripts.find({}).toArray();
		expect(left.map((row) => row.uuid).sort()).toEqual(["gone-new", "live-old"]);
	});
});
