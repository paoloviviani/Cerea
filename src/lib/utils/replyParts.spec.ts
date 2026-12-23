import { describe, expect, it } from "vitest";
import { parseUpdatePairs, splitArtifactSegments } from "#lib/utils/artifacts.ts";
import { THINK_CLOSE, THINK_OPEN, thinkBlockWholePattern } from "#lib/utils/thinkTags.ts";
import { ReplyParser } from "./replyParts.ts";

/** The parts as the web interface reads the whole text: think blocks first, then artifacts. */
function wholeText(content: string) {
	const out: unknown[] = [];
	// A blank run between blocks is kept for the text that follows it, so that words stay apart.
	let blank = "";
	const think = (piece: string) => {
		const closed = piece.endsWith(THINK_CLOSE);
		const text = piece.slice(THINK_OPEN.length, closed ? -THINK_CLOSE.length : undefined);
		if (text.trim()) out.push({ kind: "reasoning", text, complete: closed });
	};
	for (const piece of content.split(thinkBlockWholePattern("gi"))) {
		if (piece.toLowerCase().startsWith(THINK_OPEN)) {
			think(piece);
			continue;
		}
		for (const segment of splitArtifactSegments(piece)) {
			if (segment.type === "text") {
				if (segment.content.trim()) {
					out.push({ kind: "text", text: blank + segment.content, complete: true });
					blank = "";
				} else blank += segment.content;
				continue;
			}
			const op = segment.op;
			out.push(
				op.kind === "create"
					? {
							kind: "artifact",
							text: op.content,
							complete: op.closed,
							identifier: op.identifier,
							operation: "create",
							artifactType: op.type,
							title: op.title,
							language: op.language,
						}
					: {
							kind: "artifact",
							text: "",
							complete: op.closed,
							identifier: op.identifier,
							operation: "update",
							title: op.title,
							edits: op.pairs,
						}
			);
		}
	}
	return out;
}

function incremental(pieces: string[]) {
	const parser = new ReplyParser();
	for (const piece of pieces) parser.push(piece);
	parser.finish();
	return parser.parts.map(({ kind, text, complete, ended, artifact }) => {
		expect(ended).toBe(true);
		return { kind, text, complete, ...artifact };
	});
}

const FRAGMENTS = [
	"Hello",
	" ",
	"\n",
	"\r\n",
	"\t",
	"a < b",
	"<",
	"<<",
	">",
	"/",
	"</",
	'"',
	"é 😀",
	THINK_OPEN,
	THINK_CLOSE,
	THINK_OPEN.toUpperCase(),
	"<thi",
	"nk>",
	"</thin",
	'<artifact identifier="a" type="html" title="A">',
	'<<artifact identifier="b" type="code" language="python">',
	'<artifact identifier="a" type="update">',
	"<artifact",
	"<artifacts>",
	' identifier="c"',
	"</artifact>",
	"</ARTIFACT>",
	"</artif",
	"act>",
	"<old_str>x</old_str><new_str>y</new_str>",
	"<<svg>",
	"svg",
	"<p>body</p>",
	"<<<a",
	"<a",
	"<art",
	"<th",
	"<<t",
	"\r",
	"\n  ",
	"  ",
	"<artifact ",
	"<artifact>",
	"-",
	"</a",
	"<old_str>",
	"<<new_str>",
	"</old_str>",
	"</new_str>",
	"`",
	"```",
];

/** A small seeded generator, so a failure can be run again. */
function random(seed: number) {
	return (below: number) => {
		seed = (seed * 48271) % 2147483647;
		return seed % below;
	};
}

function cut(text: string, next: (below: number) => number): string[] {
	const pieces: string[] = [];
	for (let at = 0; at < text.length;) {
		const size = 1 + next(next(3) === 0 ? 20 : 5);
		pieces.push(text.slice(at, at + size));
		at += size;
	}
	return pieces;
}

describe("ReplyParser", () => {
	it("gives what the whole-text parser gives, however the text is cut", () => {
		for (let seed = 1; seed <= 40_000; seed++) {
			const next = random(seed);
			const text = Array.from(
				{ length: 1 + next(12) },
				() => FRAGMENTS[next(FRAGMENTS.length)]
			).join("");
			const expected = wholeText(text);
			for (const pieces of [[text], [...text.split("")], cut(text, next), cut(text, next)]) {
				expect(incremental(pieces), JSON.stringify({ seed, text, pieces })).toEqual(expected);
			}
		}
	});

	it("hides a cut off artifact tag right before a think tag, as the whole text does", () => {
		for (const before of ["<<<a", "<art", "<a<th", "<a<", "<artifact x", "<<<a<<", "x\n</a"]) {
			for (const open of ['<artifact identifier="x">', ""]) {
				const text = `${open}See ${before}${THINK_OPEN}hm${THINK_CLOSE}done`;
				for (const pieces of [[text], text.split("")]) {
					expect(incremental(pieces), JSON.stringify({ text })).toEqual(wholeText(text));
				}
			}
		}
	});

	it("only ever adds to a part it has begun", () => {
		for (let seed = 1; seed <= 3000; seed++) {
			const next = random(seed);
			const text = Array.from(
				{ length: 1 + next(12) },
				() => FRAGMENTS[next(FRAGMENTS.length)]
			).join("");
			const parser = new ReplyParser();
			let before: string[] = [];
			for (const piece of cut(text, next)) {
				parser.push(piece);
				const now = parser.parts.map((part) => part.text);
				before.forEach((old, i) =>
					expect(now[i]?.startsWith(old), JSON.stringify({ seed, text })).toBe(true)
				);
				before = now;
			}
		}
	});

	it("holds back a tag that is still arriving", () => {
		const parser = new ReplyParser();
		parser.push("See <arti");
		expect(parser.parts.map((p) => p.text)).toEqual(["See "]);
		parser.push('fact identifier="x" type="html">\n<p>');
		parser.push("\n</art");
		expect(parser.parts.map((p) => [p.kind, p.text, p.ended])).toEqual([
			["text", "See ", true],
			["artifact", "<p>", false],
		]);
	});

	it("starts a new part after a break, and keeps an artifact whole across one", () => {
		const parser = new ReplyParser();
		parser.push("one");
		parser.break();
		parser.push(' two <artifact identifier="x" type="code">a');
		parser.break();
		parser.push("b</artifact>");
		parser.finish();
		expect(parser.parts.map((p) => p.text)).toEqual(["one", " two ", "ab"]);
	});

	it("ends a think block left open at a break, and reads what follows as text", () => {
		const parser = new ReplyParser();
		parser.push(`${THINK_OPEN}Looking${THINK_CLOSE.slice(0, 4)}`);
		parser.break();
		parser.push(`Found it.${THINK_CLOSE} Done.`);
		parser.finish();
		expect(parser.parts.map((p) => [p.kind, p.text, p.ended && p.complete])).toEqual([
			["reasoning", `Looking${THINK_CLOSE.slice(0, 4)}`, false],
			["text", `Found it.${THINK_CLOSE} Done.`, true],
		]);
	});

	it("does not carry a tag cut off at a break into the text after it", () => {
		const parser = new ReplyParser();
		parser.push("See <artifact");
		parser.break();
		parser.push(" identifier>");
		parser.break();
		parser.push("then <thi");
		parser.break();
		parser.push("nk>.");
		parser.finish();
		expect(parser.parts.map((p) => [p.kind, p.text])).toEqual([
			["text", "See "],
			["text", " identifier>"],
			["text", "then <thi"],
			["text", "nk>."],
		]);
	});

	it("keeps a blank run between parts for the next text", () => {
		const parser = new ReplyParser();
		parser.push("One.");
		parser.reasoning("a");
		parser.push("\n\n");
		parser.reasoning("b");
		parser.push(`${THINK_OPEN}\n${THINK_CLOSE}Two.`);
		parser.finish();
		expect(parser.parts.filter((p) => p.kind === "text").map((p) => p.text)).toEqual([
			"One.",
			"\n\nTwo.",
		]);
	});

	it("gives an update's replacements as each is completed, as the whole text reads them", () => {
		const tags = ["<old_str>", "</old_str>", "<new_str>", "</new_str>", "<<old_str>", "<", "<<"];
		const fragments = [...tags, "a", " ", "\n", "/", "_str>", "old", "é 😀"];
		for (let seed = 1; seed <= 20_000; seed++) {
			const next = random(seed);
			const inner = Array.from(
				{ length: 1 + next(16) },
				() => fragments[next(fragments.length)]
			).join("");
			const parser = new ReplyParser();
			parser.push('<artifact identifier="a" type="update">');
			for (const piece of cut(inner, next)) parser.push(piece);
			const live = [...(parser.parts[0].artifact?.edits ?? [])];
			// A last line break or tag still waiting adds no pair.
			expect(live, JSON.stringify({ seed, inner })).toEqual(parseUpdatePairs(inner));
		}
	});

	it("closes the open part of a cut reply as not complete", () => {
		for (const text of ["half an ans", `${THINK_OPEN}hmm`, '<artifact identifier="x">a']) {
			const parser = new ReplyParser();
			parser.push(text);
			parser.finish(true);
			expect(parser.parts.at(-1)).toMatchObject({ ended: true, complete: false });
		}
	});
});

/** Text made to be expensive for a parser that looks at what it holds more than once. */
const HOSTILE: Array<[string, (size: number) => string]> = [
	["a run of brackets", (n) => "<".repeat(n)],
	["a run of brackets in an artifact", (n) => `<artifact identifier="x">${"<".repeat(n)}`],
	["brackets and letters", (n) => "<a".repeat(n / 2)],
	["an opening tag that never ends", (n) => `<artifact ${'a="b" '.repeat(n / 6)}`],
	["a long attribute name", (n) => `<artifact ${"a".repeat(n)}>x`],
	["an unclosed quote", (n) => `<artifact title="${"a ".repeat(n / 2)}>x`],
	["opening tags without their end", (n) => "<artifact ".repeat(n / 10)],
	["blank space", (n) => " \n".repeat(n / 2)],
	["a line break and blanks", (n) => `<artifact identifier="x">a\n${" ".repeat(n)}`],
	["blank lines in an artifact", (n) => `<artifact identifier="x">${"\n".repeat(n)}`],
	["blank content", (n) => `<artifact identifier="x">${" ".repeat(n)}`],
	["unclosed pairs", (n) => `<artifact type="update">${"<old_str>".repeat(n / 9)}</artifact>`],
	[
		"pairs without their new text",
		(n) => `<artifact type="update">${"<old_str>a</old_str>".repeat(n / 20)}</artifact>`,
	],
	["brackets in an update", (n) => `<artifact type="update">${"<".repeat(n)}</artifact>`],
	["an unclosed think block", (n) => `${THINK_OPEN}${"</".repeat(n / 2)}`],
	["backticks", (n) => "`".repeat(n)],
	["unclosed code fences", (n) => "```\n<".repeat(n / 5)],
];

describe("ReplyParser on hostile text", () => {
	it.each(HOSTILE)("is quick on %s, fed a character at a time", (_, text) => {
		const input = text(200_000);
		const started = performance.now();
		const parser = new ReplyParser();
		for (let i = 0; i < input.length; i++) parser.push(input[i]);
		parser.finish();
		// Linear work is well under a second here; quadratic work takes minutes.
		expect(performance.now() - started).toBeLessThan(3_000);
	});

	it("reads pairs as one pattern over the block did", () => {
		const PAIR =
			/<+old_str>([\s\S]*?)<+\/(?:old|new)_str>\s*<+new_str>([\s\S]*?)<+\/(?:new|old)_str>/g;
		const pieces = [
			"<old_str>",
			"<<new_str>",
			"</old_str>",
			"</new_str>",
			" ",
			"\n",
			"a",
			"<",
			"/",
		];
		for (let seed = 1; seed <= 40_000; seed++) {
			const next = random(seed);
			const text = Array.from({ length: 1 + next(14) }, () => pieces[next(pieces.length)]).join("");
			const expected = [...text.matchAll(PAIR)].map((m) => ({ old: m[1], new: m[2] }));
			expect(parseUpdatePairs(text), JSON.stringify(text)).toEqual(expected);
		}
	});
});
