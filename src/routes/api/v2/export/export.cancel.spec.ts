/** A download the user cancels leaves no cursor open behind the zip. */
import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import {
	cleanupTestData,
	createTestConversation,
	createTestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { GET } from "./+server";

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) => (key === "ENABLE_DATA_EXPORT" ? "true" : Reflect.get(target, key)),
		}),
	};
});

beforeAll(async () => {
	await ready;
}, 30000);

describe("a cancelled export", () => {
	it("closes the transcripts' cursor", async () => {
		await cleanupTestData();
		const owner = await createTestUser();
		const chat = await createTestConversation(owner.locals);
		const at = new Date();
		// Random text does not compress, so the unread zip stalls long before the last one.
		await collections.subAgentTranscripts.insertMany(
			Array.from({ length: 40 }, (_, i) => ({
				_id: new ObjectId(),
				conversationId: chat._id,
				messageId: "m",
				uuid: `u${i}`,
				title: randomBytes(100_000).toString("base64"),
				model: "m",
				status: "done" as const,
				entries: [],
				createdAt: at,
				updatedAt: at,
			}))
		);
		const find = vi.spyOn(collections.subAgentTranscripts, "find");

		const response = await GET({ locals: { ...owner.locals, isAdmin: true } } as never);
		await vi.waitFor(() => expect(find).toHaveBeenCalled());
		const cursor = find.mock.results[0].value as { killed: boolean; id?: unknown };
		await vi.waitFor(() => expect(cursor.id).toBeTruthy());
		expect(cursor.killed).toBe(false);
		// Read once, then give up, as a browser that stops a download does.
		const reader = response.body?.getReader();
		await reader?.read();
		await reader?.cancel();

		await vi.waitFor(() => expect(cursor.killed).toBe(true));
		find.mockRestore();
		await collections.subAgentTranscripts.deleteMany({});
		await cleanupTestData();
	}, 30000);
});
