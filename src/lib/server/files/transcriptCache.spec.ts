import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const rows = vi.hoisted(
	() => [] as { id: unknown; filename: string; metadata: Record<string, unknown>; body: Buffer }[]
);

vi.mock("$lib/server/database", () => {
	const matches = (row: (typeof rows)[number], filter: Record<string, unknown>) =>
		Object.entries(filter).every(([key, value]) =>
			key.startsWith("metadata.")
				? row.metadata[key.slice(9)] === value
				: (row as unknown as Record<string, unknown>)[key] === value
		);
	return {
		collections: {
			blobStore: {
				findOne: async (_b: string, f: Record<string, unknown>) =>
					rows.find((r) => matches(r, f)) ?? null,
				read: async (_b: string, id: unknown) => rows.find((r) => r.id === id)?.body,
				put: async (
					_b: string,
					o: { filename: string; metadata: Record<string, unknown> },
					body: Buffer
				) => {
					rows.push({ id: new ObjectId(), filename: o.filename, metadata: o.metadata, body });
				},
			},
		},
	};
});

const { getCachedTranscript, putCachedTranscript } = await import("./transcriptCache");
const conv = new ObjectId().toString();
const value = { text: "hello", model: "whisper", language: "en", durationSeconds: 4 };

beforeEach(() => {
	rows.length = 0;
});

describe("transcript cache", () => {
	it("returns what was put, for the same bytes, model and language", async () => {
		await putCachedTranscript(conv, "sha", "whisper", undefined, value);
		expect(await getCachedTranscript(conv, "sha", "whisper")).toEqual(value);
	});

	it("misses for other bytes, another model, another language or another conversation", async () => {
		await putCachedTranscript(conv, "sha", "whisper", undefined, value);
		expect(await getCachedTranscript(conv, "other", "whisper")).toBeNull();
		expect(await getCachedTranscript(conv, "sha", "other-model")).toBeNull();
		expect(await getCachedTranscript(conv, "sha", "whisper", "it")).toBeNull();
		expect(await getCachedTranscript(new ObjectId().toString(), "sha", "whisper")).toBeNull();
	});

	it("is tagged with the conversation, so deleting it removes the entry, and writes once", async () => {
		await putCachedTranscript(conv, "sha", "whisper", "en", value);
		await putCachedTranscript(conv, "sha", "whisper", "en", value);
		expect(rows).toHaveLength(1);
		expect(rows[0].metadata).toMatchObject({ conversation: conv, transcriptCache: true });
		expect(rows[0].filename.startsWith(`transcript:${conv}:`)).toBe(true);
	});

	it("treats an unreadable entry as a miss", async () => {
		await putCachedTranscript(conv, "sha", "whisper", undefined, value);
		rows[0].body = Buffer.from("not json");
		expect(await getCachedTranscript(conv, "sha", "whisper")).toBeNull();
	});
});

describe("owner-scoped transcript cache (the standalone Transcription tool)", () => {
	it("returns what was put, for the same user, bytes, model and language", async () => {
		const { getOwnerTranscript, putOwnerTranscript } = await import("./transcriptCache");
		await putOwnerTranscript("u1", "sha", "whisper", "it", value);
		expect(await getOwnerTranscript("u1", "sha", "whisper", "it")).toEqual(value);
	});

	it("misses for another user, other bytes, another model or another language", async () => {
		const { getOwnerTranscript, putOwnerTranscript } = await import("./transcriptCache");
		await putOwnerTranscript("u1", "sha", "whisper", undefined, value);
		expect(await getOwnerTranscript("u2", "sha", "whisper")).toBeNull();
		expect(await getOwnerTranscript("u1", "other", "whisper")).toBeNull();
		expect(await getOwnerTranscript("u1", "sha", "other-model")).toBeNull();
		expect(await getOwnerTranscript("u1", "sha", "whisper", "en")).toBeNull();
	});

	it("is tagged for its owner and never as a conversation's, so the conversation sweep leaves it", async () => {
		const { putOwnerTranscript } = await import("./transcriptCache");
		await putOwnerTranscript("u1", "sha", "whisper", undefined, value);
		expect(rows).toHaveLength(1);
		expect(rows[0].metadata.toolsOwner).toBe("u1");
		expect(rows[0].metadata.conversation).toBeUndefined();
	});

	it("does not collide with a conversation's entry for the same bytes", async () => {
		const { getOwnerTranscript, putCachedTranscript: put } = await import("./transcriptCache");
		await put("u1", "sha", "whisper", undefined, value);
		expect(await getOwnerTranscript("u1", "sha", "whisper")).toBeNull();
	});

	it("is written once: a second put keeps the first", async () => {
		const { getOwnerTranscript, putOwnerTranscript } = await import("./transcriptCache");
		await putOwnerTranscript("u1", "sha", "whisper", undefined, value);
		await putOwnerTranscript("u1", "sha", "whisper", undefined, { ...value, text: "changed" });
		expect((await getOwnerTranscript("u1", "sha", "whisper"))?.text).toBe("hello");
	});
});
