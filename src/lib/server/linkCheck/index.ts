/**
 * Which links of an answer nothing in the chat accounts for: not the user, not a search, a page or a
 * connector, not an earlier answer, not the prompt or a file. Decided from what is stored, with no
 * model call and no request. When it cannot tell, a link is not marked. See docs/dev/link-check.md.
 */
import type { ObjectId } from "mongodb";
import { appConfig } from "#lib/server/appConfig.ts";
import { collections } from "#lib/server/database.ts";
import { downloadFile } from "#lib/server/files/downloadFile.ts";
import { logger } from "#lib/server/logger.ts";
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
import { keysInText, stringsIn } from "./sources.ts";

const TIME_LIMIT_MS = 2_000;
const MAX_UNSEEN = 200;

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
/** How a page that was really read begins (a note may come before it). */
const PAGE_HEADER = /^(?:[^\n]*\n)?Title: [^\n]*\nURL: /;

interface ToolRun {
	tool: string;
	builtin: boolean;
	args: unknown;
	/** The strings of a successful result. */
	result: string[];
}

interface HelperCall extends ToolRun {
	uuid: string;
}

export interface LinkCheckInput {
	conversationId: ObjectId;
	/** The messages above the answer. */
	branch: Message[];
	answer: Message;
	/** What the turn's prompt held beyond the messages: instructions, notes, retrieved passages. */
	given: string[];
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
	readonly keys: Set<string>;
	constructor(links: string[]) {
		this.keys = new Set(links);
	}
	get none() {
		return this.keys.size === 0;
	}
	accept(key: string) {
		this.keys.delete(key);
		this.keys.delete(`https://${new URL(key).host}`);
	}
	text(text: string) {
		if (!this.none) for (const key of keysInText(text)) this.accept(key);
	}
}

/**
 * A built-in's result accounts for the addresses in it, except those the call itself named: a code
 * run that prints an invented address has not found it. A connector call is excepted, as opening the
 * address is its point, and so is a page that was really read.
 */
function acceptRun(remaining: Remaining, run: ToolRun) {
	const found = new Set<string>();
	for (const text of run.result) for (const key of keysInText(text)) found.add(key);
	// Cerea cannot see what a coding agent or the old browser opened.
	const trusted = run.builtin && (run.tool.startsWith("agent_") || run.tool === "browse");
	if (run.builtin && !trusted) {
		for (const text of stringsIn(run.args)) {
			for (const key of keysInText(text)) found.delete(key);
		}
	}
	// What was opened counts, whether or not the result repeats it.
	const opened = !run.builtin
		? stringsIn(run.args)
		: PAGE_TOOLS.has(run.tool) && run.result.some((text) => PAGE_HEADER.test(text))
			? stringsIn((run.args as { url?: unknown } | undefined)?.url)
			: [];
	for (const value of opened) {
		const address = /\s/.test(value.trim()) ? null : requestedAddress(value);
		const key = address && linkKey(address);
		if (key) found.add(key);
	}
	for (const key of found) remaining.accept(key);
}

/** The tool results stored on a message; helpers' calls are set aside. */
function acceptMessageResults(remaining: Remaining, message: Message, helpers: HelperCall[]) {
	const calls = new Map<string, { tool: string; builtin: boolean; args: unknown }>();
	for (const update of message.updates ?? []) {
		if (update.type !== MessageUpdateType.Tool) continue;
		if (update.subtype === MessageToolUpdateType.Call) {
			calls.set(update.uuid, {
				tool: update.call.name,
				builtin: update.builtin === true,
				args: parsedArgs(update.argumentsRaw) ?? update.call.parameters,
			});
		} else if (
			update.subtype === MessageToolUpdateType.Result &&
			update.result.status === ToolResultStatus.Success
		) {
			const result = stringsIn(update.result.outputs);
			const call = calls.get(update.uuid);
			// The call was dropped from a very long record: what it was asked is unknown.
			if (!call) result.forEach((text) => remaining.text(text));
			else if (call.builtin && HELPER_TOOLS.has(call.tool)) {
				helpers.push({ ...call, uuid: update.uuid, result });
			} else if (!remaining.none) acceptRun(remaining, { ...call, result });
		}
	}
}

const COMPACTED = COMPACTED_NOTE.slice(1, -1);

/** A helper's own tool results. False when some of the record is missing. */
function acceptEntries(remaining: Remaining, entries: TranscriptEntry[]): boolean {
	let whole = true;
	for (const entry of entries) {
		if (entry.dropped) whole = false;
		if (entry.kind !== "call") {
			if (entry.text.includes(COMPACTED)) whole = false;
			continue;
		}
		const result = entry.result ?? "";
		if (result.includes(TRUNCATED_MARK) || COMPACTED_RESULT_END.test(result)) whole = false;
		if (entry.outcome !== "ok") continue;
		acceptRun(remaining, {
			tool: entry.tool,
			builtin: entry.builtin === true,
			args: parsedArgs(entry.args),
			result: [result],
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
		const complete = acceptEntries(remaining, transcript.entries);
		note(transcript.uuid, complete && !transcript.truncated);
	}
	for (const task of tasks) {
		const entries = buildEntries(task.thread, new Set(task.builtins ?? BUILTIN_TOOL_NAMES));
		const complete = acceptEntries(remaining, entries);
		note(task._id.toString(), complete);
		if (task.movedFrom) note(task.movedFrom, complete);
		// The turn its end started reads the result without a call for it.
		if (!complete && task.result) remaining.text(task.result);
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
		if (record !== undefined && !whole.get(record)) {
			for (const text of call.result) remaining.text(text);
		}
	}
}

/** The text of the files the user attached, as the model was given it. */
async function acceptAttachments(
	remaining: Remaining,
	conversationId: ObjectId,
	messages: Message[],
	inTime: () => void
) {
	for (const message of messages) {
		if (message.from !== "user") continue;
		for (const file of message.files ?? []) {
			const stored = file.extracted?.value ?? (isTextFile(file) ? file.value : undefined);
			if (remaining.none || file.withheld || stored === undefined) continue;
			inTime();
			const base64 =
				!file.extracted && file.type === "base64"
					? stored
					: (await downloadFile(stored, conversationId)).value;
			remaining.text(Buffer.from(base64, "base64").toString("utf-8"));
		}
	}
}

function ownHost(): string | undefined {
	const key = appConfig.PUBLIC_ORIGIN ? linkKey(appConfig.PUBLIC_ORIGIN) : null;
	return key ? new URL(key).host : undefined;
}

async function check(
	{ conversationId, branch, answer, given }: LinkCheckInput,
	inTime: () => void
): Promise<string[]> {
	const own = ownHost();
	const remaining = new Remaining(
		answerLinks(answer.content).filter((key) => new URL(key).host !== own)
	);
	if (remaining.none) return [];

	// `wake` messages are written by the server from what models wrote.
	for (const message of branch) {
		if (message.from === "user" && message.origin !== "wake") remaining.text(message.content);
		if (message.from === "system") remaining.text(message.content);
	}

	if (!remaining.none) {
		// Read here and not through `readableAddressesOf`, which answers a failure with nothing.
		const row = await collections.conversations.findOne(
			{ _id: conversationId },
			{ projection: { readableAddresses: 1 }, maxTimeMS: TIME_LIMIT_MS }
		);
		for (const address of row?.readableAddresses ?? []) remaining.text(address);
	}

	const helpers: HelperCall[] = [];
	for (const message of [...branch, answer]) {
		inTime();
		if (!remaining.none) acceptMessageResults(remaining, message, helpers);
	}
	if (!remaining.none) await acceptHelpers(remaining, conversationId, helpers);

	for (const message of branch) {
		if (remaining.none || message.from !== "assistant") continue;
		inTime();
		const unseen = new Set(message.unseenLinks);
		for (const key of answerLinks(message.content)) if (!unseen.has(key)) remaining.accept(key);
	}

	for (const text of given) {
		inTime();
		remaining.text(text);
	}
	await acceptAttachments(remaining, conversationId, branch, inTime);

	return [...remaining.keys].slice(0, MAX_UNSEEN);
}

/** The `linkKey`s in the answer that nothing accounts for. Throws when it cannot finish. */
export async function unseenLinksOf(input: LinkCheckInput): Promise<string[]> {
	const deadline = Date.now() + TIME_LIMIT_MS;
	const inTime = () => {
		if (Date.now() > deadline) throw new Error("link check took too long");
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			check(input, inTime),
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
	given: string[]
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
