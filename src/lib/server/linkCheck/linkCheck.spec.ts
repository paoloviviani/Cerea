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
import { checkAnswerLinks, unseenLinksOf } from "./index";
import { answerLinks } from "./answerLinks";
import { keysInText } from "./sources";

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

const unseen = (answer: Message, branch: Message[] = [], given: string[] = [""]) =>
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
		expect(links.sort()).toEqual(
			["a", "auto", "cell", "chip", "www"].map((path) => `https://site.org/${path}`)
		);
	});

	it("need no query when there are none", async () => {
		const read = vi.spyOn(collections.conversations, "findOne");
		expect(await unseen(answerWith("No links, `https://site.org/code`."))).toEqual([]);
		expect(read).not.toHaveBeenCalled();
	});
});

describe("addresses in a text", () => {
	it.each([
		['{"url":"https:\\/\\/site.org\\/a?x=1\\u0026y=2"}', "https://site.org/a?x=1&y=2"],
		['{"text":"see \\"https://site.org/a\\" now"}', "https://site.org/a"],
		['<a href="https://site.org/a?x=1&amp;y=2">', "https://site.org/a?x=1&y=2"],
		["[w](https://wiki.org/a_(b)).", "https://wiki.org/a_(b)"],
		["(see https://wiki.org/a)", "https://wiki.org/a"],
		["**https://site.org/a**, then", "https://site.org/a"],
		["read site.org/a today", "https://site.org/a"],
		["doi: 10.1000/Xy.2.", "https://doi.org/10.1000/xy.2"],
		["arXiv:2101.00001v2", "https://arxiv.org/abs/2101.00001"],
		["arXiv: hep-th/9901001", "https://arxiv.org/abs/hep-th/9901001"],
	])("reads %s", (text, key) => {
		expect(keysInText(text)).toContain(key);
	});

	it("takes long runs of odd characters in its stride", () => {
		const started = Date.now();
		for (const piece of ["a.", "(", "https://a.org/)", "10.1000/(", "%"]) {
			keysInText(piece.repeat(100_000 / piece.length));
		}
		answerLinks("【".repeat(100_000));
		expect(Date.now() - started).toBeLessThan(5_000);
	});
});

describe("what accounts for a link", () => {
	it("nothing: an invented link is returned", async () => {
		expect(await unseen(answerWith(linked), [user("hello")])).toEqual([LINK]);
	});

	it("the user's message, also without https, but not a wake's", async () => {
		const bare = "look at docs.site.org/guide/transfers.";
		expect(await unseen(answerWith(linked), [user(bare)])).toEqual([]);
		expect(await unseen(answerWith(linked), [user(bare, { origin: "wake" })])).toEqual([LINK]);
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

	it("not a failed fetch", async () => {
		const failed = tool("web_fetch", { url: LINK }, { error: `Could not fetch ${LINK}` });
		expect(await unseen(answerWith(linked, failed))).toEqual([LINK]);
	});

	it("not an echo: a code run that prints what it was given", async () => {
		const echo = tool("execute_code", { code: `print("${LINK}")` }, LINK);
		expect(await unseen(answerWith(linked, echo))).toEqual([LINK]);
		// What it did not name itself counts.
		const read = tool("execute_code", { code: "print(open('a').read())" }, LINK);
		expect(await unseen(answerWith(linked, read))).toEqual([]);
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
