/**
 * A sub-agent's thread as the side pane reads it, for a foreground sub-agent's transcript and for
 * a background task alike. Pure: the thread in, entries out, every text redacted and clipped.
 */

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { APPROVAL_REFUSAL_PREFIX } from "#lib/server/approval/decide.ts";
import { describeCall } from "#lib/server/textGeneration/builtinTools/describeCall.ts";
import {
	redactKeyTail,
	redactSecrets,
} from "#lib/server/textGeneration/builtinTools/nestedAgentCallLog.ts";
import { stripLoneSurrogates } from "#lib/server/textGeneration/utils/loneSurrogates.ts";
import { UNTRUSTED_PICTURE_INTRO_START } from "#lib/server/textGeneration/untrusted.ts";
import type { TranscriptEntry, TranscriptOutcome } from "#lib/types/SubAgentTranscript.ts";
import {
	CALL_LIMIT_PREFIX,
	COMPACTED_NOTE,
	COMPACTED_RESULT_END,
	MOVED_NOTE,
	TRUNCATED_MARK,
} from "./notes";

/** All the text of one transcript, in characters: far below what a database row can hold. */
export const TRANSCRIPT_MAX_CHARS = 1_000_000;
const TEXT_MAX = 100_000;
const ARGS_MAX = 12_000;
/** The loop already cuts a tool's result to about this much. */
const RESULT_MAX = 20_000;
const MAX_ENTRIES = 2_000;

const ANSI_COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const ERROR_PREFIX = "Error: ";
/** How the loop words a call the person said no to (`declineCall` in `nestedAgent.ts`). */
const DECLINED_PREFIX = "The person declined to run ";

/** How much goes at each side of a cut when no line ends nearer to it. */
const CUT_EDGE = 2_000;

/**
 * A tool result the loop had already cut (`makeTruncator`, `compactThread`) can hold half a
 * secret at the cut, which no pattern recognises, and the model's own thread stays as it is. So
 * what is kept loses the line at each side of the cut, and each side is redacted by itself.
 */
function cleanResult(text: string, max: number): string {
	const compacted = COMPACTED_RESULT_END.exec(text);
	if (!compacted) return cleanTruncated(text, max);
	return `${cleanTruncated(upTo(text.slice(0, compacted.index)), max)}${compacted[0]}`;
}

const upTo = (head: string) =>
	head.slice(0, Math.max(head.lastIndexOf("\n"), head.length - CUT_EDGE, 0));

function cleanTruncated(text: string, max: number): string {
	const from = (tail: string) => {
		const line = tail.indexOf("\n");
		return tail.slice(line >= 0 && line < CUT_EDGE ? line + 1 : CUT_EDGE);
	};
	const middle = text.indexOf(TRUNCATED_MARK);
	if (middle < 0) return cleanText(text, max);
	const head = cleanText(upTo(text.slice(0, middle)), max);
	// A key whose BEGIN line was in the part cut away.
	const rest = from(text.slice(middle + TRUNCATED_MARK.length));
	const tail = cleanText(redactKeyTail(rest), max);
	// Ordinary text can hold the mark too, so the two sides share one cap.
	return clip(`${head}${TRUNCATED_MARK}${tail}`, max);
}

/** Cut on whole characters. Only for text already redacted. */
const clip = (text: string, max: number): string =>
	stripLoneSurrogates(text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * Redacted before it is cut to `max` here, so that this cut cannot split a secret. A result that
 * arrives already cut goes through `cleanResult`.
 */
export function cleanText(text: string, max = TEXT_MAX): string {
	// Terminal colour codes (a tool's error often carries them) would show as boxes.
	return clip(redactSecrets(text.replace(ANSI_COLOURS, "")), max);
}

const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part.text === "string" ? (part.text as string) : ""))
		.filter(Boolean)
		.join("\n");
};

const isNote = (text: string): boolean =>
	text.startsWith("[SYSTEM:") ||
	text === MOVED_NOTE ||
	text === COMPACTED_NOTE ||
	text.startsWith(UNTRUSTED_PICTURE_INTRO_START);

const noteText = (text: string): string =>
	text.replace(/^\[(?:SYSTEM:\s*)?/, "").replace(/\]$/, "");

/** What a tool message says about its call. */
export function readResult(
	tool: string,
	content: string
): { outcome: TranscriptOutcome; result: string } {
	// A tool outside the sub-agent's allowlist is answered without the error prefix.
	if (
		content.startsWith(`Tool '${tool}' not available for `) ||
		content.startsWith(CALL_LIMIT_PREFIX)
	) {
		return { outcome: "refused", result: content };
	}
	if (!content.startsWith(ERROR_PREFIX)) return { outcome: "ok", result: content };
	const reason = content.slice(ERROR_PREFIX.length);
	const refused = reason.startsWith(APPROVAL_REFUSAL_PREFIX) || reason.startsWith(DECLINED_PREFIX);
	return { outcome: refused ? "refused" : "error", result: reason };
}

const prettyArgs = (raw: string): string => {
	try {
		return JSON.stringify(JSON.parse(raw), null, 2);
	} catch {
		return raw;
	}
};

export function buildEntries(
	thread: ChatCompletionMessageParam[],
	/** The names that were Cerea's own tools in this run: a connector never offers one of them. */
	builtins: ReadonlySet<string> = new Set()
): TranscriptEntry[] {
	const out: TranscriptEntry[] = [];
	// Calls still waiting for their result, by id. Some providers reuse ids between rounds, so a
	// result always answers the latest call of its id.
	const open = new Map<string, Extract<TranscriptEntry, { kind: "call" }>>();
	for (const message of thread) {
		if (message.role === "tool") {
			const call = open.get(message.tool_call_id);
			if (!call) continue;
			const { outcome, result } = readResult(call.tool, textOf(message.content));
			call.outcome = outcome;
			call.result = cleanResult(result, RESULT_MAX);
			open.delete(message.tool_call_id);
			continue;
		}
		const text = textOf(message.content).trim();
		if (message.role === "user") {
			if (!text) continue;
			out.push(
				isNote(text)
					? { kind: "note", text: cleanText(noteText(text)) }
					: { kind: "asked", text: cleanText(text) }
			);
		} else if (message.role === "assistant") {
			if (text) out.push({ kind: "wrote", text: cleanText(text) });
			for (const call of message.tool_calls ?? []) {
				if (call.type !== "function") continue;
				const { name, arguments: args } = call.function;
				const entry: Extract<TranscriptEntry, { kind: "call" }> = {
					kind: "call",
					id: call.id,
					tool: name,
					...(builtins.has(name) ? { builtin: true as const } : {}),
					label: cleanText(describeCall(name, args).label, 200),
					args: cleanText(prettyArgs(args), ARGS_MAX),
					outcome: "pending",
				};
				open.set(call.id, entry);
				out.push(entry);
			}
		}
	}
	return out;
}

const sizeOf = (entry: TranscriptEntry): number =>
	entry.kind === "call"
		? entry.label.length + entry.args.length + (entry.result?.length ?? 0)
		: entry.text.length;

/**
 * Keep a transcript under its cap: the oldest results' text goes first, then the oldest
 * arguments, then the oldest written text, each entry marked. The entries themselves stay, so
 * the list still shows every step.
 */
export function capEntries(
	entries: TranscriptEntry[],
	max = TRANSCRIPT_MAX_CHARS
): { entries: TranscriptEntry[]; truncated: boolean } {
	let truncated = false;
	let list = entries;
	if (list.length > MAX_ENTRIES) {
		// The brief stays; then the latest.
		list = [list[0], ...list.slice(-(MAX_ENTRIES - 1))];
		truncated = true;
	}
	let total = list.reduce((sum, entry) => sum + sizeOf(entry), 0);
	if (total <= max) return { entries: list, truncated };
	const out = [...list];
	const cut = (strip: (entry: TranscriptEntry) => TranscriptEntry | undefined) => {
		for (let i = 0; i < out.length && total > max; i += 1) {
			const next = strip(out[i]);
			if (!next) continue;
			total -= sizeOf(out[i]) - sizeOf(next);
			out[i] = next;
			truncated = true;
		}
	};
	cut((e) => (e.kind === "call" && e.result ? { ...e, result: "", dropped: true } : undefined));
	cut((e) => (e.kind === "call" && e.args ? { ...e, args: "", dropped: true } : undefined));
	// The last entry (the answer, or why there is none) is what the run came to: it stays.
	const last = out.at(-1);
	cut((e) =>
		e.kind !== "call" && e.text && e !== last ? { ...e, text: "", dropped: true } : undefined
	);
	return { entries: out, truncated };
}
