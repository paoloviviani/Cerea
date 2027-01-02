import { describe, expect, it } from "vitest";
import type { Message } from "#lib/types/Message.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";
import {
	answerText,
	currentTick,
	labelText,
	lastAtOrAbove,
	previewText,
	questionText,
	railTickMessages,
} from "./chatRail.ts";

const msg = (id: string, from: Message["from"], content: string, extra: Partial<Message> = {}) =>
	({ id, from, content, ...extra }) as Message;

describe("railTickMessages", () => {
	it("gives a tick to every message the user wrote, and none to a wake", () => {
		const messages = [
			msg("s", "system", ""),
			msg("a", "user", "typed", { origin: "typed" }),
			msg("b", "assistant", "answer"),
			msg("c", "user", "scheduled", { origin: "schedule" }),
			msg("d", "user", "Cerea's", { origin: "wake" }),
			msg("e", "user", "old"),
			msg("f", "user", "another chat's", { origin: "chat" }),
		];
		expect(railTickMessages(messages).map((m) => m.id)).toEqual(["a", "c", "e"]);
	});
});

describe("previewText", () => {
	it("reduces Markdown to words", () => {
		const text =
			"# Title\n\n- **bold** and *slanted* with `code`\n> [a link](https://x.y) ![alt](i.png)\n\n```py\nrun()\n```\n\n| a | b |\n|---|---|";
		expect(previewText(text)).toBe("Title bold and slanted with code a link alt run() a b");
	});

	it("leaves names and sums as they are", () => {
		expect(previewText("call MPI_Isend with 2 * 3 * 4 ranks")).toBe(
			"call MPI_Isend with 2 * 3 * 4 ranks"
		);
	});

	it("leaves out the think block, also a long or an unclosed one", () => {
		const think = `${THINK_OPEN}${"hm ".repeat(5000)}${THINK_CLOSE}`;
		expect(previewText(`${think}the answer`)).toBe("the answer");
		expect(previewText(`before ${THINK_OPEN}never closed`)).toBe("before");
	});

	it("leaves the names and signs of code alone", () => {
		for (const text of [
			"__init__",
			"src/__init__.py",
			"__init__ and __main__",
			"x ** 2",
			"2**10 + y ** 2",
			"src/**/*.ts",
			"a | b",
		]) {
			expect(previewText(text)).toBe(text);
		}
		expect(previewText("run `__init__` and **`x ** 2`**")).toBe("run __init__ and x ** 2");
		expect(previewText("__very important__, **bold**, ~~gone~~")).toBe(
			"very important, bold, gone"
		);
	});

	it("drops pipes in table rows only", () => {
		expect(previewText("a | b\n--|---\n1 | 2\n\nls | wc")).toBe("a b 1 2 ls | wc");
	});

	it("leaves out the address of a link or picture that the excerpt cuts", () => {
		const picture = `${"word ".repeat(195)}![a plot](data:image/png;base64,${"A".repeat(5000)})`;
		expect(previewText(picture).endsWith("word a plot")).toBe(true);
		const link = `${"word ".repeat(195)}see [the log](https://example.org/${"a".repeat(100)}`;
		expect(previewText(link).endsWith("word see the log")).toBe(true);
	});

	it("keeps an unclosed bracket of a message that is not cut", () => {
		expect(previewText("see x[0](y and more text\nsecond line")).toBe(
			"see x[0](y and more text second line"
		);
	});

	it("is quick on runs of newlines, dashes and pipes", () => {
		const inputs = ["\n", "-", "|", " -", "|-\n", "\n\n-", "**a", "__a ", "[", "](", "`"].map((s) =>
			`x${s.repeat(1000)}`.slice(0, 1000)
		);
		const started = performance.now();
		for (const input of inputs) previewText(`${input}x`);
		expect(performance.now() - started).toBeLessThan(500);
	});

	it("reads only the start of a huge message", () => {
		expect(previewText("word ".repeat(100_000)).length).toBeLessThanOrEqual(1000);
	});
});

describe("questionText", () => {
	it("is what was typed, with its whitespace collapsed", () => {
		const typed = "why is **x ** 2** in `src/__init__.py`?\n\n  [a](b) | c";
		expect(questionText(msg("a", "user", typed))).toBe(
			"why is **x ** 2** in `src/__init__.py`? [a](b) | c"
		);
		expect(questionText(msg("a", "user", "word ".repeat(100_000))).length).toBeLessThanOrEqual(
			1000
		);
	});

	it("shows the file names of a message with only files", () => {
		const message = msg("a", "user", "", {
			files: [
				{ type: "hash", name: "run.log", value: "x", mime: "text/plain" },
				{ type: "hash", name: "plot.png", value: "y", mime: "image/png" },
			],
		});
		expect(questionText(message)).toBe("run.log, plot.png");
	});

	it("is cut for a label", () => {
		expect(labelText("a".repeat(100))).toBe(`${"a".repeat(80)}…`);
		expect(labelText("short")).toBe("short");
	});
});

describe("answerText", () => {
	const messages = [
		msg("q1", "user", "one"),
		msg("a1", "assistant", `${THINK_OPEN}x${THINK_CLOSE}`),
		msg("a2", "assistant", "**first** words"),
		msg("q2", "user", "two"),
		msg("a3", "assistant", ""),
		msg("w", "user", "wake", { origin: "wake" }),
		msg("a4", "assistant", "after the wake"),
	];

	it("is the first answer with words in the turn", () => {
		expect(answerText(messages, "q1")).toBe("first words");
	});

	it("is empty before the answer has words, and stops at a wake", () => {
		expect(answerText(messages, "q2")).toBe("");
	});
});

describe("lastAtOrAbove", () => {
	const tops = [-500, -100, 20, 300, 900];
	it("finds the last one at or above the line", () => {
		expect(lastAtOrAbove(tops.length, (i) => tops[i], 250)).toBe(2);
		expect(lastAtOrAbove(tops.length, (i) => tops[i], 300)).toBe(3);
		expect(lastAtOrAbove(tops.length, (i) => tops[i], 2000)).toBe(4);
		expect(lastAtOrAbove(tops.length, (i) => tops[i], -600)).toBe(-1);
	});

	it("measures only a few", () => {
		let measured = 0;
		lastAtOrAbove(1024, (i) => (measured++, i), 700);
		expect(measured).toBeLessThanOrEqual(11);
	});
});

describe("currentTick", () => {
	const ticks = ["a", "b", "c", "d"];

	it("is the last drawn tick at or above the line", () => {
		expect(currentTick(ticks, ["c", "d"], 1)).toBe(3);
	});

	it("is the earlier, undrawn one when every drawn message is below the line", () => {
		expect(currentTick(ticks, ["c", "d"], -1)).toBe(1);
		expect(currentTick(ticks, ["a", "b"], -1)).toBe(0);
	});

	it("passes over a wake", () => {
		expect(currentTick(ticks, ["b", "wake", "c"], 1)).toBe(1);
	});
});
