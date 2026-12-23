import { describe, expect, it } from "vitest";

import { liveReply } from "#lib/utils/apiReply.ts";
import { consumeMessageUpdates } from "#lib/utils/consumeMessageUpdates.ts";
import { smoothStreamUpdates } from "#lib/utils/messageUpdates.ts";
import { ReplyParser, writePart, type WritablePart } from "#lib/utils/replyParts.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";

function published(text: string, finish = true): WritablePart[] {
	const parser = new ReplyParser();
	parser.push(text);
	if (finish) parser.finish();
	return parser.parts.map(({ kind, artifact, ended, complete, aside, text }) => ({
		type: kind,
		...artifact,
		text,
		complete: ended && complete,
		...(aside ? { separate: true } : {}),
	}));
}

const write = (parts: WritablePart[]) => parts.map(writePart).join("");

describe("writePart, the inverse of the parser", () => {
	const open = '<artifact identifier="a" type="code" title="T"';
	const texts = [
		"plain <b> text",
		`${THINK_OPEN}why${THINK_CLOSE}because`,
		`${THINK_OPEN}never closed`,
		`${open}>x</artifact>`,
		`${open} language="py">\n\nblank lines\n\n\n</artifact>`,
		`${open}>ends with a bracket <\n</artifact>`,
		`${open}>\r\n  indented\r\n  \r\n</artifact>`,
		'<<artifact id="a" type="text/html">\n<<p>x</p>\n</artifact>',
		`${open}>cut off </art`,
		'<artifact identifier="a" type="update" title="New"><old_str>a</old_str><new_str>b\n</new_str></artifact>',
		'<artifact identifier="a" type="update"><old_str>a</new_str> <new_str>b</old_str>',
		`before ${open}>\nx\n</artifact>\n\nafter`,
		`${open}>x${THINK_OPEN}inside${THINK_CLOSE}y`,
	];

	it.each(texts)("makes what parses back to the same parts: %j", (text) => {
		const parts = published(text);
		expect(published(write(parts))).toEqual(parts);
	});

	it.each(texts)("only appends while the text arrives: %j", (text) => {
		let before = "";
		for (let at = 1; at <= text.length; at++) {
			const written = write(published(text.slice(0, at), false));
			expect(written.startsWith(before), `${before} → ${written}`).toBe(true);
			before = written;
		}
	});

	it("writes nothing for reasoning sent beside the text", () => {
		expect(writePart({ type: "reasoning", text: "why", complete: true, separate: true })).toBe("");
	});
});

async function consume(message: Message, updates: MessageUpdate[]) {
	await consumeMessageUpdates(
		(async function* () {
			yield* updates;
		})(),
		message,
		{
			streamingMode: "raw",
			maxUpdateTime: 0,
			isAborted: () => false,
			onAbort: () => {},
			onStreamStart: () => {},
			onTitle: () => {},
			onError: () => {},
		}
	);
}

const call = { type: MessageUpdateType.Tool, subtype: "call", uuid: "t" } as MessageUpdate;

describe("text replaced by a stream", () => {
	it("cuts the content and the records of its length, and keeps the cards", async () => {
		const message: Message = {
			id: "a",
			from: "assistant",
			content: "onetwothree",
			updates: [
				{ type: MessageUpdateType.Stream, token: "", len: 3 },
				call,
				{ type: MessageUpdateType.Stream, token: "two" },
				{ type: MessageUpdateType.Stream, token: "", len: 5 },
			],
		};
		await consume(message, [{ type: MessageUpdateType.Stream, token: "W", replaceFrom: 4 }]);
		expect(message.content).toBe("onetW");
		expect(message.updates).toEqual([
			{ type: "stream", token: "", len: 3 },
			call,
			{ type: "stream", token: "tW" },
		]);
	});

	it("is applied whole when the stream is smoothed", async () => {
		const seen: MessageUpdate[] = [];
		const source = (async function* (): AsyncGenerator<MessageUpdate> {
			yield { type: MessageUpdateType.Stream, token: "half a wo" };
			yield { type: MessageUpdateType.Stream, token: "new words here", replaceFrom: 2 };
		})();
		for await (const update of smoothStreamUpdates(source)) seen.push(update);
		expect(seen.at(-1)).toEqual({ type: "stream", token: "new words here", replaceFrom: 2 });
	});
});

describe("a reply's stream", () => {
	const part = (index: number, type = "text") => ({ index, part: { type, id: `p${index}` } });

	it("gives nothing again while the parts are given again, then what is new", () => {
		const live = liveReply({ content: "Hello" });
		expect(live.push("partReset", { from: 0 })).toEqual([]);
		expect(live.push("partStart", part(0))).toEqual([]);
		expect(live.push("partDelta", { id: "p0", text: "Hel" })).toEqual([]);
		expect(live.push("partDelta", { id: "p0", text: "lo, you" }, 4)).toEqual([
			{ update: { type: "stream", token: ", you" }, seq: 4 },
		]);
	});

	it("replaces a part's text rather than adding to it", () => {
		const live = liveReply({ content: "Draft" });
		live.push("partStart", part(0));
		live.push("partDelta", { id: "p0", text: "Draft" });
		live.push("partReset", { from: 0 });
		live.push("partStart", part(0));
		expect(live.push("partDelta", { id: "p0", text: "Done" }, 7)).toEqual([
			{ update: { type: "stream", token: "one", replaceFrom: 1 }, seq: 7 },
		]);
	});

	it("cuts text that got shorter only once the parts are all there", () => {
		const live = liveReply({ content: "Kept, not this" });
		live.push("partReset", { from: 0 });
		live.push("partStart", part(0));
		expect(live.push("partDelta", { id: "p0", text: "Kept" })).toEqual([]);
		expect(live.push("end", { status: "stopped" })).toEqual([
			{ update: { type: "stream", token: "", replaceFrom: 4 } },
		]);
	});

	it("says a final answer is the content it has, which merging leaves as it is", async () => {
		const message: Message = { id: "a", from: "assistant", content: "" };
		const live = liveReply(message);
		const updates = [
			...live.push("partStart", part(0)),
			...live.push("partDelta", { id: "p0", text: "All" }, 1),
			...live.push(
				"finalAnswer",
				{ type: "finalAnswer", id: "finalAnswer", afterPart: 1, finalAnswer: {} },
				2
			),
		].map((u) => u.update);
		await consume(message, updates);
		expect(message.content).toBe("All");
	});

	it("gives reasoning sent beside the text apart from it, and only what is new", () => {
		const live = liveReply({ content: "", reasoning: "Let me " });
		const header = { type: "reasoning", id: "r", separate: true };
		expect(live.push("partStart", { index: 0, part: header })).toEqual([]);
		expect(live.push("partDelta", { id: "r", text: "Let me " })).toEqual([]);
		expect(live.push("partDelta", { id: "r", text: "see" }, 3)).toEqual([
			{ update: { type: "reasoning", subtype: "stream", token: "see" }, seq: 3 },
		]);
	});

	it("passes a preview of a call being written, with no number", () => {
		const draft = { toolCallId: "index-0", name: "search", bytes: 12 };
		expect(
			liveReply({ content: "" }).push("draft", {
				type: "toolDraft",
				id: "index-0",
				toolDraft: draft,
			})
		).toEqual([{ update: { type: "toolDraft", ...draft } }]);
	});
});
