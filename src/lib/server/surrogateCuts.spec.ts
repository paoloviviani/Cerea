import { describe, expect, it } from "vitest";
import { safeSlice, splitsPair, stripLoneSurrogates } from "#lib/utils/cutText.ts";
import { wellFormedJson } from "#lib/server/wellFormedJson.ts";
import { sanitiseTitle } from "#lib/server/textGeneration/titleSanitize.ts";
import { clampToReplyStop } from "#lib/server/generation/replyStop.ts";
import { clampStoppedContent } from "#lib/server/stopTruncation.ts";
import { buildSnippet } from "#lib/server/contentSearch.ts";
import { normalizeAskUserQuestion } from "#lib/server/askUserQuestion.ts";
import { ReplyBuilder } from "#lib/server/api/v3/serialize/reply.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { sseFrame, sseResponse } from "#lib/server/sse.ts";
import { padded, BUCKET } from "#lib/server/ssePad.ts";
import { wholePairs } from "#lib/server/textGeneration/utils/wholePairs.ts";
import type { MessageUpdate } from "#lib/types/MessageUpdate.ts";

const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const face = "😀";

describe("safeSlice", () => {
	const text = `ab${face}cd`;
	it("never leaves half a pair at either end", () => {
		expect(safeSlice(text, 0, 3)).toBe("ab");
		expect(safeSlice(text, 3)).toBe("cd");
		expect(safeSlice(text, 0, 4)).toBe(`ab${face}`);
		expect(safeSlice(`a${face[0]}`)).toBe("a");
		expect(safeSlice(text, -3)).toBe("cd");
		expect(splitsPair(text, 3)).toBe(true);
		expect(splitsPair(text, 4)).toBe(false);
	});
});

describe("wellFormedJson", () => {
	const bad = `a${face[0]}b${face[1]}`;
	it("writes a half that stands alone as U+FFFD, in keys too", () => {
		const out = wellFormedJson(JSON.stringify({ [bad]: bad, ok: face }));
		expect(JSON.parse(out)).toEqual({ "a\uFFFDb\uFFFD": "a\uFFFDb\uFFFD", ok: face });
		expect(out).not.toContain("\\ud");
	});
	it("leaves written text that only looks like an escape", () => {
		for (const written of ["C:\\udddd\\x", "\\\\ud800", `\\${face[0]}`]) {
			const out = wellFormedJson(JSON.stringify(written));
			expect(JSON.parse(out)).toBe(written.replace(face[0], "\uFFFD"));
		}
	});
	it("agrees with toWellFormed on random text", () => {
		const pieces = ["\\", "\\", "u", "d", "8", "f", "0", face[0], face[1], '"', "\n", "a"];
		let seed = 1;
		const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
		for (let run = 0; run < 3_000; run++) {
			const text = Array.from({ length: next(30) }, () => pieces[next(pieces.length)]).join("");
			const wanted = (text as string & { toWellFormed(): string }).toWellFormed();
			expect(JSON.parse(wellFormedJson(JSON.stringify(text))), JSON.stringify(text)).toBe(wanted);
		}
	});
	it("takes a time in proportion to a run of backslashes", () => {
		// The smaller first: a search that takes the square of the run fails here, not after an hour.
		for (const length of [100_000, 1_000_000]) {
			const slashes = "\\".repeat(length);
			// Runs that lead to no escape, to text that looks like one, and to a real one.
			const json = JSON.stringify([`${slashes}x`, `${slashes}udddd`, `${slashes}${face[0]}`]);
			const from = performance.now();
			const out = wellFormedJson(json);
			// Milliseconds when linear: the bound leaves a busy machine plenty.
			expect(performance.now() - from).toBeLessThan(5_000);
			expect(out === json.replace("\\ud83d", "\uFFFD")).toBe(true);
		}
	}, 120_000);
	it("is what a stream writes when asked, its events still padded", async () => {
		expect(sseFrame({ data: bad, wellFormed: true })).toBe('data: "a\uFFFDb\uFFFD"\n\n');
		const res = sseResponse(
			new AbortController().signal,
			(sse) => sse.send("partDelta", padded({ text: bad })),
			{ lifetimeMs: 1_000, wellFormed: true }
		);
		const data = (await res.text()).split("data: ")[1].trim();
		expect(data).not.toContain("\\ud");
		expect(Buffer.byteLength(data) % BUCKET).toBe(0);
	});
});

describe("stripLoneSurrogates", () => {
	it("drops halves that stand alone, and keeps pairs", () => {
		expect(stripLoneSurrogates(`${face[1]}a${face}${face[0]}`)).toBe(`a${face}`);
	});
});

describe("padding", () => {
	it("is measured as the stream writes the data", () => {
		const data = { text: face[0] };
		for (const wellFormed of [true, false]) {
			const frame = sseFrame({ data: padded(data, { wellFormed }), wellFormed });
			expect(Buffer.byteLength(frame.slice("data: ".length).trim()) % BUCKET).toBe(0);
		}
	});
});

describe("cuts of a user's or a model's text", () => {
	it("in a title", () => {
		// Sixty characters end inside the pair.
		const title = sanitiseTitle(`${"a".repeat(59)}${face}`);
		expect(title).not.toMatch(lone);
	});
	it("at a stop, by the app's and by the web's", () => {
		const content = `ab${face}cd`;
		expect(clampToReplyStop(content, 0, { contentLength: 3 } as never)).toBe("ab");
		expect(
			clampStoppedContent({
				content,
				initialLength: 0,
				generationId: "g",
				marker: { generationId: "g", seenContentLength: 3 },
			})
		).toBe("ab");
	});
	it("in a search snippet, whose spans still fit", () => {
		// Whatever side of a pair the two ends of the snippet fall on.
		for (const [before, after] of [
			[1, 1],
			[1, 2],
			[2, 1],
			[2, 2],
		]) {
			const content = `${face.repeat(200)}${".".repeat(before)}needle${".".repeat(after)}${face.repeat(200)}`;
			const snippet = buildSnippet([{ id: "m", from: "user", content }], "needle");
			expect(snippet?.text).not.toMatch(lone);
			const [[start, end]] = snippet?.spans ?? [];
			expect(snippet?.text.slice(start, end)).toBe("needle");
		}
	});
	it("in the assistant's question", () => {
		const ask = normalizeAskUserQuestion({
			questions: [
				{
					question: `${"q".repeat(298)}${face}?`,
					header: `${"h".repeat(10)}${face}tail`,
					options: [{ label: "a" }, { label: "b" }],
				},
			],
		});
		expect(JSON.stringify(ask)).not.toContain("\\ud");
	});
});

describe("a reply as it is published", () => {
	const token = (text: string) => ({ type: MessageUpdateType.Stream as const, token: text });

	it("holds back half a pair a delta of the model's ended in, and loses nothing", () => {
		const reply = new ReplyBuilder();
		const sent: string[] = [];
		for (const piece of ["Hi ", face[0], `${face[1]}!`]) {
			reply.apply(token(piece), "g");
			for (const frame of reply.frames()) {
				if (frame.event === "partDelta") sent.push(frame.data.text as string);
			}
			expect(reply.parts[0].text).not.toMatch(lone);
		}
		for (const delta of sent) expect(delta).not.toMatch(lone);
		expect(sent.join("")).toBe(`Hi ${face}!`);
	});

	it("parses a replaced answer without breaking a pair where a break stood", () => {
		const reply = new ReplyBuilder();
		reply.apply(token("abc"), "g");
		reply.apply(
			{ type: MessageUpdateType.Plan, uuid: "p", goal: "g", steps: [], version: 1 } as never,
			"g"
		);
		reply.apply(
			{ type: MessageUpdateType.FinalAnswer, text: `ab${face}`, interrupted: false },
			"g"
		);
		reply.finish(false);
		for (const part of reply.parts) expect(part.text).not.toMatch(lone);
		expect(reply.parts.map((part) => part.text).join("")).toContain(face);
	});
});

describe("a model's pieces of text", () => {
	it("are logged with both halves of a pair in one", async () => {
		const pieces = ["Hi ", face[0], `${face[1]} and ${face[0]}`, face[1]];
		async function* model(): AsyncGenerator<MessageUpdate> {
			for (const token of pieces) yield { type: MessageUpdateType.Stream, token };
			yield { type: MessageUpdateType.FinalAnswer, text: pieces.join(""), interrupted: false };
		}
		const logged: string[] = [];
		for await (const event of wholePairs(model())) {
			if (event.type === MessageUpdateType.Stream) logged.push(event.token);
		}
		for (const token of logged) expect(token).not.toMatch(lone);
		expect(logged.join("")).toBe(pieces.join(""));
	});
});
