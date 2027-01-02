/**
 * Which links of an answer nothing in the chat accounts for: not the user, not a search, a page or a
 * connector, not an earlier answer, not the prompt or a file. Decided from what is stored, with no
 * model call and no request. When it cannot tell, a link is not marked. See docs/dev/link-check.md.
 */
import { notTheUsers } from "#lib/utils/messageOrigin.ts";
import type { ObjectId } from "mongodb";
import { appConfig } from "#lib/server/appConfig.ts";
import { ASK_USER_QUESTION_TOOL_NAME } from "#lib/server/askUserQuestion.ts";
import { collections } from "#lib/server/database.ts";
import { downloadFile } from "#lib/server/files/downloadFile.ts";
import { logger } from "#lib/server/logger.ts";
import type { GivenText } from "#lib/server/textGeneration/types.ts";
import { buildEntries } from "#lib/server/subAgentTranscripts/entries.ts";
import {
	COMPACTED_NOTE,
	COMPACTED_RESULT_END,
	TRUNCATED_MARK,
} from "#lib/server/subAgentTranscripts/notes.ts";
import { BUILTIN_TOOL_NAMES } from "#lib/server/textGeneration/untrusted.ts";
import { isTextFile } from "#lib/server/textGeneration/utils/largeContent.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { TranscriptEntry } from "#lib/types/SubAgentTranscript.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import { linkKey } from "#lib/utils/linkKey.ts";
import { buildSubtree } from "#lib/utils/tree/buildSubtree.ts";
import { requestedAddress } from "#lib/utils/webAddress.ts";
import { answerLinks } from "./answerLinks.ts";
import { find, probesOf, relativeReferences, resolves, stringsIn } from "./search.ts";

const TIME_LIMIT_MS = 2_000;
const PAUSE_AFTER_MS = 10;
/** Links of one answer that are judged; the rest are not marked. */
const MAX_LINKS = 200;

/** Their results are a model's words: what the helper's own tools returned counts instead. */
const HELPER_TOOLS = new Set([
	"delegate",
	"research",
	"task_start",
	"task_send",
	"task_read",
	"task_cancel",
	"tasks",
	"helpers",
]);
const PAGE_TOOLS = new Set(["web_fetch", "web_fetch_structured"]);
/** Their text may wrap an address across lines. */
const DOCUMENT_TOOLS = new Set([
	"doc_read",
	"doc_outline",
	"doc_extract",
	"search_knowledge",
	"search_past_chats",
]);
/** They show the model a picture, which may hold an address. */
const PICTURE_TOOLS = new Set(["view_image", "look_doc"]);
/** How a page that was really read begins (a note may come before it). */
const PAGE_HEADER = /^(?:[^\n]*\n)?Title: [^\n]*\nURL: /;

interface ToolRun {
	tool: string;
	builtin: boolean;
	args: unknown;
	/** The strings of the result, or the error. */
	result: string[];
	failed?: boolean;
}

interface HelperCall extends ToolRun {
	uuid: string;
}

export interface LinkCheckInput {
	conversationId: ObjectId;
	/** The messages above the answer. */
	branch: Message[];
	answer: Message;
	/**
	 * What the turn's prompt held beyond the messages: instructions, notes, retrieved passages. A
	 * list is the tool definitions, held by reference and put into text only if links remain.
	 */
	given: GivenText[];
}

function parsedArgs(raw: string | undefined): unknown {
	try {
		return raw ? JSON.parse(raw) : undefined;
	} catch {
		return raw;
	}
}

/** What is left to account for. A page of a site also accounts for the bare address of the site. */
class Remaining {
	readonly links: Map<string, ReturnType<typeof probesOf>>;
	/** Something the model read cannot be searched: a picture, an answer too large to read. */
	unsure = false;
	/** By the other key a link may stand for (`answerLinks`' `cuts`), the links it accounts for. */
	private readonly aliases = new Map<string, string[]>();
	constructor(
		links: string[],
		cuts: Map<string, string>,
		readonly pace: () => Promise<void>
	) {
		this.links = new Map();
		for (const key of links) {
			const probes = probesOf(key);
			// Too long to search for: not judged.
			if (probes.whole.length === 0) continue;
			const cut = cuts.get(key);
			if (cut) {
				const other = probesOf(cut);
				for (const part of ["whole", "hosts", "paths"] as const) {
					probes[part].push(...other[part].map((probe) => ({ ...probe, key })));
				}
				const same = this.aliases.get(cut);
				if (same) same.push(key);
				else this.aliases.set(cut, [key]);
			}
			this.links.set(key, probes);
		}
	}
	get none() {
		return this.links.size === 0;
	}
	accept(key: string) {
		this.links.delete(key);
		this.links.delete(`https://${new URL(key).host}`);
		for (const link of this.aliases.get(key) ?? []) this.links.delete(link);
	}
	private probes(part: "whole" | "hosts" | "paths") {
		return [...this.links.values()].flatMap((probes) => probes[part]);
	}
	async text(text: string, options?: { wrapped?: boolean }) {
		if (this.none) return;
		for (const key of await find(text, this.probes("whole"), this.pace, options)) this.accept(key);
	}

	/**
	 * What a tool call accounts for. A built-in's result does not count for an address the call
	 * itself named: a code run that prints an invented address has not found it. Nor does the error
	 * of a failed call. A connector call that worked is excepted, as opening the address is its point,
	 * and so is a page that was really read.
	 */
	async run(run: ToolRun) {
		if (this.none) return;
		await this.pace();
		const result = run.result.join("\n");
		const args = stringsIn(run.args).join("\n");
		const options = { wrapped: run.builtin && DOCUMENT_TOOLS.has(run.tool) };
		const found = await find(result, this.probes("whole"), this.pace, options);
		// Cerea cannot see what a coding agent or the old browser opened, and an answer to
		// `ask_user_question` is the user's own words: what they name is no echo.
		const trusted =
			run.builtin &&
			(run.tool.startsWith("agent_") ||
				run.tool === "browse" ||
				run.tool === ASK_USER_QUESTION_TOOL_NAME);
		const echoes = run.failed || (run.builtin && !trusted);
		// A relative address, on a page of the same site.
		const relative = this.probes("paths");
		const paths = await find(result, relative, this.pace);
		if (relative.length) {
			const references = await relativeReferences(result, this.pace);
			if (echoes && references.size) {
				for (const named of await relativeReferences(args, this.pace)) references.delete(named);
			}
			for (const probe of relative) {
				if (references.size && resolves(probe.needle, references)) paths.add(probe.key);
			}
		}
		if (paths.size) {
			const hosts = this.probes("hosts").filter((probe) => paths.has(probe.key));
			for (const key of await find(`${result}\n${args}`, hosts, this.pace)) found.add(key);
		}
		if (echoes) {
			// The very address, not another page of the site.
			const asked = [
				...this.probes("whole").map((probe) => ({ ...probe, anyPage: false })),
				...this.probes("paths"),
			];
			for (const key of await find(args, asked, this.pace)) found.delete(key);
		}
		for (const key of found) this.accept(key);
		if (run.failed) return;
		// What was opened counts, whether or not the result repeats it.
		const opened = !run.builtin
			? stringsIn(run.args)
			: PAGE_TOOLS.has(run.tool) && run.result.some((text) => PAGE_HEADER.test(text))
				? stringsIn((run.args as { url?: unknown } | undefined)?.url)
				: [];
		for (const value of opened) {
			const address = /\s/.test(value.trim()) ? null : requestedAddress(value);
			const key = address && linkKey(address);
			if (key) this.accept(key);
		}
	}
}

const holdsPicture = (outputs: Record<string, unknown>[]) =>
	outputs.some(
		(output) =>
			Array.isArray(output.content) &&
			output.content.some((block) => (block as { type?: unknown } | null)?.type === "image")
	);

/** The tool results stored on a message; helpers' calls are set aside. */
async function acceptMessageResults(remaining: Remaining, message: Message, helpers: HelperCall[]) {
	const calls = new Map<string, { tool: string; builtin: boolean; args: unknown }>();
	for (const update of message.updates ?? []) {
		if (update.type !== MessageUpdateType.Tool) continue;
		if (update.subtype === MessageToolUpdateType.Call) {
			calls.set(update.uuid, {
				tool: update.call.name,
				builtin: update.builtin === true,
				args: parsedArgs(update.argumentsRaw) ?? update.call.parameters,
			});
			continue;
		}
		const call = calls.get(update.uuid);
		let result: string[];
		let failed = false;
		if (update.subtype === MessageToolUpdateType.Error) {
			result = [update.message];
			failed = true;
		} else if (update.subtype !== MessageToolUpdateType.Result) {
			continue;
		} else if (update.result.status === ToolResultStatus.Success) {
			result = stringsIn(update.result.outputs);
			if ((call && PICTURE_TOOLS.has(call.tool)) || holdsPicture(update.result.outputs)) {
				remaining.unsure = true;
			}
		} else {
			result = [update.result.message];
			failed = true;
		}
		// The call was dropped from a very long record: what it was asked is unknown.
		if (!call) {
			if (!failed) await remaining.text(result.join("\n"));
		} else if (!failed && call.builtin && HELPER_TOOLS.has(call.tool)) {
			helpers.push({ ...call, uuid: update.uuid, result });
		} else {
			await remaining.run({ ...call, result, failed });
		}
	}
}

const COMPACTED = COMPACTED_NOTE.slice(1, -1);

/** A helper's own tool results. False when some of the record is missing. */
async function acceptEntries(remaining: Remaining, entries: TranscriptEntry[]): Promise<boolean> {
	let whole = true;
	for (const entry of entries) {
		if (entry.dropped) whole = false;
		if (entry.kind !== "call") {
			if (entry.text.includes(COMPACTED)) whole = false;
			continue;
		}
		const result = entry.result ?? "";
		if (result.includes(TRUNCATED_MARK) || COMPACTED_RESULT_END.test(result)) whole = false;
		if (entry.outcome === "pending") continue;
		if (entry.outcome === "ok" && PICTURE_TOOLS.has(entry.tool)) remaining.unsure = true;
		await remaining.run({
			tool: entry.tool,
			builtin: entry.builtin === true,
			args: parsedArgs(entry.args),
			result: [result],
			failed: entry.outcome !== "ok",
		});
	}
	return whole;
}

async function acceptHelpers(
	remaining: Remaining,
	conversationId: ObjectId,
	calls: HelperCall[]
): Promise<void> {
	const [transcripts, tasks] = await Promise.all([
		collections.subAgentTranscripts
			.find(
				{ conversationId },
				{ projection: { uuid: 1, entries: 1, truncated: 1 }, maxTimeMS: TIME_LIMIT_MS }
			)
			.toArray(),
		collections.backgroundTasks
			.find(
				{ conversationId },
				{
					projection: { thread: 1, builtins: 1, movedFrom: 1, result: 1 },
					maxTimeMS: TIME_LIMIT_MS,
				}
			)
			.toArray(),
	]);
	// By call uuid for a sub-agent, by task id for a background task: whether the record is whole.
	const whole = new Map<string, boolean>();
	const note = (id: string, complete: boolean) =>
		whole.set(id, complete && whole.get(id) !== false);
	for (const transcript of transcripts) {
		const complete = await acceptEntries(remaining, transcript.entries);
		note(transcript.uuid, complete && !transcript.truncated);
	}
	for (const task of tasks) {
		const entries = buildEntries(task.thread, new Set(task.builtins ?? BUILTIN_TOOL_NAMES));
		const complete = await acceptEntries(remaining, entries);
		note(task._id.toString(), complete);
		if (task.movedFrom) note(task.movedFrom, complete);
		// The turn its end started reads the result without a call for it.
		if (!complete && task.result) await remaining.text(task.result);
	}
	for (const call of calls) {
		const args = (call.args ?? {}) as { background?: unknown; task_id?: unknown };
		const record =
			call.tool === "delegate" || call.tool === "research"
				? args.background === true
					? undefined
					: call.uuid
				: call.tool === "task_read"
					? String(args.task_id)
					: undefined;
		if (record !== undefined && !whole.get(record)) await remaining.text(call.result.join("\n"));
	}
}

/** The text of the files the user attached, as the model was given it. */
async function acceptAttachments(
	remaining: Remaining,
	conversationId: ObjectId,
	messages: Message[]
) {
	for (const message of messages) {
		if (message.from !== "user") continue;
		for (const file of message.files ?? []) {
			const stored = file.extracted?.value ?? (isTextFile(file) ? file.value : undefined);
			if (remaining.none || file.withheld || stored === undefined) continue;
			await remaining.pace();
			const base64 =
				!file.extracted && file.type === "base64"
					? stored
					: (await downloadFile(stored, conversationId)).value;
			await remaining.text(Buffer.from(base64, "base64").toString("utf-8"), { wrapped: true });
		}
	}
}

/** A picture the user attached, or the page images of a scanned PDF. */
const attachedPicture = (messages: Message[]) =>
	messages.some(
		(message) =>
			message.from === "user" &&
			message.files?.some(
				(file) => !file.withheld && (file.mime.startsWith("image/") || file.pageImages)
			)
	);

function ownHost(): string | undefined {
	const key = appConfig.PUBLIC_ORIGIN ? linkKey(appConfig.PUBLIC_ORIGIN) : null;
	return key ? new URL(key).host : undefined;
}

async function check(
	{ conversationId, branch, answer, given }: LinkCheckInput,
	pace: () => Promise<void>
): Promise<string[] | undefined> {
	const cuts = new Map<string, string>();
	const links = answerLinks(answer.content, answer.interrupted, cuts);
	if (!links) return undefined;
	const own = ownHost();
	const remaining = new Remaining(
		links.filter((key) => new URL(key).host !== own).slice(0, MAX_LINKS),
		cuts,
		pace
	);
	if (remaining.none) return [];

	// `wake` and `chat` messages are written from what models wrote.
	for (const message of branch) {
		if (message.from === "user" && !notTheUsers(message.origin)) {
			await remaining.text(message.content);
		}
		if (message.from === "system") await remaining.text(message.content);
	}

	if (!remaining.none) {
		// Read here and not through `readableAddressesOf`, which answers a failure with nothing.
		const row = await collections.conversations.findOne(
			{ _id: conversationId },
			{ projection: { readableAddresses: 1 }, maxTimeMS: TIME_LIMIT_MS }
		);
		await remaining.text((row?.readableAddresses ?? []).join("\n"));
	}

	const helpers: HelperCall[] = [];
	for (const message of [...branch, answer]) {
		if (!remaining.none) await acceptMessageResults(remaining, message, helpers);
	}
	if (!remaining.none) await acceptHelpers(remaining, conversationId, helpers);

	for (const message of branch) {
		if (remaining.none || message.from !== "assistant") continue;
		await remaining.pace();
		const glued = new Map<string, string>();
		const earlier = answerLinks(message.content, message.interrupted, glued);
		if (!earlier) remaining.unsure = true;
		const unseen = new Set(message.unseenLinks);
		for (const key of earlier ?? []) {
			if (unseen.has(key)) continue;
			remaining.accept(key);
			const cut = glued.get(key);
			if (cut) remaining.accept(cut);
		}
	}

	for (const text of given) {
		if (remaining.none) break;
		await remaining.text(typeof text === "string" ? text : JSON.stringify(text), {
			wrapped: typeof text === "string",
		});
	}
	await acceptAttachments(remaining, conversationId, branch);

	if (!remaining.none && (remaining.unsure || attachedPicture(branch))) return undefined;
	return [...remaining.links.keys()];
}

/**
 * The `linkKey`s in the answer that nothing accounts for, or `undefined` when that cannot be told.
 * Throws when it cannot finish.
 */
export async function unseenLinksOf(input: LinkCheckInput): Promise<string[] | undefined> {
	const deadline = Date.now() + TIME_LIMIT_MS;
	const inTime = () => {
		if (Date.now() > deadline) throw new Error("link check took too long");
	};
	// Long searches let other requests run.
	let paused = Date.now();
	const pace = async () => {
		inTime();
		if (Date.now() - paused < PAUSE_AFTER_MS) return;
		await new Promise((resolve) => setImmediate(resolve));
		paused = Date.now();
		inTime();
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			check(input, pace),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error("link check took too long")), TIME_LIMIT_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Sets `unseenLinks` on an answer as its turn ends. `given` is empty when the model was not asked in
 * this run: what it was given is then unknown, and nothing is marked. Never throws.
 */
export async function checkAnswerLinks(
	conv: Conversation,
	answer: Message,
	given: GivenText[]
): Promise<void> {
	// Held as `undefined` when unknown: the save then removes what an earlier run stored.
	answer.unseenLinks = undefined;
	if (given.length === 0) return;
	try {
		answer.unseenLinks = await unseenLinksOf({
			conversationId: conv._id,
			branch: buildSubtree(conv, answer.id).filter((message) => message.id !== answer.id),
			answer,
			given,
		});
	} catch (err) {
		logger.warn({ err: String(err), conversationId: conv._id.toString() }, "link_check_failed");
	}
}
