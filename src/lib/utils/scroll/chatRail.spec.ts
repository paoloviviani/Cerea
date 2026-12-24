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

	it("reads only the start of a huge message", () => {
		expect(previewText("word ".repeat(100_000)).length).toBeLessThanOrEqual(1000);
	});
});

describe("questionText", () => {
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
