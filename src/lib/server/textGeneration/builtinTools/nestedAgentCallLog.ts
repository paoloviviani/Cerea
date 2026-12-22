import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { NestedAgentCall } from "#lib/types/NestedAgentCall.ts";

const ARGUMENTS_MAX = 600;
const ERROR_MAX = 600;

/**
 * Sandbox commands carry live credentials. Ordered so the longest context wins:
 * a quoted value is consumed whole before the bare-token pattern can nibble at
 * its first word, and a flag takes its argument with it.
 *
 * Not a proof of absence — a denylist over free-form shell never is — which is
 * also why arguments are truncated and outputs are never stored at all.
 */
const QUOTED_OR_BARE = `(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;}]+)`;
const SECRET_WORD = `(?:token|secret(?:[_-]?(?:access[_-]?)?key(?:[_-]?base)?)?|password|passwd|passphrase|(?:api|access|private)[_-]?key|credential)s?`;

const PEM_LABEL = `[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----`;
const PEM_EDGE = new RegExp(`-----(BEGIN|END) ${PEM_LABEL}`, "g");
const PEM_END = new RegExp(`-----END ${PEM_LABEL}`);
/** Further apart than this, a BEGIN and an END may be two mentions rather than one key. */
const PEM_MAX = 20_000;
/** How far after a BEGIN its first full line is looked for, and what one looks like whatever its prefix. */
const PEM_LOOK = 1_000;
const PEM_LINE = /[A-Za-z0-9+/]{40}/;
/** After a BEGIN with no full line near it: headers, and the piece of a first line that was cut. */
const PEM_PIECE =
	/(?:\s*(?:Proc-Type|DEK-Info|Version|Comment)\b[^\r\n\\]*)*(?:[ \t\r]*\n\s*[A-Za-z0-9+/=]*|(?:\\r)?\\n[A-Za-z0-9+/=]*)?/y;

/**
 * Private keys in PEM form. A BEGIN with key lines after it takes everything to the next END or, in
 * a text that was cut, to its end: the lines can carry any prefix (`grep -n`, a diff, a log). One
 * that is only mentioned, as in code that checks for it, takes no more than itself. Linear.
 */
function redactPemKeys(text: string): string {
	const edges = [...text.matchAll(PEM_EDGE)];
	// Where the next END after each edge closes, from the last edge back.
	const closes: number[] = new Array(edges.length);
	let close = -1;
	for (let i = edges.length - 1; i >= 0; i -= 1) {
		closes[i] = close;
		if (edges[i][1] === "END") close = edges[i].index + edges[i][0].length;
	}
	let out = "";
	let kept = 0;
	edges.forEach((edge, i) => {
		if (edge[1] !== "BEGIN" || edge.index < kept) return;
		const after = edge.index + edge[0].length;
		const near = closes[i] >= 0 && closes[i] - edge.index <= PEM_MAX;
		let end: number;
		if (near || PEM_LINE.test(text.slice(after, after + PEM_LOOK))) {
			end = closes[i] >= 0 ? closes[i] : text.length;
		} else {
			PEM_PIECE.lastIndex = after;
			PEM_PIECE.exec(text);
			end = PEM_PIECE.lastIndex;
		}
		out += `${text.slice(kept, edge.index)}<redacted>`;
		kept = end;
	});
	return out + text.slice(kept);
}

/** The second half of a text cut in two: a key that began in the first half ends at its END. */
export function redactKeyTail(text: string): string {
	const end = PEM_END.exec(text);
	if (!end || text.slice(0, end.index).includes("-----BEGIN ")) return text;
	return `<redacted>${text.slice(end.index + end[0].length)}`;
}

/**
 * A count of tokens ("max_tokens": 4096) is not a secret. The whole match must be that one count: a
 * match can also hold a real secret before it (`api_key=…&max_tokens=100`).
 */
const TOKEN_COUNT =
	/^\s*-{0,2}["']?([\w-]*)tokens\\?["']?(?:\s*[:=]\s*|\s+)["']?\d{1,12}["')\]\\.]*$/i;
const SECRET_TOKENS = /access|api|auth(?!or)|secret|refresh|session|bearer/i;
const isTokenCount = (found: string): boolean => {
	const name = TOKEN_COUNT.exec(found)?.[1];
	return name !== undefined && !SECRET_TOKENS.test(name);
};

const SECRET_PATTERNS: RegExp[] = [
	// KEY="value with spaces", KEY='...', KEY=bare
	new RegExp(`\\b[A-Za-z_][A-Za-z0-9_]*${SECRET_WORD}\\s*[:=]\\s*${QUOTED_OR_BARE}`, "gi"),
	// --password hunter2, --api-key=abc, -p secret
	new RegExp(`(^|\\s)--?[A-Za-z0-9-]*${SECRET_WORD}[=\\s]+${QUOTED_OR_BARE}`, "gi"),
	// "password": "…" and password: … in JSON or prose
	new RegExp(`("|')?${SECRET_WORD}\\1?\\s*[:=]\\s*${QUOTED_OR_BARE}`, "gi"),
	// DB_PASS=… ; only after an underscore and with no space, so "pass: 3 tests" and "bypass" stay.
	// A test's outcome (`tests_pass=true`) stays.
	/\b(?!\w*(?:test|check)s?_pass=(?:true|false|ok|yes|no|\d{1,6})(?:[\s,;}]|$))[A-Za-z0-9_]*_(?:PASS|pass)=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/g,
	// A Cookie or Set-Cookie header, to the end of its line. It must hold a name=value.
	/\b(?:set-)?cookie[ \t]*:[ \t]*(?=[^\s="';,:]{1,200}=)(?:="[^"\r\n]*"|[^\r\n"'\\])+/gi,
	// The same as a list, the way HTTP libraries print headers.
	/\b(?:set-)?cookie\\?["']?\s*:\s*\[(?=[^\]=]{0,200}=)(?:"[^"]{0,4000}"|'[^']{0,4000}'|[^\]"']){0,2000}\]?/gi,
	/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
	// Basic only as an Authorization header's value: "Basic understanding" is prose.
	/\bauthorization\b[\\"']{0,8}\s*[:=]\s*[\\"']{0,8}Basic\s+[A-Za-z0-9+/_-]{4,}={0,2}/gi,
	// Well-known prefixes.
	/\b(?:hf_|github_pat_|gh[a-z]_|glpat-|sk-|[sr]k_(?:live|test)_|xox[a-z]-|AIza)[A-Za-z0-9_-]{8,}/g,
	/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
	// A JWT. The lookbehind keeps one attempt per run of its characters, so a long run stays linear.
	/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g,
];

/** `user:password@` in a URL; the scheme and the host stay. */
const URL_CREDENTIALS =
	/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/?#@:"'\\]{0,200}:[^\s/?#@"'\\]{1,500}@/gi;

/** A quoted key and the quote that opens its value, at any depth of JSON escaping. */
const QUOTED_PAIR = /(\\{0,15})(["'])([A-Za-z0-9_.-]{1,80})\1\2\s*[:=]\s*\1\2/g;
/** A key with one of these anywhere in it names a secret: access_token, client_secret, x-api-key. */
const SECRET_KEY = new RegExp(
	`${SECRET_WORD}|authorization|private[_-]?key|_pass$|^(?:set-)?cookie$`,
	"i"
);
/** Words that hold "token" and name no secret. */
const NOT_SECRET = /tokeni[sz](?:er|ation|e)|token[_-]?type/gi;

/** Where the string opened by `quote` after `depth` backslashes ends; the text's end if it does not. */
function closingQuote(text: string, from: number, quote: string, depth: number): number {
	for (let at = text.indexOf(quote, from); at !== -1; at = text.indexOf(quote, at + 1)) {
		let slashes = 0;
		while (at - slashes > from && text[at - slashes - 1] === "\\") slashes += 1;
		// Escaped once per level: a quote closes this string only at its own depth.
		if (slashes % (2 * depth + 2) === depth) return at - depth;
	}
	return text.length;
}

/** The string values of quoted keys that name a secret, in JSON and in JSON inside a string. */
function redactQuotedPairs(text: string): string {
	const pair = new RegExp(QUOTED_PAIR);
	let out = "";
	let kept = 0;
	for (let match = pair.exec(text); match; match = pair.exec(text)) {
		const [, slashes, quote, key] = match;
		if (!SECRET_KEY.test(key.replace(NOT_SECRET, ""))) continue;
		const from = match.index + match[0].length;
		const end = closingQuote(text, from, quote, slashes.length);
		if (end === from) continue;
		if (isTokenCount(`${key}=${text.slice(from, end)}`)) continue;
		out += `${text.slice(kept, from)}<redacted>`;
		kept = end;
		pair.lastIndex = end;
	}
	return out + text.slice(kept);
}

export function redactSecrets(text: string): string {
	// Keys first: a later pattern would take the BEGIN line alone and leave the body.
	const keyless = redactPemKeys(text);
	const paired = redactQuotedPairs(keyless).replace(URL_CREDENTIALS, "$1<redacted>@");
	return SECRET_PATTERNS.reduce(
		(acc, re) => acc.replace(re, (found) => (isTokenCount(found) ? found : "<redacted>")),
		paired
	);
}

function clamp(text: string, max: number): string {
	const clean = redactSecrets(text);
	return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export interface LoggedCall {
	id: string;
	name: string;
	arguments: string;
	repeatCount: number;
	/** Why it was refused, when that is not "not offered". */
	reason?: string;
}

interface RecordContext {
	conversationId?: ObjectId;
	messageId?: string;
	generationId?: string;
}

/**
 * Built from the loop's own inputs, not the emitted Call/Result updates, whose
 * `ToolCall.parameters` keeps an object argument only as cut JSON text. Fire-and-forget: a logging
 * failure must never change how the sub-agent runs.
 */
export function recordNestedAgentCalls(
	ctx: RecordContext,
	label: string,
	iteration: number,
	calls: LoggedCall[],
	toolMessages: ChatCompletionMessageParam[],
	/** Calls the allowlist rejected; they never reach the executor. */
	refused: LoggedCall[] = []
): void {
	let rows: NestedAgentCall[];
	try {
		rows = buildRows(ctx, label, iteration, calls, toolMessages, refused);
	} catch (err) {
		logger.warn({ err, label }, "[nested-agent-log] could not build rows");
		return;
	}
	if (rows.length === 0) return;

	// `collections` is assigned when the database connects, a moment after
	// boot (database.ts `ready`); a call this early would throw on the
	// undefined binding, and a throw here would abort the sub-agent's run.
	try {
		collections.nestedAgentCalls
			.insertMany(rows, { ordered: false })
			.catch((err) => logger.warn({ err, label }, "[nested-agent-log] insert failed"));
	} catch (err) {
		logger.warn({ err, label }, "[nested-agent-log] database not ready; calls not logged");
	}
}

/** How executeToolCalls reports a failed call. */
const ERROR_PREFIX = "Error: ";

function buildRows(
	ctx: RecordContext,
	label: string,
	iteration: number,
	calls: LoggedCall[],
	toolMessages: ChatCompletionMessageParam[],
	refused: LoggedCall[]
): NestedAgentCall[] {
	const base = {
		...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
		...(ctx.messageId ? { messageId: ctx.messageId } : {}),
		...(ctx.generationId ? { generationId: ctx.generationId } : {}),
		label,
		iteration,
		createdAt: new Date(),
	};

	const byId = new Map<string, string>();
	for (const message of toolMessages) {
		if (message.role !== "tool") continue;
		const id = (message as { tool_call_id?: string }).tool_call_id;
		if (typeof id === "string" && typeof message.content === "string") {
			byId.set(id, message.content);
		}
	}

	const rows: NestedAgentCall[] = calls.map((call) => {
		const content = byId.get(call.id);
		const row = {
			_id: new ObjectId(),
			...base,
			toolName: call.name,
			arguments: clamp(call.arguments, ARGUMENTS_MAX),
			repeatCount: call.repeatCount,
		};
		// Cut short rather than run — the iteration was spent either way.
		if (content === undefined) {
			return { ...row, status: "error" as const, error: "no result observed for this call" };
		}
		if (content.startsWith(ERROR_PREFIX)) {
			return {
				...row,
				status: "error" as const,
				error: clamp(content.slice(ERROR_PREFIX.length), ERROR_MAX),
			};
		}
		return { ...row, status: "success" as const };
	});

	for (const call of refused) {
		rows.push({
			_id: new ObjectId(),
			...base,
			toolName: call.name || "unknown",
			arguments: clamp(call.arguments, ARGUMENTS_MAX),
			repeatCount: call.repeatCount,
			status: "error",
			error: call.reason ?? `Tool '${call.name}' not available for ${label}.`,
		});
	}

	return rows;
}
