import { describe, expect, it } from "vitest";
import { splitArtifactSegments } from "#lib/utils/artifacts.ts";
import { THINK_CLOSE, THINK_OPEN, thinkBlockWholePattern } from "#lib/utils/thinkTags.ts";
import { ReplyParser } from "./replyParts.ts";

/** The parts as the web interface reads the whole text: think blocks first, then artifacts. */
function wholeText(content: string) {
	const out: unknown[] = [];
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
					out.push({ kind: "text", text: segment.content, complete: true });
				}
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
	for (let at = 0; at < text.length; ) {
		const size = 1 + next(next(3) === 0 ? 20 : 5);
		pieces.push(text.slice(at, at + size));
		at += size;
	}
	return pieces;
}

describe("ReplyParser", () => {
	it("gives what the whole-text parser gives, however the text is cut", () => {
		for (let seed = 1; seed <= 6000; seed++) {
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

	it("closes the open part of a cut reply as not complete", () => {
		for (const text of ["half an ans", `${THINK_OPEN}hmm`, '<artifact identifier="x">a']) {
			const parser = new ReplyParser();
			parser.push(text);
			parser.finish(true);
			expect(parser.parts.at(-1)).toMatchObject({ ended: true, complete: false });
		}
	});
});
