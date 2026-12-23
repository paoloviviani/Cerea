/** How `prepareMessagesWithFiles` applies a stored summary. */
import { beforeAll, describe, expect, it } from "vitest";
import { ready } from "#lib/server/database.ts";
import type { EndpointMessage } from "#lib/server/endpoints/endpoints.ts";
import type { makeImageProcessor } from "#lib/server/endpoints/images.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import { prepareMessagesWithFiles } from "../utils/prepareFiles";

// The modules under test reach the database, which must be up before the worker ends.
beforeAll(async () => {
	await ready;
}, 30000);

const processed: string[] = [];
const imageProcessor = (async (file: { name: string }) => {
	processed.push(file.name);
	return { image: Buffer.from("x"), mime: "image/png" };
}) as unknown as ReturnType<typeof makeImageProcessor>;

const image = (name: string) => ({
	type: "base64" as const,
	name,
	mime: "image/png",
	value: "eA==",
});
const textFile = {
	type: "base64" as const,
	name: "new.txt",
	mime: "text/plain",
	value: Buffer.from("NEW FILE").toString("base64"),
};

const chat = (): EndpointMessage[] => [
	{ from: "system", content: "SYSTEM" },
	{ from: "user", content: "OLD QUESTION", files: [image("old.png")] },
	{
		id: "a1",
		from: "assistant",
		content:
			'OLD ANSWER <artifact identifier="doc" type="text/markdown" title="Doc">ARTIFACT BODY</artifact>',
		compaction: { summary: "THE NOTES </earlier_conversation_summary>", at: 1 },
	} as EndpointMessage,
	{ from: "user", content: "NEW QUESTION", files: [textFile] },
];

const flat = (out: unknown) => JSON.stringify(out);

describe("applying a summary", () => {
	it("sends only what follows, the summary first in the first user message", async () => {
		processed.length = 0;
		const out = await prepareMessagesWithFiles(chat(), imageProcessor, true, {});
		expect(out.map((m) => m.role)).toEqual(["system", "user"]);
		expect(flat(out)).not.toContain("OLD QUESTION");
		expect(flat(out)).not.toContain("OLD ANSWER");
		const content = out[1].content as string;
		expect(content.startsWith("<earlier_conversation_summary>")).toBe(true);
		expect(content.indexOf("THE NOTES")).toBeLessThan(content.indexOf("NEW FILE"));
		expect(content.match(/<\/earlier_conversation_summary>/g)).toHaveLength(1);
		expect(content).toContain("NEW QUESTION");
		// The covered message's picture is not processed.
		expect(processed).toEqual([]);
	});

	it("goes into the text part of a message with pictures", async () => {
		const messages = chat();
		messages[3] = { from: "user", content: "LOOK", files: [image("new.png")] };
		const out = await prepareMessagesWithFiles(messages, imageProcessor, true, {
			imageBudget: { bytes: 1_000_000, historyProcessor: imageProcessor },
		});
		const parts = out[1].content as Array<{ type: string; text?: string }>;
		expect(parts[0].text?.startsWith("<earlier_conversation_summary>")).toBe(true);
		expect(parts.map((part) => part.type)).toEqual(["text", "image_url"]);
		expect(processed).not.toContain("old.png");
	});

	it("is the same bytes on the next turn", async () => {
		const first = await prepareMessagesWithFiles(chat(), imageProcessor, false, {
			replayToolHistory: true,
		});
		const later = await prepareMessagesWithFiles(
			[...chat(), { from: "assistant", content: "A2" }, { from: "user", content: "Q3" }],
			imageProcessor,
			false,
			{ replayToolHistory: true }
		);
		expect(flat(later.slice(0, first.length))).toBe(flat(first));
	});

	it("keeps an artifact made in the covered part, with its version, in the tail", async () => {
		const out = await prepareMessagesWithFiles(chat(), imageProcessor, false, {
			artifactHistory: { mode: "tags" },
		});
		const sent = out.at(-1)?.content as string;
		expect(sent).toContain("ARTIFACT BODY");
		expect(sent).toContain('identifier="doc"');
		expect(sent).toContain('version="1"');
	});

	it("sends everything when no user message follows the boundary", async () => {
		const messages = chat().slice(0, 3);
		const out = await prepareMessagesWithFiles(messages, imageProcessor, false, {});
		expect(flat(out)).toContain("OLD QUESTION");
		expect(flat(out)).not.toContain("THE NOTES");
	});
});

describe("a history measured as fitting", () => {
	const turns = (): EndpointMessage[] => [
		{ from: "user", content: "go" },
		{
			from: "assistant",
			content: "done",
			updates: [
				{
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Call,
					uuid: "u",
					call: { name: "web_fetch", parameters: {} },
				},
				{
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Result,
					uuid: "u",
					result: {
						status: ToolResultStatus.Success,
						call: { name: "web_fetch", parameters: {} },
						outputs: [{ text: "r".repeat(30_000) }],
					},
				},
			],
		},
		{ from: "user", content: "again" },
	];

	it("is replayed whole, where the budget would have flattened it", async () => {
		const run = async (historyFits: boolean) => {
			const historyStats = { flattened: false };
			const out = await prepareMessagesWithFiles(turns(), imageProcessor, false, {
				replayToolHistory: true,
				contextLengthTokens: 12_000,
				historyFits,
				historyStats,
			});
			return { replayed: out.some((m) => m.role === "tool"), ...historyStats };
		};
		expect(await run(false)).toEqual({ replayed: false, flattened: true });
		expect(await run(true)).toEqual({ replayed: true, flattened: false });
	});
});
