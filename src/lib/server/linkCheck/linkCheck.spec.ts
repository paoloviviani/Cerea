/**
 * What accounts for a link in an answer, rule by rule, against a real Mongo.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import type { Message } from "#lib/types/Message.ts";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import { checkAnswerLinks, unseenLinksOf, type LinkCheckInput } from "./index";
import { linkKey } from "#lib/utils/linkKey.ts";
import { answerLinks } from "./answerLinks";
import { find, normalise, probesOf } from "./search";

const conversationId = new ObjectId();
const LINK = "https://docs.site.org/guide/transfers";
const answerWith = (content: string, updates: MessageUpdate[] = []): Message => ({
	id: "answer",
	from: "assistant",
	content,
	updates,
});
const user = (content: string, extra: Partial<Message> = {}): Message => ({
	id: "user",
	from: "user",
	content,
	...extra,
});

let calls = 0;
/** One tool call and its result, as they are stored on a message. */
function tool(
	name: string,
	args: Record<string, unknown>,
	result: string | { error: string },
	{ builtin = true, uuid = `call-${++calls}` } = {}
): MessageUpdate[] {
	return [
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Call,
			uuid,
			call: { name, parameters: {} },
			argumentsRaw: JSON.stringify(args),
			...(builtin ? { builtin: true as const } : {}),
		},
		typeof result === "string"
			? {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Result,
					uuid,
					result: {
						status: ToolResultStatus.Success,
						call: { name, parameters: {} },
						outputs: [{ text: result }],
					},
				}
			: {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid,
					message: result.error,
				},
	];
}

const unseen = (answer: Message, branch: Message[] = [], given: LinkCheckInput["given"] = [""]) =>
	unseenLinksOf({ conversationId, branch, answer, given });
const linked = `See [the guide](${LINK}).`;

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	vi.restoreAllMocks();
	await collections.conversations.deleteMany({ _id: conversationId });
	await collections.subAgentTranscripts.deleteMany({ conversationId });
	await collections.backgroundTasks.deleteMany({ conversationId });
});

describe("the links of an answer", () => {
	it("are those the page draws as links", () => {
		const links = answerLinks(
			[
				`<${"think"}>[a](https://site.org/thought)</${"think"}>`,
				"[inline](https://site.org/a) and https://site.org/auto and www.site.org/www",
				"a chip 【https://site.org/chip】",
				"| t |\n|---|\n| [cell](https://site.org/cell) |",
				"`https://site.org/code` ![img](https://site.org/img.png)",
				"```\n[x](https://site.org/fenced) 【https://site.org/fenced-chip】\n```",
				'<artifact identifier="a" type="markdown" title="t">[x](https://site.org/art)</artifact>',
			].join("\n\n")
		);
		expect(links?.sort()).toEqual(
			["a", "auto", "cell", "chip", "www"].map((path) => `https://site.org/${path}`)
		);
	});

	it("need no query when there are none", async () => {
		const read = vi.spyOn(collections.conversations, "findOne");
		expect(await unseen(answerWith("No links, `https://site.org/code`."))).toEqual([]);
		expect(read).not.toHaveBeenCalled();
	});
});

/** Whether a message of the user that says `text` accounts for the link to `address`. */
const accounts = async (text: string, address: string) =>
	(await unseen(answerWith(`[a](<${address}>)`), [user(text)]))?.length === 0;

describe("a link found in a text", () => {
	const X = "https://site.org/x";
	const Y = "https://site.org/y_z";

	it.each([
		["Foo,https://site.org/x,2020", X],
		["https://site.org/x,https://site.org/b", X],
		["https://site.org/a,https://site.org/x", X],
		["请总结https://site.org/x这个页面", X],
		["（https://site.org/x）", X],
		["“https://site.org/x”", X],
		["«https://site.org/x»", X],
		["&lt;https://site.org/x&gt;", X],
		["&quot;https://site.org/x&quot;", X],
		["https://site.org/x…", X],
		["https://site.org/x—and", X],
		["https://site.org/x\u200b", X],
		["https://site.org/x\u001b[0m", X],
		["\\u001b[32mhttps://site.org/x\\u001b[0m", X],
		["[a](https://site.org/y\\_z)", Y],
		["https://web.archive.org/web/2020/https://site.org/x", X],
		["https:\\/\\/site.org\\/x", X],
		['{"t":"see\\nhttps://site.org/x\\nnow"}', X],
		['{"url":"https:\\/\\/site.org\\/a?x=1\\u0026y=2"}', "https://site.org/a?x=1&y=2"],
		['{"text":"see \\"https://site.org/a\\" now"}', "https://site.org/a"],
		['<a href="https://site.org/a?x=1&amp;y=2">', "https://site.org/a?x=1&y=2"],
		["[w](https://wiki.org/a_(b)).", "https://wiki.org/a_(b)"],
		["(see https://wiki.org/a)", "https://wiki.org/a"],
		["**https://site.org/a**, then", "https://site.org/a"],
		["_https://site.org/a_ and ~~site.org/b~~", "https://site.org/a"],
		["_https://site.org/a_ and ~~site.org/b~~", "https://site.org/b"],
		["read WWW.Site.org/A today", "https://site.org/a"],
		["http://site.org:80/a/?utm_source=x", "https://site.org/a"],
		["https://site.org/a/?id=1", "https://site.org/a?id=1"],
		["https://site.org/a?utm_source=x", "https://site.org/a"],
		["Have you seen site.org/a? Yes.", "https://site.org/a"],
		["g.co/url?q=https%3A%2F%2Fsite.org%2Fa&sa=1", "https://site.org/a"],
		["see https://site.org/caf%C3%A9 now", "https://site.org/café"],
		["see https://site.org/cafe\u0301 now", "https://site.org/café"],
		["https://münchen.de/a", "https://xn--mnchen-3ya.de/a"],
		["read https://site.org/a#part", "https://site.org"],
		["doi: 10.1000/Xy.2.", "https://doi.org/10.1000/xy.2"],
		["https://doi.org/10.1000%2Fxy", "https://doi.org/10.1000/XY"],
		["arXiv:2101.00001v2", "https://arxiv.org/abs/2101.00001"],
		["https://arxiv.org/pdf/2101.00001v2.pdf", "https://arxiv.org/abs/2101.00001"],
		["10.48550/arXiv.2101.00001", "https://arxiv.org/abs/2101.00001"],
		["arXiv: hep-th/9901001", "https://arxiv.org/abs/hep-th/9901001"],
		["https://site.org/a?utm_source=nl&id=42", "https://site.org/a?id=42"],
		["https://site.org/a?id=42&utm_term=a%20b&p=2", "https://site.org/a?id=42&p=2"],
		["https://site.org/a?a=1&&b=2", "https://site.org/a?a=1&b=2"],
		["https://site.org/a/./c/../b", "https://site.org/a/b"],
		["https://site.org/a?x=1&nbsp;", "https://site.org/a?x=1"],
		["https://site.org/a&hellip;", "https://site.org/a"],
		["https://site.org/a?x=1&hellip;more", "https://site.org/a?x=1"],
		["https://site.org/a?x=1&amp;amp;y=2", "https://site.org/a?x=1&y=2"],
		["https://site.org/a?x=1&amp;amp;amp;y=2", "https://site.org/a?x=1&y=2"],
		["git clone https://github.com/org/repo.git", "https://github.com/org/repo"],
		["https://pub.org/doi/10.1000/xy.pdf", "https://doi.org/10.1000/xy"],
		["https://pub.org/content/10.1000/xyv2.full.pdf", "https://doi.org/10.1000/xy"],
		["https://pub.org/articles/10.1000/xy/full", "https://doi.org/10.1000/xy"],
		["https://pub.org/10.1000/xy/abstract", "https://doi.org/10.1000/xy"],
		["https://pub.org/doi/abstract/10.1000/xy?a=1", "https://doi.org/10.1000/xy"],
		["https://pub.org/10.1000/xy/epdf", "https://doi.org/10.1000/xy"],
		["https://pub.org/meta/10.1000/xy/meta", "https://doi.org/10.1000/xy"],
		["https://pub.org/doi10.1000/xy", "https://doi.org/10.1000/xy"],
		["https://arxiv.org/abs/2101.00001?context=cs", "https://arxiv.org/abs/2101.00001"],
		["https://youtu.be/dQw4w9WgXcQ?si=abc", "https://youtube.com/watch?v=dQw4w9WgXcQ"],
		["youtube.com/watch?list=1&v=dQw4w9WgXcQ&t=2", "https://youtu.be/dQw4w9WgXcQ"],
		["_https://site.org/a_ (the guide)", "https://site.org/a"],
	])("accounts: %s", async (text, address) => {
		expect(await accounts(text, address)).toBe(true);
	});

	it.each([
		["https://site.org/abc", "https://site.org/a"],
		["https://site.org/a/b", "https://site.org/a"],
		["https://site.org/a?id=2", "https://site.org/a"],
		["https://site.org/a.html", "https://site.org/a"],
		["https://site.org/a-b", "https://site.org/a"],
		["https://site.org/a_b", "https://site.org/a"],
		["https://site.org/a%zz", "https://site.org/a"],
		["https://site.org/a?id=1&page=2", "https://site.org/a?id=1"],
		["https://other-site.org/a", "https://site.org/a"],
		["https://other-site.org/page", "https://site.org"],
		["https://api.site.org/a", "https://site.org/a"],
		["https://site.org.evil.net/a", "https://site.org"],
		["12101.00001 and 2101.000012", "https://arxiv.org/abs/2101.00001"],
		["doi 10.1000/xy2", "https://doi.org/10.1000/xy"],
		["https://pub.org/10.1000/xy/fulltext", "https://doi.org/10.1000/xy"],
		["https://wiki.org/wiki/Mercury_(planet)", "https://wiki.org/wiki/Mercury"],
		["https://wiki.org/wiki/Paris,_France", "https://wiki.org/wiki/Paris"],
		["https://site.org/a/@user", "https://site.org/a"],
		["https://site.org/a/../b", "https://site.org/a"],
		["https://site.org/a.github", "https://site.org/a"],
		["https://youtu.be/dQw4w9WgXcQx", "https://youtube.com/watch?v=dQw4w9WgXcQ"],
	])("does not account: %s for %s", async (text, address) => {
		expect(await accounts(text, address)).toBe(false);
	});

	it("is not judged when it is too long to search for", async () => {
		const long = `https://site.org/a?sig=${"x".repeat(3_000)}`;
		expect(await unseen(answerWith(`[s](${long}) ${linked}`))).toEqual([LINK]);
	});

	it("may be a bare link's, without the text glued to it", async () => {
		const answer = answerWith("Voir «https://site.org/x» et https://site.org/cjk。谢谢");
		const branch = [user("site.org/x, site.org/cjk")];
		expect(await unseen(answer, branch)).toEqual([]);
		expect(await unseen(answerWith("https://site.org/x"), [answer])).toEqual([]);
		const opened = tool("open", { url: "https://site.org/x" }, "ok", { builtin: false });
		expect(await unseen(answerWith("https://site.org/x…", opened))).toEqual([]);
		expect(
			await unseen(answerWith("https://site.org/wiki/東京"), [user("site.org/wiki/")])
		).toEqual(["https://site.org/wiki/%E6%9D%B1%E4%BA%AC"]);
	});

	it("accounts for itself wherever it is written verbatim", async () => {
		const addresses = [
			"https://site.org",
			"https://site.org/",
			"http://www.Site.org:80/A/B/",
			"https://site.org:8443/a",
			"https://site.org/a/b.html#part-2",
			"https://site.org/a//b",
			"https://site.org/a/./b/../c",
			"https://site.org/a/b/..",
			"https://site.org/a/%2e%2e/b",
			"https://site.org/a?",
			"https://site.org/a?id=1&page=2",
			"https://site.org/a?id=1&&page=2&",
			"https://site.org/a?&id=1",
			"https://site.org/a/?utm_source=nl",
			"https://site.org/a?utm_source=nl&id=42",
			"https://site.org/a?id=42&utm_medium=e-mail&utm_campaign=a+b&page=2",
			"https://site.org/a?utm_term=a%20b&fbclid=Iw-_0&id=42&gclid=x.y",
			"https://site.org/search?q=a+b%26c&hl=en",
			"https://site.org/r?u=https%3A%2F%2Fother.org%2Fa%3Fb%3D1%26utm_source%3Dx",
			"https://site.org/p?k[0]=1&k%5B1%5D=2",
			"https://site.org/wiki/A_(b)",
			"https://site.org/wiki/Paris,_France",
			"https://site.org/caf%C3%A9/%E6%9D%B1",
			"https://site.org/café",
			"https://münchen.de/straße",
			"https://site.org/@user/post-1",
			"https://site.org/~user/_x_",
			"https://github.com/org/repo.git",
			"https://web.archive.org/web/2020/https://site.org/x?utm_source=a&id=1",
			"https://doi.org/10.1002/(SICI)1097-0142(19960101)77:1<102::AID>3.0.CO;2-Y",
			"https://arxiv.org/pdf/2101.00001v2",
			"https://youtu.be/dQw4w9WgXcQ?si=a&t=1",
			"https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1",
		];
		const wraps: ((a: string) => string)[] = [
			(a) => a,
			(a) => `name,${a},2020\nother,https://site.org/z,1`,
			(a) => JSON.stringify({ url: a, n: 1 }),
			(a) => `<a href="${a.replaceAll("&", "&amp;")}">${a.replaceAll("<", "&lt;")}</a>`,
			(a) => `**[title](${a})** and <${a}>.`,
			(a) => `请看${a}这个页面（${a}）。`,
		];
		const missed: string[] = [];
		for (const address of addresses) {
			const { whole } = probesOf(linkKey(address) ?? "");
			for (const wrap of wraps) {
				const text = wrap(address);
				if ((await find(text, whole, async () => {})).size === 0) missed.push(text);
			}
		}
		expect(missed).toEqual([]);
	});

	it("is found across slices of a large text, with pauses between them", async () => {
		const [probe] = probesOf("https://site.org/a").whole;
		let pauses = 0;
		const pace = async () => void (pauses += 1);
		for (const lead of [(1 << 20) - 5, 3 << 20]) {
			const text = `${" ".repeat(lead)}site.org/a`;
			expect(await find(text, [probe], pace)).toContain(probe.key);
		}
		expect(pauses).toBeGreaterThan(5);
	});

	it.each([
		..."\\ % & / %e2%80 %41 &# \\u0 a.org/x ? ?& ?utm_a ?a=1& /. /../ /a/.. &amp; &amp; &(amp; href=".split(
			" "
		),
		"\n ",
		"\u001b[",
		"&amp;amp;",
		"url: ",
		"](",
	])("reads a megabyte of %j in well under a second", (piece) => {
		const text = piece.repeat(Math.ceil((1 << 20) / piece.length));
		const started = Date.now();
		normalise(text);
		expect(Date.now() - started).toBeLessThan(1_000);
	});
});

describe("relative addresses", () => {
	const link = "https://site.org/guide/x";
	const connector = { builtin: false };

	it("count on a page of their site", async () => {
		const snapshot = tool("browser_snapshot", {}, "Page: site.org\n- /url: /guide/x", connector);
		expect(await unseen(answerWith(link, snapshot))).toEqual([]);
		const asked = tool(
			"web_fetch",
			{ url: "https://site.org/" },
			'Title: T\nURL: https://site.org/\n\n<a href="/guide/x">'
		);
		expect(await unseen(answerWith(link, asked))).toEqual([]);
	});

	it("not without the site, nor inside a longer one", async () => {
		const elsewhere = tool("browser_snapshot", {}, "- /url: /guide/x", connector);
		expect(await unseen(answerWith(link, elsewhere))).toEqual([link]);
		const longer = tool("browser_snapshot", {}, "site.org - /url: /guide/xy /a/guide/x", connector);
		expect(await unseen(answerWith(link, longer))).toEqual([link]);
	});

	it("count without a leading slash, resolved from a directory of the page", async () => {
		for (const [target, reference] of [
			["https://news.site.org/item?id=123", "- /url: item?id=123"],
			["https://site.org/docs/guide/transfers.html", '- /url: "guide/transfers.html"'],
			["https://site.org/docs/guide/transfers", "- /url: ../guide/transfers/"],
			["https://site.org/docs/guide/transfers", '<a href="./transfers#top">'],
			["https://site.org/docs/guide/transfers", "see [t](guide/transfers)"],
		]) {
			const page = `Page URL: ${new URL(target).host}/docs/\n${reference}`;
			const snapshot = tool("browser_snapshot", {}, page, connector);
			expect(await unseen(answerWith(target, snapshot)), reference).toEqual([]);
			const elsewhere = tool("browser_snapshot", {}, reference, connector);
			expect(await unseen(answerWith(target, elsewhere))).toEqual([target]);
		}
		const other = tool("browser_snapshot", {}, "site.org - /url: xtransfers", connector);
		expect(await unseen(answerWith(link, other))).toEqual([link]);
		const echo = tool("execute_code", { code: `print('<a href="x">')` }, 'site.org <a href="x">');
		expect(await unseen(answerWith(link, echo))).toEqual([link]);
	});

	it("not echoed by a built-in", async () => {
		const echo = tool("execute_code", { code: 'print("/guide/x")' }, "site.org says /guide/x");
		expect(await unseen(answerWith(link, echo))).toEqual([link]);
	});
});

describe("text wrapped across lines", () => {
	const link = "https://site.org/a/long/path";
	const wrapped = "see https://site.org/a/lo\n  ng/path here";

	it("is joined for documents, attached files and what the prompt was given", async () => {
		for (const name of ["doc_read", "search_knowledge"]) {
			expect(await unseen(answerWith(link, tool(name, {}, wrapped)))).toEqual([]);
		}
		expect(await unseen(answerWith(link), [], [wrapped])).toEqual([]);
		const file = {
			type: "base64" as const,
			name: "a.txt",
			mime: "text/plain",
			value: Buffer.from(wrapped).toString("base64"),
		};
		expect(await unseen(answerWith(link), [user("here", { files: [file] })])).toEqual([]);
	});

	it("is not joined elsewhere", async () => {
		expect(await unseen(answerWith(link, tool("execute_code", {}, wrapped)))).toEqual([link]);
		expect(await unseen(answerWith(link), [user(wrapped)])).toEqual([link]);
	});
});

describe("what accounts for a link", () => {
	it("not a link a stopped answer may hold half of", async () => {
		const stopped = { ...answerWith("See https://site.org/ha"), interrupted: true };
		expect(await unseen(stopped)).toEqual([]);
	});

	it("nothing: an invented link is returned", async () => {
		expect(await unseen(answerWith(linked), [user("hello")])).toEqual([LINK]);
	});

	it("the user's message, also without https, but not a wake's", async () => {
		const bare = "look at docs.site.org/guide/transfers.";
		expect(await unseen(answerWith(linked), [user(bare)])).toEqual([]);
		expect(await unseen(answerWith(linked), [user(bare, { origin: "wake" })])).toEqual([LINK]);
	});

	it("not a task another chat's model wrote", async () => {
		const bare = "look at docs.site.org/guide/transfers.";
		expect(await unseen(answerWith(linked), [user(bare, { origin: "chat" })])).toEqual([LINK]);
	});

	it("what searches returned and pages read", async () => {
		await collections.conversations.insertOne({
			_id: conversationId,
			readableAddresses: [LINK],
		} as never);
		expect(await unseen(answerWith(linked))).toEqual([]);
	});

	it("a connector's result, of this answer or an earlier one", async () => {
		const found = tool("search_docs", { q: "x" }, `found ${LINK}`, { builtin: false });
		expect(await unseen(answerWith(linked, found))).toEqual([]);
		expect(await unseen(answerWith(linked), [answerWith("ok", found)])).toEqual([]);
	});

	it("not a failed fetch, for the address it asked for", async () => {
		for (const builtin of [true, false]) {
			const failed = tool("web_fetch", { url: LINK }, { error: `No ${LINK}` }, { builtin });
			expect(await unseen(answerWith(linked, failed))).toEqual([LINK]);
		}
	});

	it("what a failed call names besides", async () => {
		for (const builtin of [true, false]) {
			const failed = tool(
				"web_fetch",
				{ url: "https://site.org/other" },
				{ error: `403, see ${LINK} to request access` },
				{ builtin }
			);
			expect(await unseen(answerWith(linked, failed))).toEqual([]);
		}
	});

	it("a bare site address the call asked for only as part of a page's", async () => {
		const answer = answerWith("[s](https://site.org)");
		const echo = tool("execute_code", { code: "https://site.org" }, "https://site.org");
		expect(await unseen(answerWith(answer.content, echo))).toEqual(["https://site.org"]);
		const page = tool("execute_code", { code: "https://site.org/p" }, "https://site.org/p");
		expect(await unseen(answerWith(answer.content, page))).toEqual([]);
	});

	it("not an echo: a code run that prints what it was given", async () => {
		const echo = tool("execute_code", { code: `print("${LINK}")` }, LINK);
		expect(await unseen(answerWith(linked, echo))).toEqual([LINK]);
		// What it did not name itself counts.
		const read = tool("execute_code", { code: "print(open('a').read())" }, LINK);
		expect(await unseen(answerWith(linked, read))).toEqual([]);
	});

	it("the user's own answer to a question, though the call named it", async () => {
		const asked = tool("ask_user_question", { q: `${LINK}?` }, `The user typed "${LINK}"`);
		expect(await unseen(answerWith(linked, asked))).toEqual([]);
	});

	it("a connector call, whatever it was given", async () => {
		const open = tool("browser_navigate", { url: LINK }, "opened", { builtin: false });
		expect(await unseen(answerWith(linked, open))).toEqual([]);
		const echo = tool("notes_add", { text: `see ${LINK}` }, `saved: see ${LINK}`, {
			builtin: false,
		});
		expect(await unseen(answerWith(linked, echo))).toEqual([]);
		// An address only inside a text it was given was not opened.
		const note = tool("notes_add", { text: `see ${LINK}` }, "saved", { builtin: false });
		expect(await unseen(answerWith(linked, note))).toEqual([LINK]);
	});

	it("a page that was really read", async () => {
		const read = tool("web_fetch_structured", { url: LINK }, `Title: T\nURL: ${LINK}\n\nbody`);
		expect(await unseen(answerWith(linked, read))).toEqual([]);
		const other = tool("web_fetch", { url: LINK }, `Not read: ${LINK}`);
		expect(await unseen(answerWith(linked, other))).toEqual([LINK]);
	});

	it("a coding agent's answer, whatever it was asked", async () => {
		const agent = tool("agent_read", { note: LINK }, `it opened ${LINK}`);
		expect(await unseen(answerWith(linked, agent))).toEqual([]);
	});

	it("an earlier answer's link, unless that one was marked", async () => {
		expect(await unseen(answerWith(linked), [answerWith(linked)])).toEqual([]);
		expect(await unseen(answerWith(linked), [{ ...answerWith(linked), unseenLinks: [] }])).toEqual(
			[]
		);
		expect(
			await unseen(answerWith(linked), [{ ...answerWith(linked), unseenLinks: [LINK] }])
		).toEqual([LINK]);
	});

	it("the prompt and the attached files", async () => {
		expect(await unseen(answerWith(linked), [], [`Instructions: use ${LINK}`])).toEqual([]);
		const file = {
			type: "base64" as const,
			name: "a.txt",
			mime: "text/plain",
			value: Buffer.from(`read ${LINK}`).toString("base64"),
		};
		expect(await unseen(answerWith(linked), [user("here", { files: [file] })])).toEqual([]);
	});

	it("a DOI or an arXiv id written as text, and a page for its site's address", async () => {
		const answer = answerWith(
			"[d](https://doi.org/10.1000/xy) [a](https://arxiv.org/pdf/2101.00001) [s](https://site.org) [p](https://site.org/none)"
		);
		expect(await unseen(answer, [user("10.1000/XY, arXiv:2101.00001, site.org/page")])).toEqual([
			"https://site.org/none",
		]);
	});

	it("not this Cerea's own pages, which are not judged", async () => {
		const { config } = await import("#lib/server/config.ts");
		vi.spyOn(config, "get").mockImplementation((key) =>
			String(key) === "PUBLIC_ORIGIN" ? "https://chat.site.org" : ""
		);
		expect(await unseen(answerWith("[s](https://chat.site.org/settings)"))).toEqual([]);
	});
});

describe("when the model may have read the address in a picture", () => {
	const file = (mime: string, extra: object = {}) => ({
		type: "hash" as const,
		name: "f",
		mime,
		value: "x",
		...extra,
	});

	it("cannot tell, unless every link is accounted for", async () => {
		const withPicture = [user("here", { files: [file("image/png")] })];
		expect(await unseen(answerWith(linked), withPicture)).toBeUndefined();
		expect(await unseen(answerWith(linked), withPicture, [LINK])).toEqual([]);
		const scanned = [user("here", { files: [file("application/pdf", { pageImages: {} })] })];
		expect(await unseen(answerWith(linked), scanned)).toBeUndefined();
		for (const name of ["view_image", "look_doc"]) {
			expect(await unseen(answerWith(linked, tool(name, {}, "shown")))).toBeUndefined();
			const failed = tool(name, {}, { error: "no" });
			expect(await unseen(answerWith(linked, failed))).toEqual([LINK]);
		}
		const [call, result] = tool("shot", {}, "", { builtin: false });
		(result as unknown as { result: { outputs: object[] } }).result.outputs = [
			{ content: [{ type: "image" }] },
		];
		expect(await unseen(answerWith(linked, [call, result]))).toBeUndefined();
	});
});

describe("a turn with much to read", () => {
	it("takes the tool definitions, and only puts them into text when links remain", async () => {
		const tools = [{ function: { description: `see ${LINK}` } }];
		expect(await unseen(answerWith(linked), [], [tools])).toEqual([]);
		const toJSON = vi.fn(() => "");
		expect(await unseen(answerWith(linked), [user(LINK)], [[{ toJSON }]])).toEqual([]);
		expect(toJSON).not.toHaveBeenCalled();
	});

	it("lets other work run while it searches", async () => {
		let ticks = 0;
		let running = true;
		const tick = () => {
			ticks += 1;
			if (running) setImmediate(tick);
		};
		setImmediate(tick);
		await unseen(answerWith(linked), [], ["word ".repeat(2_000_000)]).catch(() => {});
		running = false;
		expect(ticks).toBeGreaterThan(3);
	});

	it("cannot tell when an earlier answer is too large to read", async () => {
		const large = answerWith(`https://site.org/o ${"a".repeat(600_000)}`);
		expect(await unseen(answerWith(linked), [large])).toBeUndefined();
	});
});

describe("a helper's answer", () => {
	const invented = "https://site.org/invented";
	const content = `[a](${LINK}) [b](${invented})`;
	const delegated = () =>
		tool("delegate", { task: "look" }, `see ${LINK} and ${invented}`, { uuid: "helper" });
	const transcript = (entries: object[], extra: object = {}) =>
		collections.subAgentTranscripts.insertOne({
			_id: new ObjectId(),
			conversationId,
			uuid: "helper",
			entries,
			...extra,
		} as never);
	const searched = {
		kind: "call",
		id: "1",
		tool: "search_docs",
		label: "",
		args: "{}",
		outcome: "ok",
		result: LINK,
	};

	it("does not pass its invented link, and its found one does", async () => {
		await transcript([searched, { kind: "wrote", text: `see ${LINK} and ${invented}` }]);
		expect(await unseen(answerWith(content, delegated()))).toEqual([invented]);
	});

	it("is trusted when the record of what it did is cut or missing", async () => {
		expect(await unseen(answerWith(content, delegated()))).toEqual([]);
		await transcript([searched], { truncated: true });
		expect(await unseen(answerWith(content, delegated()))).toEqual([]);
	});

	it("counts what a helper's failed calls named besides what they asked", async () => {
		await transcript([
			{ ...searched, outcome: "error", args: JSON.stringify({ url: invented }), result: LINK },
			{ ...searched, id: "2", outcome: "error", args: JSON.stringify({ url: LINK }), result: "" },
			{ kind: "wrote", text: invented },
		]);
		expect(await unseen(answerWith(content, delegated()))).toEqual([invented]);
	});

	it("cannot tell when the helper looked at a picture", async () => {
		await transcript([{ ...searched, tool: "view_image", builtin: true, result: "shown" }]);
		expect(await unseen(answerWith(content, delegated()))).toBeUndefined();
	});

	it("counts a background task's tool results, and not what it wrote", async () => {
		const task = new ObjectId();
		await collections.backgroundTasks.insertOne({
			_id: task,
			conversationId,
			builtins: [],
			result: invented,
			thread: [
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{ id: "1", type: "function", function: { name: "search_docs", arguments: "{}" } },
					],
				},
				{ role: "tool", tool_call_id: "1", content: LINK },
				{ role: "assistant", content: `see ${invented}` },
			],
		} as never);
		const read = tool("task_read", { task_id: task.toString() }, `${LINK} ${invented}`);
		expect(await unseen(answerWith(content, read))).toEqual([invented]);
	});
});

describe("checking an answer at the end of its turn", () => {
	const conv = (answer: Message) =>
		({ _id: conversationId, messages: [answer] }) as unknown as Parameters<
			typeof checkAnswerLinks
		>[0];

	it("stores the list, and drops an old one when it cannot tell", async () => {
		const answer = answerWith(linked);
		await checkAnswerLinks(conv(answer), answer, [""]);
		expect(answer.unseenLinks).toEqual([LINK]);
		// The model was not asked in this run.
		await checkAnswerLinks(conv(answer), answer, []);
		expect("unseenLinks" in answer && answer.unseenLinks === undefined).toBe(true);
	});

	it("never fails the turn", async () => {
		vi.spyOn(collections.conversations, "findOne").mockRejectedValue(new Error("down"));
		const answer = { ...answerWith(linked), unseenLinks: ["old"] };
		await expect(checkAnswerLinks(conv(answer), answer, [""])).resolves.toBeUndefined();
		expect(answer.unseenLinks).toBeUndefined();
	});

	it("gives up after its time limit", async () => {
		vi.spyOn(collections.conversations, "findOne").mockReturnValue(new Promise(() => {}) as never);
		const answer = answerWith(linked);
		const started = Date.now();
		await checkAnswerLinks(conv(answer), answer, [""]);
		expect(answer.unseenLinks).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(4_000);
	}, 10_000);
});
