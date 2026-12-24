import { describe, expect, it } from "vitest";

import { liveReply } from "#lib/utils/apiReply.ts";
import { consumeMessageUpdates, type ConsumeContext } from "#lib/utils/consumeMessageUpdates.ts";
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

async function consume(
	message: Message,
	updates: MessageUpdate[],
	extra: Partial<ConsumeContext> = {}
) {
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
			...extra,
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
			{ type: "stream", token: "", len: 2 },
		]);
	});

	it("leaves text below a card there, and puts only what is longer at the end", async () => {
		const message: Message = {
			id: "a",
			from: "assistant",
			content: "Before. After the card.",
			updates: [
				{ type: MessageUpdateType.Stream, token: "Before. " },
				call,
				{ type: MessageUpdateType.Stream, token: "After the card." },
			],
		};
		await consume(message, [
			{ type: MessageUpdateType.Stream, token: "eee. After the card. More.", replaceFrom: 4 },
		]);
		expect(message.content).toBe("Befoeee. After the card. More.");
		expect(message.updates).toEqual([
			{ type: "stream", token: "", len: 8 },
			call,
			{ type: "stream", token: "", len: 22 },
		]);
	});

	it("is never seen cut and not yet written again", async () => {
		let content = "onetwothree";
		const seen: string[] = [];
		const message = {
			id: "a",
			from: "assistant",
			get content() {
				return content;
			},
			set content(value: string) {
				content = value;
				seen.push(value);
			},
		} as Message;
		await consume(message, [{ type: MessageUpdateType.Stream, token: "THREE", replaceFrom: 6 }], {
			maxUpdateTime: 60_000,
		});
		expect(seen).toEqual(["onetwoTHREE"]);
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

/** An update as the reader of the stream gives it. */
const numbered = (token: string, eventNumber?: number): MessageUpdate => ({
	type: MessageUpdateType.Stream,
	token,
	...(eventNumber === undefined ? {} : { eventNumber }),
});

async function* from(updates: MessageUpdate[]) {
	yield* updates;
}

describe("the number to stop a reply at", () => {
	const drawnBy = async (
		updates: MessageUpdate[] | AsyncGenerator<MessageUpdate>,
		eventNumber?: number
	) => {
		const message: Message = { id: "a", from: "assistant", content: "" };
		const seen: Array<[string, number | undefined]> = [];
		const all = Array.isArray(updates) ? from(updates) : updates;
		await consumeMessageUpdates(all, message, {
			streamingMode: "raw",
			maxUpdateTime: -1,
			isAborted: () => false,
			onAbort: () => {},
			onStreamStart: () => {},
			onTitle: () => {},
			onError: () => {},
			eventNumber,
			onDrawn: (number) => seen.push([message.content, number]),
		});
		return { message, seen };
	};

	it("is that of the last event any of the drawn text is from", async () => {
		const { message, seen } = await drawnBy([numbered("One ", 3), numbered("two.", 4)], 2);
		expect(seen).toEqual([
			["One ", 3],
			["One two.", 4],
		]);
		expect(message.updates).toEqual([{ type: "stream", token: "One two." }]);
		expect(message).not.toHaveProperty("eventNumber");
	});

	it("is not known while drawn text has no number, until one covers it", async () => {
		const { seen } = await drawnBy([
			numbered("One "),
			{ type: MessageUpdateType.Title, title: "T", eventNumber: 5 },
		]);
		expect(seen).toEqual([
			["One ", undefined],
			["One ", 5],
		]);
	});

	it("is that of the event a smoothed word was drawn from in part", async () => {
		const source = from([numbered("alpha be", 7), numbered("ta gamma ", 8)]);
		const smoothed: MessageUpdate[] = [];
		for await (const update of smoothStreamUpdates(source)) smoothed.push(update);
		expect(smoothed).toEqual([
			{ type: "stream", token: "alpha ", eventNumber: 7 },
			{ type: "stream", token: "beta ", eventNumber: 8 },
			{ type: "stream", token: "gamma ", eventNumber: 8 },
		]);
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
			{ update: { type: "stream", token: ", you", eventNumber: 4 }, seq: 4 },
		]);
	});

	it("replaces a part's text rather than adding to it", () => {
		const live = liveReply({ content: "Draft" });
		live.push("partStart", part(0));
		live.push("partDelta", { id: "p0", text: "Draft" });
		live.push("partReset", { from: 0 });
		live.push("partStart", part(0));
		expect(live.push("partDelta", { id: "p0", text: "Done" }, 7)).toEqual([
			{ update: { type: "stream", token: "one", replaceFrom: 1, eventNumber: 7 }, seq: 7 },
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
			{ update: { type: "reasoning", subtype: "stream", token: "see", eventNumber: 3 }, seq: 3 },
		]);
	});

	it("compares a long reply's parts once as they are all given again", () => {
		const text = "word ".repeat(100);
		const content = text.repeat(1000);
		const live = liveReply({ content });
		live.push("partReset", { from: 0 });
		const started = performance.now();
		for (let i = 0; i < 1000; i++) {
			expect(live.push("partStart", part(i))).toEqual([]);
			expect(live.push("partDelta", { id: `p${i}`, text })).toEqual([]);
			expect(live.push("partEnd", { id: `p${i}`, complete: true })).toEqual([]);
		}
		const caughtUp = live.push("partDelta", { id: "p999", text: "more" }, 9);
		// Joining everything at each frame takes far longer than this.
		expect(performance.now() - started).toBeLessThan(300);
		expect(caughtUp.map((u) => u.update)).toEqual([
			{ type: "stream", token: "more", eventNumber: 9 },
		]);
	});

	it("applies an update's replacements as each arrives", () => {
		const live = liveReply({ content: "" });
		const header = { type: "artifact", id: "p0", identifier: "page", operation: "update" };
		const open = '<artifact identifier="page" type="update">';
		live.push("partStart", { index: 0, part: header });
		const first = live.push("partEdit", { id: "p0", edit: { old: "a", new: "b" } }, 1);
		expect(first.map((u) => u.update)).toEqual([
			{ type: "stream", token: `${open}<old_str>a</old_str><new_str>b</new_str>`, eventNumber: 1 },
		]);
		const second = live.push("partEdit", { id: "p0", edit: { old: "c", new: "d" } }, 2);
		expect(second.map((u) => u.update)).toEqual([
			{ type: "stream", token: "<old_str>c</old_str><new_str>d</new_str>", eventNumber: 2 },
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

describe("the end of a stream's replay", () => {
	it("says nothing to the page", () => {
		const live = liveReply({ content: "Hi" });
		expect(live.push("caughtUp", { pad: "" })).toEqual([]);
	});
});
