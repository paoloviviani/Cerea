/**
 * The linear scanner against the page's own renderer, and hostile text.
 */
import { describe, expect, it } from "vitest";
import { linkKey } from "#lib/utils/linkKey.ts";
import { processBlocksSync } from "#lib/utils/marked.ts";
import { answerLinks } from "./answerLinks";

/** The keys of the links the page draws. */
function drawn(content: string): string[] {
	const html = processBlocksSync(content, [])
		.flatMap((block) => block.tokens)
		.map((token) => (token.type === "text" ? String(token.html) : ""))
		.join("");
	const keys = [...html.matchAll(/<a href="([^"]*)"/g)].map(([, href]) =>
		linkKey(href.replaceAll("&amp;", "&"))
	);
	return [...new Set(keys.filter((key): key is string => key !== null))].sort();
}

const read = (content: string, interrupted?: boolean) => answerLinks(content, interrupted)?.sort();

describe("the links of realistic answers", () => {
	it.each([
		"See [the guide](https://site.org/guide) and [another](<https://site.org/a b>).",
		'[titled](https://site.org/t "Title") [paren](https://wiki.org/A_(b)) (https://site.org/p)',
		"Bare https://site.org/a, https://site.org/b. And https://site.org/c! Or https://site.org/d?",
		"**https://site.org/bold** _https://site.org/em_ ~~https://site.org/gone~~ *https://site.org/i*.",
		"(see https://wiki.org/a_(b)) and https://site.org/x&amp; https://site.org/y&copy;",
		"www.site.org/www and <https://site.org/angle>",
		"- item https://site.org/l1\n  - nested [n](https://site.org/l2)\n1. one https://site.org/l3",
		"| a | b |\n|---|---|\n| [c](https://site.org/c1) | https://site.org/c2 |\n|x|https://site.org/c3|",
		"> quoted https://site.org/q\n\n# Head [h](https://site.org/h)",
		"Ref [r][1].\n[1]: https://site.org/ref",
		"Inline `https://site.org/code` and ``a ` https://site.org/code2`` but https://site.org/out",
		"```\nhttps://site.org/fence\n```\n\n~~~md\n[x](https://site.org/fence2)\n~~~\n\nhttps://site.org/after",
		"![img](https://site.org/i.png) [![badge](https://site.org/b.svg)](https://site.org/target)",
		"[https://site.org/label](https://site.org/dest) and [see https://site.org/in](https://site.org/to)",
		"Chips 【https://site.org/chip】 and 【4†https://site.org/n†L1-L3】 and 【https://site.org/d.】",
		"请看https://site.org/cjk 和（https://site.org/full）",
		"Query https://site.org/s?q=a+b&page=2#frag and [e](https://site.org/y\\_z)",
		"Unclosed ` tick then https://site.org/tick\n\nfinal https://site.org/end",
		"```js\nconst a = 1;\n```\nThen: [z](https://site.org/z).",
	])("agree with the page: %s", (content) => {
		expect(read(content)).toEqual(drawn(content));
	});

	it("give the key a bare link with text glued to it may stand for", () => {
		const cut = (content: string) => {
			const cuts = new Map<string, string>();
			answerLinks(content, false, cuts);
			return [...cuts.values()];
		};
		for (const content of [
			"«https://site.org/x»",
			"“https://site.org/x”",
			"https://site.org/x…",
			"https://site.org/x—and",
			"https://site.org/x’s",
			"https://site.org/x。谢谢",
			"https://site.org/x).”",
			"www.site.org/x这个页面",
		]) {
			expect(cut(content), content).toEqual(["https://site.org/x"]);
		}
		expect(cut("https://site.org。谢谢")).toEqual(["https://site.org"]);
		// Part of the address, or not a bare link.
		for (const content of [
			"https://site.org/wiki/東京",
			"https://site.org/wiki/Zürich",
			"https://site.org/s?q=東京",
			"https://site.org/a_–_b",
			"[a](https://site.org/x…)",
		]) {
			expect(cut(content), content).toEqual([]);
		}
	});

	it("include the target of a reference definition", () => {
		expect(read('Ref [r][1].\n\n[1]: https://site.org/a_(b). "T"')).toEqual([
			"https://site.org/a_(b).",
		]);
	});

	it("leave out what an interrupted answer may have cut in half", () => {
		for (const content of [
			"See https://site.org/whole and https://site.org/ha",
			"See https://site.org/whole and [h](https://site.org/ha",
			"See https://site.org/whole and 【https://site.org/ha",
			"See https://site.org/whole and <https://site.org/ha",
		]) {
			expect(read(content, true)).toEqual(["https://site.org/whole"]);
			expect(read(content)).toHaveLength(2);
		}
		expect(read("[h](https://site.org/a)", true)).toEqual(["https://site.org/a"]);
	});

	it("are not read from an answer too large to read", () => {
		expect(read(`https://site.org/a ${"a".repeat(600_000)}`)).toBeUndefined();
		expect(read(`https://site.org/a ${"<artifact ".repeat(300)}`)).toBeUndefined();
	});
});

describe("hostile text", () => {
	const nested = Array.from({ length: 600 }, (_, i) => `${" ".repeat(i)}- x`).join("\n");

	it.each([
		"*a ",
		"[",
		"`",
		"` `` ",
		"!",
		"(",
		"<",
		"](",
		"](https://",
		"https://",
		"https://a.org/;",
		"&;",
		"【",
		"【https://",
		"```\n",
		"> ",
		"\n  \n",
		"<artifact>",
		nested,
		"<" + "think>",
	])("is read in linear time: %j", (piece) => {
		const text = `https://site.org/a ${piece.repeat(Math.ceil(200_000 / piece.length))}`;
		const started = Date.now();
		read(text);
		read(text, true);
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	const runs = [
		"https://a](x",
		"www.a](x",
		"https://a.org](x",
		"https://a](b)",
		"<https://a",
		"](https://a(",
		"](<https://a",
		"【https://a",
		"https://a](x<https://a【https://a](https://a(www.a](x",
	];
	it.each(runs)("reads each character once: %j", (piece) => {
		const lead = "https://site.org/a ";
		const text = lead + piece.repeat(Math.floor((500_000 - lead.length) / piece.length));
		const started = Date.now();
		expect(read(text)).toContain("https://site.org/a");
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	it("takes many unclosed artifact tags, up to the cap", () => {
		const text = `https://site.org/a ${"<artifact ".repeat(199)}${" ".repeat(400_000)}`;
		const started = Date.now();
		read(text);
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});
