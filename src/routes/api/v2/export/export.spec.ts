import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const state = vi.hoisted(() => ({
	added: [] as Array<{ name: string; text: string }>,
	failTranscripts: false,
}));

vi.mock("yazl", () => ({
	default: {
		ZipFile: class {
			outputStream = { once() {} };
			addBuffer(buf: Buffer, name: string) {
				state.added.push({ name, text: buf.toString() });
			}
			addReadStream(stream: AsyncIterable<Buffer>, name: string) {
				void (async () => {
					const chunks: Buffer[] = [];
					for await (const chunk of stream) chunks.push(chunk);
					state.added.push({ name, text: Buffer.concat(chunks).toString() });
				})();
			}
			end() {}
		},
	},
}));

vi.mock("#lib/server/config.ts", () => ({ config: { ENABLE_DATA_EXPORT: "true" } }));
vi.mock("#lib/server/auth.ts", () => ({ authCondition: () => ({}) }));
vi.mock("#lib/server/files/downloadFile.ts", () => ({ downloadFile: async () => null }));

const CONVERSATION = {
	_id: new ObjectId(),
	messages: [
		{
			id: "m1",
			from: "assistant",
			content: "Hello Mario",
			timezone: "Europe/Rome",
			updates: [{ type: "stream", token: "Hello" }],
			files: [
				{
					type: "hash",
					value: "abc",
					name: "secret.pdf",
					mime: "application/pdf",
					withheld: { rule: "no-health", pipeline: "strict" },
				},
			],
			stats: {
				model: "Test",
				redaction: {
					applied: true,
					blocked: false,
					entities: [{ type: "PERSON", count: 1, sources: ["user"] }],
					values: [{ type: "PERSON", original: "Mario Rossi", placeholder: "<PERSON_1>" }],
				},
			},
		},
	],
};

vi.mock("#lib/server/database.ts", () => ({
	collections: {
		users: { findOne: async () => null },
		messageEvents: { countDocuments: async () => 0, insertOne: async () => ({}) },
		conversations: {
			find: () => ({
				toArray: async () => [CONVERSATION],
				project: () => ({ toArray: async () => [{ _id: CONVERSATION._id }] }),
			}),
		},
		subAgentTranscripts: {
			find: (filter: { conversationId: { $in: ObjectId[] } }) => ({
				project: () => ({
					batchSize: () =>
						(async function* () {
							if (!filter.conversationId.$in.some((id) => id.equals(CONVERSATION._id))) return;
							yield { uuid: "call-1", title: "Sky", entries: [{ kind: "asked", text: "why" }] };
							if (state.failTranscripts) throw new Error("cursor lost");
						})(),
				}),
			}),
		},
		subChatRuns: {
			find: () => ({
				toArray: async () => [{ userId: "u", sessionId: "s", leaseOwner: "p", task: "Sky" }],
			}),
		},
		backgroundTasks: {
			find: () => ({
				toArray: async () => [
					{ _id: new ObjectId(), userId: new ObjectId(), title: "Sky", thread: [{ role: "user" }] },
				],
			}),
		},
	},
}));

describe("data export", () => {
	it("keeps the redaction summary but never the hidden values", async () => {
		const { GET } = await import("./+server");
		await GET({ locals: { user: { _id: new ObjectId() }, isAdmin: true } } as never);
		await vi.waitFor(() =>
			expect(state.added.some((f) => f.name === "conversations.json")).toBe(true)
		);
		const text = state.added.find((f) => f.name === "conversations.json")?.text ?? "";
		expect(text).toContain('"PERSON"');
		expect(text).toContain('"Test"');
		expect(text).not.toContain("Mario Rossi");
		expect(text).not.toContain("<PERSON_1>");
		expect(text).not.toContain('"values"');
		expect(text).not.toContain("Europe/Rome");
		// A withheld file is listed by name and reason, with no bytes in the zip.
		expect(text).toContain("secret.pdf");
		expect(text).toContain("withheld by privacy rule 'no-health' (pipeline 'strict')");
		expect(state.added.filter((f) => f.name.startsWith("file-"))).toHaveLength(0);
		// The chat's background tasks go with it, with their threads and without the owner id.
		const tasks = state.added.find((f) => f.name === "background-tasks.json")?.text ?? "";
		expect(tasks).toContain('"Sky"');
		expect(tasks).not.toContain("userId");
		// So do the hand-offs to sub-chats, without the owner, session or lease.
		const runs = state.added.find((f) => f.name === "sub-chat-runs.json")?.text ?? "";
		expect(runs).toContain('"Sky"');
		expect(runs).not.toMatch(/userId|sessionId|leaseOwner/);
	});

	it("includes the sub-agent transcripts of the user's own chats", async () => {
		state.added.length = 0;
		const { GET } = await import("./+server");
		await GET({ locals: { user: { _id: new ObjectId() }, isAdmin: true } } as never);
		await vi.waitFor(() =>
			expect(state.added.some((f) => f.name === "sub-agents.json")).toBe(true)
		);
		const file = state.added.find((f) => f.name === "sub-agents.json");
		expect(JSON.parse(file?.text ?? "null")).toEqual([
			{ uuid: "call-1", title: "Sky", entries: [{ kind: "asked", text: "why" }] },
		]);
	});

	it("says so in the file when the transcripts cannot all be read", async () => {
		state.added.length = 0;
		state.failTranscripts = true;
		const { GET } = await import("./+server");
		await GET({ locals: { user: { _id: new ObjectId() }, isAdmin: true } } as never);
		await vi.waitFor(() =>
			expect(state.added.some((f) => f.name === "sub-agents.json")).toBe(true)
		);
		const list = JSON.parse(state.added.find((f) => f.name === "sub-agents.json")?.text ?? "");
		expect(list).toHaveLength(2);
		expect(list[1].note).toContain("incomplete");
		state.failTranscripts = false;
	});
});
