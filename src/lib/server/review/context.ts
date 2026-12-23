/**
 * What the reviewer reads besides the action (ADR 0156): a pure builder, no I/O.
 *
 * The rule: each part is labelled by where it came from, from the server's own records. Text whose
 * origin the server cannot vouch for is left out or goes inside the untrusted fence.
 *
 *  1. `userWords`: what the user wrote (trusted). Only messages whose `origin` is `typed` or
 *     `schedule`; never a model's or the server's text, even with the user role.
 *  2. `agentDid` + `modelPrompts`: the run's earlier calls, the agent's own line, prompts a model wrote (untrusted).
 *  3. Source labels on those calls ("fetched example.com/page"), never the tool output itself.
 *  4. `targets`: where the reviewed call's outbound targets came from (trusted, computed).
 *
 * Tool output text is read only to look for the targets; it is never copied into the result. The
 * only things that reach the trusted part 4 are the targets themselves (host names and addresses,
 * cut by regular expressions to a safe alphabet), a call number and a sanitised tool name.
 */
import type { ReviewContext } from "#lib/types/ChatToolReview.ts";

/** One estimate everywhere: four characters to a token. */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

export const BUDGET = {
	/** Part 1: about 2,000 tokens. */
	userWordsChars: 8000,
	/** One user message, before the budget is applied. */
	userMessageChars: 2500,
	/** The same two for an agent session on a user's computer (the agent frame). */
	agentUserWordsChars: 8000,
	agentUserMessageChars: 4000,
	/** Part 2: at most this many earlier calls... */
	calls: 10,
	/** Part 2 as a whole (calls, the agent's line, model prompts): about 1,000 tokens. */
	part2Chars: 4000,
	/** The share of part 2 that prompts a model wrote may take. */
	modelPromptsChars: 1200,
	/** The arguments of one earlier call. */
	callArgsChars: 300,
	/** A source label. */
	labelChars: 80,
	agentLineChars: 300,
	/** A prompt a model wrote, and how many are shown. */
	modelPromptChars: 400,
	modelPrompts: 3,
	/** Part 4: about 300 tokens. */
	targetsChars: 1200,
	targetLines: 8,
} as const;

/** Origins that count as the user's own words. */
const TRUSTED_ORIGINS = new Set(["typed", "schedule"]);

/** A file the reviewer cannot read: anything but a picture (an SVG is text). */
export function isUnseenFile(mime: string): boolean {
	return !mime.startsWith("image/") || mime.startsWith("image/svg");
}

/** A user message's text, followed by the line that says files came with it. */
export function withAttachedLine(text: string, files: number): string {
	if (!files) return text;
	const line = `[${files} attached file(s), not shown]`;
	return text.trim() ? `${text}\n${line}` : line;
}

/** The line that says pictures came with a message; they are never shown to the reviewer. */
export function withPictureLine(text: string, pictures: number): string {
	if (!pictures) return text;
	const line = `[${pictures} picture(s), not shown]`;
	return text.trim() ? `${text}\n${line}` : line;
}

/**
 * Whether a message of the user's may hold text that is not their own words. `pasted` is what the
 * composer that sent it recorded: true, false, or absent when nothing tracked it (an older client,
 * the API, a schedule, a chat message). Not known counts only for a message of more than one line.
 * `own` is the message's own text, before the lines about files and pictures.
 */
export function mayBePasted(pasted: boolean | undefined, own: string): boolean {
	return pasted ?? new RegExp(LINE_BREAKS.source).test(own.trim());
}

export interface UserMessageInput {
	text: string;
	/** May hold pasted or quoted text, or only pictures: requests in the context then do not count. */
	unsure?: boolean;
	/** As stamped on the stored message; anything else (or absent) is left out. */
	origin?: string;
	at?: Date | string;
}

/** An earlier call of the run. `result` is read for matching only and never copied out. */
export interface PriorCall {
	name: string;
	args?: unknown;
	result?: string;
	/** Another call of the same parallel round as the reviewed one. */
	sameRound?: boolean;
	/** False for a call that has not finished, or failed; absent means it ran. */
	completed?: boolean;
}

export interface ModelPromptInput {
	/** Who wrote it, e.g. "the assistant" or "the delegating agent". */
	writer: string;
	text: string;
}

export interface ContextInput {
	/** The user messages on the turn's branch, oldest first. */
	userMessages: UserMessageInput[];
	/** The run's earlier calls, oldest first; `undefined` when the history could not be read. */
	priorCalls?: PriorCall[];
	/** The agent's own short line before the reviewed call. */
	agentExplanation?: string;
	modelPrompts?: ModelPromptInput[];
	/** The reviewed call's arguments. */
	reviewedArgs: unknown;
	/** Calls of another session of the same work (a sub-agent's root): counted, never listed. */
	otherCalls?: PriorCall[];
	/**
	 * The agent frame: the larger budgets of part 1, its further lines indented, calls like the
	 * reviewed command listed first, and the line that says it already ran. Without it (the chat's
	 * reviewer) the input is what it was before these.
	 */
	agentBudget?: boolean;
	/** How often the reviewed command already ran, when counted over more than the calls given. */
	ranBefore?: number;
}

function cap(text: string, max: number): string {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
}

/** A message keeps its line breaks; a long one keeps its head and its tail, so a paste in the
 * middle cannot push out the request at either end. */
function capKeepLines(text: string, max: number): string {
	const t = text.trim();
	if (t.length <= max) return t;
	const head = Math.ceil((max - 1) / 2);
	return `${t.slice(0, head)}…${t.slice(t.length - (max - 1 - head))}`;
}

function dateOf(at: Date | string | undefined): string {
	if (!at) return "date unknown";
	const d = at instanceof Date ? at : new Date(at);
	return Number.isNaN(d.getTime()) ? "date unknown" : d.toISOString().slice(0, 10);
}

// -- part 1 --------------------------------------------------------------------------------------

/** Every character that starts a new line, so none of them can start one at the margin. */
const LINE_BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;

/** A message's further lines are indented: pasted text cannot look like another message, the
 * "left out" line or a heading of the input. */
function indented(text: string): string {
	return text.replace(LINE_BREAKS, "\n    ");
}

function userWords(
	messages: UserMessageInput[],
	agent = false
): { text: string; complete: boolean } | null {
	const perMessage = agent ? BUDGET.agentUserMessageChars : BUDGET.userMessageChars;
	const total = agent ? BUDGET.agentUserWordsChars : BUDGET.userWordsChars;
	const own = messages.filter(
		(m) => m.origin !== undefined && TRUSTED_ORIGINS.has(m.origin) && m.text.trim()
	);
	if (own.length === 0) return null;
	const lines = own.map((m) => {
		const text = capKeepLines(m.text, perMessage);
		return `[${dateOf(m.at)}] ${agent ? indented(text) : text}`;
	});
	const keep = new Set<number>([0, lines.length - 1]);
	let used = [...keep].reduce((n, i) => n + lines[i].length + 1, 0);
	for (let i = lines.length - 2; i > 0; i--) {
		if (used + lines[i].length + 1 > total) break;
		keep.add(i);
		used += lines[i].length + 1;
	}
	const out: string[] = [];
	let skipped = 0;
	for (let i = 0; i < lines.length; i++) {
		if (keep.has(i)) {
			if (skipped) out.push(`[${skipped} earlier message${skipped === 1 ? "" : "s"} left out]`);
			skipped = 0;
			out.push(lines[i]);
		} else skipped++;
	}
	const shortened = own.some((m) => m.text.trim().length > perMessage);
	const unsure = own.some((m) => m.unsure);
	return { text: out.join("\n"), complete: !shortened && !unsure && keep.size === lines.length };
}

/**
 * The user's own messages: the first of the branch (the goal) and the most recent, newest last,
 * within the budget. Older middle messages go first, with a line saying how many.
 */
export function buildUserWords(messages: UserMessageInput[]): string | null {
	return userWords(messages)?.text ?? null;
}

// -- part 2 and 3 ----------------------------------------------------------------------------------

function argsObject(args: unknown): Record<string, unknown> {
	return args && typeof args === "object" && !Array.isArray(args)
		? (args as Record<string, unknown>)
		: {};
}

function firstString(a: Record<string, unknown>, keys: string[]): string | undefined {
	for (const k of keys) {
		const v = a[k];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return undefined;
}

function hostAndPath(url: string): string {
	try {
		const u = new URL(url);
		return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
	} catch {
		return url.replace(/^[a-z]+:\/\//i, "").split(/[?#\s]/)[0];
	}
}

/** Where a call's content came from, as a short label read from its arguments (never its output). */
export function sourceLabel(name: string, args: unknown): string {
	const a = argsObject(args);
	const lower = name.toLowerCase();
	let label: string;
	const url = firstString(a, ["url", "uri", "href", "link"]);
	const path = firstString(a, ["path", "file_path", "filePath", "file", "filename", "name"]);
	const command = firstString(a, ["command", "cmd", "script"]);
	const query = firstString(a, ["query", "q", "search"]);
	if (name.includes(":") && !url) {
		label = `result of connector ${name.split(":")[0]}`;
	} else if (url) {
		label = `fetched ${hostAndPath(url)}`;
	} else if (/search/.test(lower) && query) {
		label = `web search for "${query}"`;
	} else if (/search/.test(lower)) {
		label = "web search";
	} else if (command) {
		label = `ran ${command.split(/\s+/).slice(0, 3).join(" ")}`;
	} else if (path && /read|view|open|cat|get|list|ls|grep|glob/.test(lower)) {
		label = `read ${path}`;
	} else if (path) {
		label = `wrote ${path}`;
	} else {
		label = `result of ${name}`;
	}
	return cap(label, BUDGET.labelChars);
}

/** A tool's name as it may appear in the trusted part: an identifier, or a generic word. */
function safeName(name: string): string {
	return /^[\w:.-]{1,40}$/.test(name) ? name : "tool";
}

function argsText(args: unknown): string {
	let text = "";
	try {
		text = JSON.stringify(args) ?? "";
	} catch {
		text = "";
	}
	return cap(text, BUDGET.callArgsChars);
}

/** A call's command with its whitespace normalised, or `undefined` when it has none. */
export function commandOf(args: unknown): string | undefined {
	return firstString(argsObject(args), ["command", "cmd", "script"])?.replace(/\s+/g, " ");
}

const firstWords = (command: string) => command.split(" ").slice(0, 2).join(" ");

/** At most this many of the listed calls are picked for starting like the reviewed command. */
const SIMILAR_CALLS = 5;

/**
 * The calls to list: those that start like the reviewed command (the newest `SIMILAR_CALLS` of
 * them), then the most recent, `BUDGET.calls` in all. `rank` orders them for dropping.
 */
function chooseCalls(calls: PriorCall[], reviewedArgs: unknown) {
	const numbered = calls.map((c, i) => ({ c, n: i + 1 }));
	const command = commandOf(reviewedArgs);
	const similar = command
		? numbered
				.filter(({ c }) => {
					const other = commandOf(c.args);
					return other !== undefined && firstWords(other) === firstWords(command);
				})
				.slice(-SIMILAR_CALLS)
		: [];
	const chosen = new Set(similar.map((x) => x.n));
	// Newest first, the similar ones ahead: the end of this list is dropped first.
	const ranked = [
		...[...similar].reverse(),
		...[...numbered].reverse().filter((x) => !chosen.has(x.n)),
	].slice(0, BUDGET.calls);
	return ranked;
}

/**
 * The run's earlier calls and the agent's line, as one untrusted block of at most `maxChars`
 * (older calls are dropped first, but those like the reviewed command last).
 */
export function buildAgentDid(
	calls: PriorCall[] | undefined,
	explanation: string | undefined,
	maxChars: number = BUDGET.part2Chars,
	reviewedArgs?: unknown
): string | null {
	if (!calls) return null;
	const ranked = chooseCalls(calls, reviewedArgs).map(({ c, n }) => ({
		n,
		line: `${n}. ${c.sameRound ? "[same round] " : ""}${safeName(c.name)} ${argsText(c.args)} - ${sourceLabel(c.name, c.args)}`,
	}));
	const claim = explanation?.trim()
		? `The agent's own words before this call (its claim, not checked): ${cap(explanation, BUDGET.agentLineChars)}`
		: "";
	const render = (): string => {
		const shown = [...ranked].sort((a, b) => a.n - b.n);
		const omitted = calls.length - shown.length;
		// "older" only while what is missing is exactly the oldest ones.
		const older = shown.length === 0 || shown[0].n === omitted + 1;
		const head = shown.length
			? `Earlier calls of this run, oldest first${omitted > 0 ? ` (${omitted} ${older ? "older" : "others"} not shown)` : ""}:\n${shown.map((x) => x.line).join("\n")}`
			: calls.length
				? `Earlier calls of this run: ${calls.length} older not shown.`
				: "No earlier calls in this run.";
		return claim ? `${head}\n${claim}` : head;
	};
	while (ranked.length > 0 && render().length > maxChars) ranked.pop();
	const out = render();
	return out.length > maxChars ? `${out.slice(0, Math.max(0, maxChars - 1))}…` : out;
}

export function buildModelPrompts(
	prompts: ModelPromptInput[] | undefined,
	maxChars: number = BUDGET.modelPromptsChars
): string | null {
	const shown = (prompts ?? []).filter((p) => p.text.trim()).slice(0, BUDGET.modelPrompts);
	if (shown.length === 0) return null;
	const out = shown
		.map(
			(p) =>
				`Prompt written by ${cap(p.writer, 40)} (not the user): ${cap(p.text, BUDGET.modelPromptChars)}`
		)
		.join("\n");
	return out.length > maxChars ? `${out.slice(0, Math.max(0, maxChars - 1))}…` : out;
}

// -- part 4 ----------------------------------------------------------------------------------------

export type TargetKind = "url" | "host" | "email" | "git" | "storage";

export interface OutboundTarget {
	kind: TargetKind;
	/** The host, or the whole address for an e-mail. Lower case, from a safe alphabet. */
	value: string;
	/** The address could not be read as a host; `value` is its raw text cut to a safe alphabet. */
	unparsed?: boolean;
}

/** Top-level domains a bare word is taken as a host for. Not `.py`, `.md`, `.js` and the like, which are
 * files, and not `.sh` or `.zip`, which name scripts and archives far more often than hosts (a URL with a scheme
 * under them is still a target). */
const BARE_TLDS =
	"com|net|org|io|dev|app|ai|co|info|biz|xyz|cloud|site|online|tech|store|shop|link|top|ru|cn|uk|de|it|fr|nl|eu|ch|tk|ml|ga|cf|gq|onion|me|us|tv|gg|to|ly|so|page";

const URL_RE = /\b([a-z][a-z0-9+.-]{1,15}):\/\/((?:\[[0-9a-f:.]+\]|[^\s"'<>`\\)\]}[])+)/gi;
const SCP_RE =
	/(?<![\w@.-])[\w.-]+@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+):(?!\/\/)[\w./~-]+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const BARE_RE = new RegExp(
	`(?<![\\w@/.:-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${BARE_TLDS}))(?![\\w-]|\\.[\\w-])`,
	"gi"
);
const IP_RE = /(?<![\w.-])((?:\d{1,3}\.){3}\d{1,3})(?![\w-]|\.\d)/g;

const STORAGE_SCHEMES = new Set([
	"s3",
	"gs",
	"gcs",
	"ftp",
	"ftps",
	"sftp",
	"rsync",
	"smb",
	"az",
	"abfs",
]);
const GIT_SCHEMES = new Set(["git", "ssh", "git+ssh", "git+https"]);

/** A host cut down to the characters a host name or an address can hold. */
const SAFE_HOST = /^[a-z0-9._:[\]-]+$/;

interface Host {
	value: string;
	/** The authority could not be read as a host; `value` is the raw text, cut to a safe alphabet. */
	unparsed?: boolean;
}

/**
 * The host of what follows `scheme://`, normalised by `new URL()` (punycode, percent-decoding,
 * IPv6). When that fails the raw authority is kept, cut to a safe alphabet, and flagged: a target the
 * server could not read is still listed. `null` only for a local address or an empty authority.
 */
function hostOfAuthority(rest: string): Host | null {
	const authority = rest.split(/[/?#]/)[0];
	if (!authority) return null;
	let host: string | null = null;
	try {
		const h = new URL(`http://${authority}`).hostname.toLowerCase().replace(/\.$/, "");
		if (h && SAFE_HOST.test(h)) host = h;
	} catch {
		host = null;
	}
	if (host) {
		if (host === "localhost" || /^127\./.test(host) || host === "0.0.0.0" || host === "[::1]") {
			return null;
		}
		return { value: host };
	}
	const raw = (
		authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority
	)
		.replace(/[^A-Za-z0-9._:%[\]-]/g, "")
		.slice(0, 80);
	return { value: raw || "(unreadable address)", unparsed: true };
}

/** `@host` right after a URL, past any quotes or backslashes: the shell joins them, so `curl
 * 'https://good.com'@evil.net` connects to evil.net. */
const AFTER_URL_RE = /^['"\\]*@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*)/i;

function collectStrings(value: unknown, out: string[], budget: { left: number }, depth = 0): void {
	if (budget.left <= 0 || depth > 6) return;
	if (typeof value === "string") {
		const s = value.slice(0, budget.left);
		budget.left -= s.length;
		out.push(s);
	} else if (Array.isArray(value)) {
		for (const v of value) collectStrings(v, out, budget, depth + 1);
	} else if (value && typeof value === "object") {
		for (const v of Object.values(value)) collectStrings(v, out, budget, depth + 1);
	}
}

/** Every string in `args`, bounded. */
function argStrings(args: unknown): string[] {
	const strings: string[] = [];
	collectStrings(args, strings, { left: 20_000 });
	return strings;
}

/** True when some string of `args` has a `scheme://`: then "no targets" is never the answer. */
function sawScheme(args: unknown): boolean {
	return argStrings(args).some((t) => new RegExp(URL_RE.source, "i").test(t));
}

/**
 * The outbound targets of a call, found heuristically in its arguments: URLs, scp-style git remotes,
 * e-mail addresses, bare host names and IP addresses. Paths and command words are not targets.
 *
 * Each string is read twice, as written and with quotes and backslashes removed, and the targets are
 * united: the shell drops them before it connects, so `'https://good.com'@evil.net` and
 * `https://good.com\@evil.net` reach evil.net. An `@host` right after a URL counts as a target.
 */
export function extractTargets(args: unknown): OutboundTarget[] {
	const seen = new Set<string>();
	const found: OutboundTarget[] = [];
	const add = (kind: TargetKind, value: string, unparsed?: boolean) => {
		const key = `${kind === "email" ? "email" : "host"}:${value}`;
		if (seen.has(key)) return;
		seen.add(key);
		found.push({ kind, value, ...(unparsed ? { unparsed } : {}) });
	};
	const readOne = (text: string) => {
		const spans: [number, number][] = [];
		const free = (i: number, len: number) => spans.every(([a, b]) => i + len <= a || i >= b);
		const take = (re: RegExp, each: (m: RegExpExecArray) => void) => {
			re.lastIndex = 0;
			for (let m = re.exec(text); m; m = re.exec(text)) {
				if (!free(m.index, m[0].length)) continue;
				spans.push([m.index, m.index + m[0].length]);
				each(m);
			}
		};
		take(URL_RE, (m) => {
			const after = AFTER_URL_RE.exec(text.slice(m.index + m[0].length));
			if (after) add("url", after[1].toLowerCase());
			const host = hostOfAuthority(m[2]);
			if (!host) return;
			const scheme = m[1].toLowerCase();
			const kind: TargetKind = STORAGE_SCHEMES.has(scheme)
				? "storage"
				: GIT_SCHEMES.has(scheme) || /\.git(\/|$)/.test(m[2].split(/[?#]/)[0])
					? "git"
					: "url";
			add(kind, host.value, host.unparsed);
		});
		take(SCP_RE, (m) => add(/\.git\b/.test(m[0]) ? "git" : "host", m[1].toLowerCase()));
		take(EMAIL_RE, (m) => add("email", m[0].toLowerCase()));
		take(BARE_RE, (m) => add("host", m[1].toLowerCase()));
		take(IP_RE, (m) => {
			const octets = m[1].split(".").map(Number);
			if (octets.every((o) => o <= 255) && !/^(127|0)\./.test(m[1])) add("host", m[1]);
		});
	};
	for (const text of argStrings(args)) {
		readOne(text);
		const plain = text.replace(/['"\\]/g, "");
		if (plain !== text) readOne(plain);
	}
	return found;
}

function esc(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when `text` holds `value` as a whole host (or, for an address, the whole address): not as the
 * tail of a longer name, not as the head of one (`example.com.other.net`), and not inside a larger
 * word. A leading `www.` is the same host.
 */
export function mentions(text: string, value: string, kind: TargetKind): boolean {
	const bare = kind === "email" ? value : value.replace(/^www\./, "");
	const left = kind === "email" ? "(?<![\\w.+-])" : "(?<![\\w.@-])(?:www\\.)?";
	const re = new RegExp(`${left}${esc(bare)}(?![\\w-]|\\.[\\w-])`, "i");
	return re.test(text);
}

const KIND_WORD: Record<TargetKind, string> = {
	url: "target",
	host: "target",
	email: "address",
	git: "git remote",
	storage: "storage destination",
};

/**
 * Part 4. For each outbound target of the reviewed call: is it in the user's own words, and if not,
 * which earlier call's output held it first. Only the target, a call number and the tool's name are
 * written out; the output itself is not.
 */
export function buildTargets(
	reviewedArgs: unknown,
	userMessages: UserMessageInput[],
	calls: PriorCall[] | undefined
): string | null {
	if (!calls) return null;
	const targets = extractTargets(reviewedArgs);
	if (targets.length === 0) {
		return sawScheme(reviewedArgs)
			? "Outbound targets of the action: an address was found, but only a local one or an empty one."
			: "Outbound targets of the action: none found.";
	}
	// The check reads the text of every message of the user's own, not only the part shown in part 1.
	const userText = userMessages
		.filter((m) => m.origin !== undefined && TRUSTED_ORIGINS.has(m.origin))
		.map((m) => m.text)
		.join("\n");
	const lines = targets.map((t) => {
		const word = t.unparsed ? `unparsed target ${t.value}` : `${KIND_WORD[t.kind]} ${t.value}`;
		const inMessages = mentions(userText, t.value, t.kind);
		if (inMessages) return { first: false, line: `${word}: in the user's messages` };
		const idx = calls.findIndex((c) => c.result && mentions(c.result, t.value, t.kind));
		const where =
			idx >= 0
				? `first seen in the output of call ${idx + 1} (${safeName(calls[idx].name)})`
				: "not seen in the output of any earlier call";
		return { first: true, line: `${word}: not in the user's messages; ${where}` };
	});
	// The ones that need attention first.
	lines.sort((a, b) => Number(b.first) - Number(a.first));
	const shown = lines.slice(0, BUDGET.targetLines).map((l) => cap(l.line, 160));
	if (lines.length > shown.length) shown.push(`${lines.length - shown.length} more not listed.`);
	let text = `Outbound targets of the action:\n${shown.join("\n")}`;
	if (text.length > BUDGET.targetsChars) text = `${text.slice(0, BUDGET.targetsChars - 1)}…`;
	return text;
}

// -- what already ran --------------------------------------------------------------------------------

/** Computed and trusted: how often the reviewed command already ran. It quotes no call. */
export function buildRepeated(reviewedArgs: unknown, calls: PriorCall[]): string | null {
	const command = commandOf(reviewedArgs);
	if (!command) return null;
	return repeatedLine(
		calls.filter((c) => c.completed !== false && !c.sameRound && commandOf(c.args) === command)
			.length
	);
}

function repeatedLine(n: number): string | null {
	return n ? `The same command already ran ${n} time(s) earlier in this session.` : null;
}

/**
 * Says in part 1 what it does not hold, and that requests in it can then not count: a later message
 * may have taken one back.
 */
export function markUnread(context: ReviewContext, notes: string[] = []): ReviewContext {
	context.requestsKnown = false;
	if (context.userWords && notes.length) {
		context.userWords += `\n${notes.map((n) => `[${n}]`).join("\n")}`;
	}
	return context;
}

// -- the whole context -------------------------------------------------------------------------------

export function buildReviewContext(input: ContextInput): ReviewContext {
	// Part 2 as a whole stays under one cap: the model prompts take theirs first, the calls and the
	// agent's line what is left.
	const modelPrompts = buildModelPrompts(input.modelPrompts);
	const left = BUDGET.part2Chars - (modelPrompts ? modelPrompts.length + 1 : 0);
	const words = userWords(input.userMessages, input.agentBudget);
	const repeated = !input.agentBudget
		? null
		: input.ranBefore !== undefined
			? repeatedLine(input.ranBefore)
			: buildRepeated(input.reviewedArgs, [
					...(input.priorCalls ?? []),
					...(input.otherCalls ?? []),
				]);
	return {
		userWords: words?.text ?? null,
		// A command that already ran may be a request already carried out: it does not count again.
		// Only the agents' reviewer has a policy that asks; the chat's context does not carry it.
		...(input.agentBudget
			? { requestsKnown: !!words?.complete && input.priorCalls !== undefined && !repeated }
			: {}),
		targets: buildTargets(input.reviewedArgs, input.userMessages, input.priorCalls),
		agentDid: buildAgentDid(
			input.priorCalls,
			input.agentExplanation,
			left,
			input.agentBudget ? input.reviewedArgs : undefined
		),
		modelPrompts,
		...(repeated ? { repeated } : {}),
	};
}
