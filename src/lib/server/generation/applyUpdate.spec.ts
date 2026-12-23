import { describe, expect, it } from "vitest";
import { applyUpdateToMessage, joinStepText } from "./applyUpdate";
import {
	MessageReasoningUpdateType,
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageStreamUpdate,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";

const message = (over: Partial<Message> = {}): Message =>
	({
		id: "m1",
		from: "assistant",
		content: "",
		updates: [],
		createdAt: new Date(0),
		updatedAt: new Date(0),
		...over,
	}) as Message;

const ctx = (m: Message, initialContent = "") => ({
	message: m,
	conv: { title: "New Chat" },
	initialContent,
});

const toolCall: MessageUpdate = {
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Call,
	uuid: "t1",
	call: { name: "hf_jobs", parameters: {} },
};

const stream = (token: string): MessageStreamUpdate => ({
	type: MessageUpdateType.Stream,
	token,
});

describe("applyUpdateToMessage", () => {
	it("drops an empty stream token entirely", () => {
		// Not merely ignored for content: it must reach neither the updates array
		// nor, by the caller's contract, the log or the client.
		const m = message();
		const applied = applyUpdateToMessage({ type: MessageUpdateType.Stream, token: "" }, ctx(m));

		expect(applied.skipped).toBe(true);
		expect(m.updates).toHaveLength(0);
		expect(m.content).toBe("");
	});

	it("accumulates stream tokens and reasoning separately", () => {
		const m = message();
		applyUpdateToMessage({ type: MessageUpdateType.Stream, token: "he" }, ctx(m));
		applyUpdateToMessage({ type: MessageUpdateType.Stream, token: "llo" }, ctx(m));
		applyUpdateToMessage(
			{
				type: MessageUpdateType.Reasoning,
				subtype: MessageReasoningUpdateType.Stream,
				token: "hmm",
			},
			ctx(m)
		);

		expect(m.content).toBe("hello");
		expect(m.reasoning).toBe("hmm");
	});

	it("strips think markers from a title and reports the change", () => {
		const m = message();
		const c = ctx(m);
		const applied = applyUpdateToMessage(
			{ type: MessageUpdateType.Title, title: "<think>Python string reversal</think>" },
			c
		);

		expect(applied.titleChanged).toBe(true);
		expect(c.conv.title).toBe("Python string reversal");
	});

	it("replaces streamed text with the final answer when no tool ran", () => {
		const m = message({ content: "partial" });
		applyUpdateToMessage(
			{ type: MessageUpdateType.FinalAnswer, text: "the answer", interrupted: false },
			ctx(m)
		);

		expect(m.content).toBe("the answer");
	});

	describe("merging a final answer with pre-tool content", () => {
		// Providers stream text, call a tool, then answer with something else. The
		// pre-tool text is the user's, not a draft to be overwritten.
		it("A: keeps what was streamed when the final text repeats it", () => {
			const m = message({ content: "a story", updates: [toolCall] });
			applyUpdateToMessage(
				{ type: MessageUpdateType.FinalAnswer, text: "story", interrupted: false },
				ctx(m)
			);

			expect(m.content).toBe("a story");
		});

		it("B: uses the final text verbatim when it already contains the prefix", () => {
			const m = message({ content: "a story", updates: [toolCall] });
			applyUpdateToMessage(
				{ type: MessageUpdateType.FinalAnswer, text: "a story and more", interrupted: false },
				ctx(m)
			);

			expect(m.content).toBe("a story and more");
		});

		it("C: joins them with a paragraph break otherwise", () => {
			const m = message({ content: "a story", updates: [toolCall] });
			applyUpdateToMessage(
				{ type: MessageUpdateType.FinalAnswer, text: "a caption", interrupted: false },
				ctx(m)
			);

			expect(m.content).toBe("a story\n\na caption");
		});

		it("A: a final round opening with reasoning is not stored twice", () => {
			// Seen live: a reasoning model streams text, calls a tool, then answers
			// with `<think>…</think>answer`. The step break lands right after
			// `</think>`, inside the final text, which used to read as new text.
			const m = message({ content: "" });
			const c = ctx(m);
			applyUpdateToMessage(stream("<think>plan</think>Checking."), c);
			applyUpdateToMessage(toolCall, c);
			applyUpdateToMessage(stream("<think>done"), c);
			applyUpdateToMessage(stream("</think>Answer."), c);
			const streamed = m.content;
			expect(streamed).toContain("</think>\n\nAnswer.");

			applyUpdateToMessage(
				{
					type: MessageUpdateType.FinalAnswer,
					text: "<think>done</think>Answer.",
					interrupted: false,
				},
				c
			);

			expect(m.content).toBe(streamed);
			expect(m.content.match(/Answer\./g)).toHaveLength(1);
		});

		it("A: a trailing newline on the final text still counts as streamed", () => {
			// The reported duplication class: streamed text vs final text
			// differing invisibly (trailing newline, CRLF, NFD accents)
			// must never fall through to the paragraph-break join. A trailing
			// newline the stream never had is dropped, not stored twice.
			const m = message({ content: "Ciao!\n\nFatto, eccola.", updates: [toolCall] });
			applyUpdateToMessage(
				{ type: MessageUpdateType.FinalAnswer, text: "Fatto, eccola.\n", interrupted: false },
				ctx(m, "Ciao!\n\n")
			);

			expect(m.content).toBe("Ciao!\n\nFatto, eccola.");
		});

		it("A: CRLF line endings in the final text still count as streamed", () => {
			const m = message({ content: "Ciao!\n\nFatto, eccola.", updates: [toolCall] });
			applyUpdateToMessage(
				{
					type: MessageUpdateType.FinalAnswer,
					text: "Fatto, eccola.\r\n",
					interrupted: false,
				},
				ctx(m, "Ciao!\n\n")
			);

			expect(m.content).toBe("Ciao!\n\nFatto, eccola.");
		});

		it("A: NFD accents in the streamed text match the NFC final", () => {
			const nfd = "più di una?".normalize("NFD");
			const nfc = "più di una?";
			const m = message({ content: `Intro\n\n${nfd}`, updates: [toolCall] });
			applyUpdateToMessage(
				{ type: MessageUpdateType.FinalAnswer, text: nfc, interrupted: false },
				ctx(m, "Intro\n\n")
			);

			expect(m.content).toBe(`Intro\n\n${nfd}`);
		});

		it("A: leading whitespace on the final text still counts as streamed", () => {
			const m = message({ content: "a story", updates: [toolCall] });
			applyUpdateToMessage(
				{ type: MessageUpdateType.FinalAnswer, text: "\n\nstory", interrupted: false },
				ctx(m, "a ")
			);

			expect(m.content).toBe("a story");
		});

		it("B: trailing whitespace on the streamed prefix still takes the final verbatim", () => {
			const m = message({ content: "a story   ", updates: [toolCall] });
			applyUpdateToMessage(
				{ type: MessageUpdateType.FinalAnswer, text: "a story and more", interrupted: false },
				ctx(m)
			);

			expect(m.content).toBe("a story and more");
		});

		it("does not add a second gap when one is already there", () => {
			const m = message({ content: "a story\n\n", updates: [toolCall] });
			applyUpdateToMessage(
				{ type: MessageUpdateType.FinalAnswer, text: "a caption", interrupted: false },
				ctx(m)
			);

			expect(m.content).toBe("a story\n\na caption");
		});
	});

	it("leaves content from earlier rounds of the same message alone", () => {
		// The case a resumed turn depends on: the message already says something,
		// and this turn's final answer replaces only what this turn produced.
		const m = message({ content: "earlier work. new bit", updates: [toolCall] });
		applyUpdateToMessage(
			{ type: MessageUpdateType.FinalAnswer, text: "conclusion", interrupted: false },
			ctx(m, "earlier work. ")
		);

		expect(m.content).toBe("earlier work. new bit\n\nconclusion");
	});

	it("records the interrupted flag", () => {
		const m = message();
		applyUpdateToMessage(
			{ type: MessageUpdateType.FinalAnswer, text: "cut short", interrupted: true },
			ctx(m)
		);

		expect(m.interrupted).toBe(true);
	});

	it("keeps keepalives out of the updates array", () => {
		const m = message();
		applyUpdateToMessage(
			{ type: MessageUpdateType.Status, status: MessageUpdateStatus.KeepAlive },
			ctx(m)
		);

		expect(m.updates).toHaveLength(0);
	});

	it("takes only the provider from a router metadata update", () => {
		const plain = message();
		applyUpdateToMessage(
			{
				type: MessageUpdateType.RouterMetadata,
				route: "ignored",
				model: "ignored",
				provider: "together",
			},
			ctx(plain)
		);
		expect(plain.routerMetadata).toEqual({ route: "", model: "", provider: "together" });
	});
});

describe("joinStepText", () => {
	it("puts a paragraph break between two non-empty segments", () => {
		expect(joinStepText("play with trails.", "That one's on me.")).toBe(
			"play with trails.\n\nThat one's on me."
		);
	});

	it("adds no break when either segment is empty", () => {
		expect(joinStepText("", "That one's on me.")).toBe("That one's on me.");
		expect(joinStepText("play with trails.", "")).toBe("play with trails.");
		expect(joinStepText("play with trails.", "   ")).toBe("play with trails.   ");
	});

	it("adds no break when the boundary already has one", () => {
		expect(joinStepText("play with trails.\n\n", "That one's on me.")).toBe(
			"play with trails.\n\nThat one's on me."
		);
		expect(joinStepText("play with trails.", "\nThat one's on me.")).toBe(
			"play with trails.\nThat one's on me."
		);
	});

	it("treats pure-reasoning segments as empty", () => {
		// A step that only thought (or a message holding only thought) is not a
		// text segment, so no break is owed on either side of it.
		expect(joinStepText("<think>drafting the artifact</think>", "Here it is.")).toBe(
			"<think>drafting the artifact</think>Here it is."
		);
		expect(joinStepText("play with trails.", "<think>weighing options</think>")).toBe(
			"play with trails.<think>weighing options</think>"
		);
	});
});

describe("streaming a new step after tools", () => {
	it("separates consecutive steps' text, in content and in the forwarded token", () => {
		const m = message();
		applyUpdateToMessage(stream("play with trails."), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		const second = stream("That one's on me.");
		applyUpdateToMessage(second, ctx(m));

		expect(m.content).toBe("play with trails.\n\nThat one's on me.");
		// The break rides on the token itself, so the SSE client, the
		// generation-event writer and the persisted updates all read the same
		// bytes as the export does.
		expect(second.token).toBe("\n\nThat one's on me.");
		const stored = m.updates?.at(-1);
		expect(stored?.type).toBe(MessageUpdateType.Stream);
		if (stored?.type === MessageUpdateType.Stream) expect(stored.token).toBe(second.token);
	});

	it("streams incrementally within a step: later chunks are untouched", () => {
		const m = message();
		applyUpdateToMessage(stream("play with "), ctx(m));
		applyUpdateToMessage(stream("trails."), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		applyUpdateToMessage(stream("That "), ctx(m));
		applyUpdateToMessage(stream("one's on me."), ctx(m));

		expect(m.content).toBe("play with trails.\n\nThat one's on me.");
	});

	it("adds no leading break when the turn had no text before the tools", () => {
		const m = message();
		applyUpdateToMessage(toolCall, ctx(m));
		applyUpdateToMessage(stream("That one's on me."), ctx(m));

		expect(m.content).toBe("That one's on me.");
	});

	it("adds no break when the prior step is reasoning-only", () => {
		const m = message();
		applyUpdateToMessage(stream("<think>drafting the artifact</think>"), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		applyUpdateToMessage(stream("Here it is."), ctx(m));

		expect(m.content).toBe("<think>drafting the artifact</think>Here it is.");
	});

	it("never doubles a break the step already carries", () => {
		const m = message();
		applyUpdateToMessage(stream("play with trails.\n\n"), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		applyUpdateToMessage(stream("That one's on me."), ctx(m));

		expect(m.content).toBe("play with trails.\n\nThat one's on me.");
	});

	it("waits out a step's reasoning streamed token by token, then breaks before its answer", () => {
		const m = message();
		applyUpdateToMessage(stream("play with trails."), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		const tokens = [
			"<think>",
			"The user",
			" wants",
			" a fix",
			"</think>",
			"That one's",
			" on me.",
		].map(stream);
		for (const t of tokens) applyUpdateToMessage(t, ctx(m));

		expect(m.content).toBe(
			"play with trails.<think>The user wants a fix</think>\n\nThat one's on me."
		);
		// Only the answer's first token carries the break; the reasoning is untouched.
		expect(tokens.map((t) => t.token)).toEqual([
			"<think>",
			"The user",
			" wants",
			" a fix",
			"</think>",
			"\n\nThat one's",
			" on me.",
		]);
	});

	it("reads a think tag split across tokens as a tag, not as the answer", () => {
		const m = message();
		applyUpdateToMessage(stream("one."), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		for (const t of ["<thi", "nk>pondering</th", "ink>", "Two."]) {
			applyUpdateToMessage(stream(t), ctx(m));
		}

		expect(m.content).toBe("one.<think>pondering</think>\n\nTwo.");
	});

	it("stays linear over a long reasoning step after a tool", () => {
		const m = message();
		applyUpdateToMessage(stream("one."), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		applyUpdateToMessage(stream("<think>"), ctx(m));
		const started = performance.now();
		for (let i = 0; i < 30_000; i++) applyUpdateToMessage(stream("thinking hard "), ctx(m));
		applyUpdateToMessage(stream("</think>Two."), ctx(m));
		// Rescanning the whole message per token took seconds here; one pass per
		// token is milliseconds.
		expect(performance.now() - started).toBeLessThan(2_000);
		expect(m.content.endsWith("</think>\n\nTwo.")).toBe(true);
	});

	it("breaks once per step, again after the next tool", () => {
		const m = message();
		applyUpdateToMessage(stream("one."), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		applyUpdateToMessage(stream("two"), ctx(m));
		applyUpdateToMessage(stream(" still two."), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		applyUpdateToMessage(stream("three."), ctx(m));

		expect(m.content).toBe("one.\n\ntwo still two.\n\nthree.");
	});

	it("puts the break after the think markup when the step opens with reasoning", () => {
		const m = message();
		applyUpdateToMessage(stream("play with trails.<think>weighing options"), ctx(m));
		applyUpdateToMessage(toolCall, ctx(m));
		applyUpdateToMessage(stream("</think>That one's on me."), ctx(m));

		expect(m.content).toBe("play with trails.<think>weighing options</think>\n\nThat one's on me.");
	});
});

describe("artifact drafts", () => {
	const draft = (content: string): MessageUpdate => ({
		type: MessageUpdateType.ArtifactDraft,
		toolCallId: "call_a",
		identifier: "demo",
		content,
	});

	it("keeps only the latest draft per call, and drops it once a call's result lands", () => {
		const m = message();
		applyUpdateToMessage(draft("<p>he"), ctx(m));
		applyUpdateToMessage(draft("<p>hello"), ctx(m));
		expect(m.updates?.filter((u) => u.type === MessageUpdateType.ArtifactDraft)).toHaveLength(1);
		expect(m.content).toBe("");

		applyUpdateToMessage(
			{
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Result,
				uuid: "u1",
				result: { status: "success", call: { name: "artifact", parameters: {} }, outputs: [] },
			} as unknown as MessageUpdate,
			ctx(m)
		);
		expect(m.updates?.some((u) => u.type === MessageUpdateType.ArtifactDraft)).toBe(false);
	});
});

describe("tool-call progress (ToolDraft)", () => {
	const progress = (bytes: number): MessageUpdate => ({
		type: MessageUpdateType.ToolDraft,
		toolCallId: "index-0",
		name: "write_file",
		bytes,
	});

	it("keeps the latest progress per call, never touches the content, and drops it when the call is announced", () => {
		const m = message();
		applyUpdateToMessage(progress(100), ctx(m));
		applyUpdateToMessage(progress(5000), ctx(m));
		const kept = m.updates?.filter((u) => u.type === MessageUpdateType.ToolDraft) ?? [];
		expect(kept).toHaveLength(1);
		expect(kept[0]).toMatchObject({ bytes: 5000 });
		expect(m.content).toBe("");

		applyUpdateToMessage(
			{
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Call,
				uuid: "u1",
				call: { name: "write_file", parameters: {} },
			} as unknown as MessageUpdate,
			ctx(m)
		);
		expect(m.updates?.some((u) => u.type === MessageUpdateType.ToolDraft)).toBe(false);
	});
});

describe("sub-agent updates", () => {
	const state = (
		uuid: string,
		steps: number,
		status: "running" | "done" = "running"
	): MessageUpdate => ({
		type: MessageUpdateType.SubAgent,
		uuid,
		title: "Compare",
		model: "m",
		status,
		steps: Array.from({ length: steps }, (_, i) => ({
			tool: "web_search",
			label: `search ${i}`,
			outcome: "ok" as const,
		})),
	});

	it("stores one record per sub-agent, each state replacing the last", () => {
		const m = message();
		applyUpdateToMessage(state("a", 0), ctx(m));
		applyUpdateToMessage(state("b", 0), ctx(m));
		applyUpdateToMessage(state("a", 3), ctx(m));
		applyUpdateToMessage(state("a", 5, "done"), ctx(m));

		const stored = (m.updates ?? []).filter((u) => u.type === MessageUpdateType.SubAgent);
		expect(stored).toHaveLength(2);
		expect(stored[0]).toMatchObject({ uuid: "a", status: "done" });
		expect((stored[0] as { steps: unknown[] }).steps).toHaveLength(5);
		expect(stored[1]).toMatchObject({ uuid: "b" });
	});

	it("leaves the answer text alone", () => {
		const m = message();
		applyUpdateToMessage(state("a", 1), ctx(m));
		expect(m.content).toBe("");
	});
});

describe("file updates (a browser download)", () => {
	it("lists the file on the message, carrying a privacy withholding with it", () => {
		const m = message();
		applyUpdateToMessage(
			{ type: MessageUpdateType.File, name: "a.pdf", sha: "s1", mime: "application/pdf" },
			ctx(m)
		);
		applyUpdateToMessage(
			{
				type: MessageUpdateType.File,
				name: "b.pdf",
				sha: "s2",
				mime: "application/pdf",
				withheld: { rule: "no-health-data", pipeline: "strict" },
			},
			ctx(m)
		);
		expect(m.files).toEqual([
			{ type: "hash", name: "a.pdf", value: "s1", mime: "application/pdf" },
			{
				type: "hash",
				name: "b.pdf",
				value: "s2",
				mime: "application/pdf",
				withheld: { rule: "no-health-data", pipeline: "strict" },
			},
		]);
	});
});

describe("browse updates", () => {
	const state = (
		uuid: string,
		steps: number,
		status: "running" | "waiting" | "done"
	): MessageUpdate => ({
		type: MessageUpdateType.Browse,
		uuid,
		goal: "find it",
		model: "m",
		status,
		steps: Array.from({ length: steps }, (_, i) => ({
			id: i + 1,
			action: `Click ${i}`,
			state: "ok" as const,
		})),
	});

	it("stores one record per browse call, each state replacing the last, apart from a sub-agent with the same uuid", () => {
		const m = message();
		applyUpdateToMessage(state("a", 1, "running"), ctx(m));
		applyUpdateToMessage(state("b", 0, "running"), ctx(m));
		applyUpdateToMessage(state("a", 2, "waiting"), ctx(m));
		applyUpdateToMessage(state("a", 4, "done"), ctx(m));
		applyUpdateToMessage(
			{
				type: MessageUpdateType.SubAgent,
				uuid: "a",
				title: "t",
				model: "m",
				status: "done",
				steps: [],
			},
			ctx(m)
		);

		const stored = (m.updates ?? []).filter((u) => u.type === MessageUpdateType.Browse);
		expect(stored).toHaveLength(2);
		expect(stored[0]).toMatchObject({ uuid: "a", status: "done" });
		expect((stored[0] as { steps: unknown[] }).steps).toHaveLength(4);
		expect((m.updates ?? []).filter((u) => u.type === MessageUpdateType.SubAgent)).toHaveLength(1);
	});

	it("leaves the answer text alone", () => {
		const m = message();
		applyUpdateToMessage(state("a", 1, "running"), ctx(m));
		expect(m.content).toBe("");
	});
});

describe("applyUpdateToMessage turn stats", () => {
	const stats = {
		model: "Test",
		inputTokens: 3,
		redaction: { applied: true, blocked: false, entities: [] },
	};

	it("keeps the latest stats on the message, not in the replay log", () => {
		const m = message();
		const applied = applyUpdateToMessage({ type: MessageUpdateType.TurnStats, stats }, ctx(m));
		applyUpdateToMessage(
			{ type: MessageUpdateType.TurnStats, stats: { ...stats, inputTokens: 9 } },
			ctx(m)
		);
		expect(applied.skipped).toBe(false);
		expect(m.stats?.inputTokens).toBe(9);
		expect(m.updates).toHaveLength(0);
	});
});

describe("compaction updates", () => {
	it("keeps one, the latest, where the first one was", () => {
		const m = message();
		applyUpdateToMessage({ type: MessageUpdateType.Compaction, status: "running" }, ctx(m));
		applyUpdateToMessage({ type: MessageUpdateType.Stream, token: "hi" }, ctx(m));
		applyUpdateToMessage(
			{ type: MessageUpdateType.Compaction, status: "done", summary: "s" },
			ctx(m)
		);
		expect(m.updates).toEqual([
			{ type: MessageUpdateType.Compaction, status: "done", summary: "s" },
			{ type: MessageUpdateType.Stream, token: "hi" },
		]);
		expect(m.content).toBe("hi");
	});
});
