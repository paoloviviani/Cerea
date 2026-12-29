import { requestedAddress } from "./webAddress";
import { m } from "#lib/paraglide/messages.js";
import { readShellCommand, remoteScript } from "#lib/utils/describeCommand.ts";
import type { PermissionClass } from "#lib/types/machineProtocol.ts";
import { safeSlice } from "#lib/utils/cutText.ts";
import {
	acpCommandOf,
	acpKindOf,
	acpOnlyPathOf,
	besidesCommand,
	commandOf,
	queryOf,
	urlOf,
	workingDirOf,
} from "#lib/utils/askMetadata.ts";

/**
 * Plain words for a tool-approval card: a title a non-developer can read, and
 * risk tags that say what saying yes lets happen. The raw command or JSON stays
 * one click away on the card ("Show details"); this only describes it.
 *
 * A shell command's title is a sentence derived from the command itself
 * (`describeCommand`), or says that Cerea cannot describe it.
 *
 * Tags come from the machine's own permission class (and its read-only stamp)
 * when the ask carries them, and from the tool name otherwise. A bash command
 * is also read for the few shapes that change the picture: a download piped to
 * a shell, a delete, a network fetch, a secrets path. The analysis (textual,
 * plus what the sentence found) only ever ADDS a warning to what the class says; it never removes one,
 * except the machine's own read-only stamp, which the machine sets alone.
 */
export type RiskTag =
	| "readonly"
	| "changes"
	| "runs"
	| "deletes"
	| "network"
	| "secrets"
	| "outside"
	| "agents"
	| "connector";

/** Tags whose "always allow" asks for a second click. */
export const CONFIRM_ALWAYS_TAGS: ReadonlySet<RiskTag> = new Set(["deletes", "network", "secrets"]);

export const RISK_LABELS: Record<RiskTag, () => string> = {
	readonly: m["chat.approval.risk.readonly"],
	changes: m["chat.approval.risk.changes"],
	runs: m["chat.approval.risk.runs"],
	deletes: m["chat.approval.risk.deletes"],
	network: m["chat.approval.risk.network"],
	secrets: m["chat.approval.risk.secrets"],
	outside: m["chat.approval.risk.outside"],
	agents: m["chat.approval.risk.agents"],
	connector: m["chat.approval.risk.connector"],
};

export interface ApprovalInput {
	tool: string;
	args: Record<string, unknown>;
	class?: PermissionClass | null;
	readOnly?: boolean | null;
	/** The chat surface: `tool` is "‹connector›:‹tool›" and args are a model's own. */
	chat?: boolean;
	/** The address was listed as a picture and gave something else (`toolApproval.notAPicture`). */
	notAPicture?: boolean;
}

export interface ApprovalSummary {
	title: string;
	tags: RiskTag[];
	/** The exact thing that will run, when there is one (a command, a path, a URL). */
	detail?: string;
	/** `detail` is a shell command: shown as it is, in place of the raw arguments. */
	command?: true;
	/** What else decides what a command does or where: shown with it, never left out. */
	facts?: { label: string; value: string }[];
	/** Why the user is asked, where the tool alone does not say. */
	reason?: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** A command as it is drawn: without the blank ends, but with every other space it carries. */
const bare = (command: unknown): string =>
	typeof command === "string" ? command.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "") : "";

function first(args: Record<string, unknown>, keys: string[]): string {
	for (const key of keys) {
		const value = text(args[key]);
		if (value) return value;
	}
	return "";
}

function clip(value: string, max = 60): string {
	const line = value.split(/[\n\r\u2028\u2029]/)[0];
	// A cut shows, also at a line break: what follows may change what the name means.
	if (line.length > max) return `${safeSlice(line, 0, max - 1)}…`;
	return line.length < value.length ? `${line}…` : line;
}

function baseName(path: string): string {
	const parts = path.replace(/\/+$/, "").split("/");
	return parts[parts.length - 1] || path;
}

const SHELL_PIPE = /\b(curl|wget|fetch)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/;
const FETCH =
	/\b(curl|wget|git\s+(clone|pull|fetch|push)|pip3?\s+install|npm\s+(i|install|ci)|pnpm\s+(i|install|add)|yarn\s+add|apt(-get)?\s+install|brew\s+install|cargo\s+install|go\s+get)\b/;
/** In command position only: a file called `ssh` is not the program. */
const REMOTE = /(^|[;&|\n"'(`]|\bsudo\s|\/)\s*(ssh|scp|sftp|rsync)(?=\s|$)/;
const SECRET_PATH =
	/(\.ssh\b|\.env\b|id_rsa|id_ed25519|\.aws\b|\.npmrc|\.netrc|credentials|\/etc\/shadow|\bsudo\b|\bprintenv\b)/;
const DELETE = /(^|[;&|]\s*|\bsudo\s+)(rm|rmdir|unlink|shred)\s+/;

/** What a shell command is, in words, and which warnings it adds. */
export function analyseCommand(command: string): { title: string; extra: RiskTag[] } {
	const extra: RiskTag[] = [];
	if (SECRET_PATH.test(command)) extra.push("secrets");
	const piped = SHELL_PIPE.test(command);
	if (piped) extra.push("network", "runs");
	if (DELETE.test(command)) extra.push("deletes");
	if (FETCH.test(command) || REMOTE.test(command)) extra.push("network");
	const read = readShellCommand(command);
	if (read) extra.push(...read.tags);
	let title = read?.title;
	if (title === undefined) {
		const script = piped ? remoteScript(command) : null;
		if (script) {
			title = m["chat.approval.title.remote_script"]();
			if (script.admin) {
				const action = title.charAt(0).toLocaleLowerCase() + title.slice(1);
				title = m["chat.approval.do.as_admin"]({ action });
			}
		} else title = m["chat.approval.title.cannot_describe"]();
	}
	return { title, extra: [...new Set(extra)] };
}

const EDIT_TOOLS = new Set(["edit", "write", "patch", "multiedit", "apply_patch"]);
const READ_TOOLS = new Set(["read", "glob", "grep", "list", "ls", "codesearch", "lsp"]);
const WEB_TOOLS = new Set(["webfetch", "websearch"]);

function classOf(input: ApprovalInput): PermissionClass | "readonly" | null {
	if (input.class) return input.class;
	const tool = input.tool.toLowerCase();
	if (tool === "bash") return "command";
	if (EDIT_TOOLS.has(tool)) return "edit";
	if (WEB_TOOLS.has(tool)) return "web";
	if (READ_TOOLS.has(tool)) return "readonly";
	if (tool === "external_directory") return "outside";
	if (tool === "task" || tool.startsWith("session_")) return "agents";
	if (tool === "doom_loop") return "loop";
	return null;
}

const READ_VERBS =
	/^(search|get|list|read|find|fetch|lookup|look_up|query|view|show|describe|count|check)\b/i;

/** What the address looks like: a guess from its ending, so the card always shows the address too. */
const PICTURE_PATH = /\.(jpe?g|png|gif|webp|avif)$/i;

/** The assistant's own page reading: what it gets and from where, instead of the tool's name. */
function webReadSummary(input: ApprovalInput): ApprovalSummary | null {
	if (input.tool !== "web_fetch" && input.tool !== "web_fetch_structured") return null;
	// The address as it will be read, also when the call left out `https://`.
	const address = requestedAddress(input.args.url) ?? text(input.args.url);
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return null;
	}
	const fetches = input.tool === "web_fetch";
	const title =
		fetches && !input.notAPicture && PICTURE_PATH.test(url.pathname)
			? m["chat.approval.title.get_picture"]
			: m["chat.approval.title.read_page"];
	return {
		title: title({ site: url.host }),
		tags: [],
		detail: url.href,
		// Not for the other tool, which asks for every address.
		...(fetches && url.protocol === "https:"
			? {
					reason: input.notAPicture
						? m["chat.approval.web_reason_not_picture"]()
						: m["chat.approval.web_reason"](),
				}
			: {}),
	};
}

function connectorSummary(input: ApprovalInput): ApprovalSummary {
	const colon = input.tool.indexOf(":");
	const server = colon > 0 ? input.tool.slice(0, colon) : "";
	const name = (colon > 0 ? input.tool.slice(colon + 1) : input.tool).replace(/[_-]+/g, " ").trim();
	const reads = READ_VERBS.test(name);
	const query = reads ? first(input.args, ["query", "q", "search", "term", "keywords"]) : "";
	const action = query
		? m["chat.approval.title.connector_for"]({ action: name, query: clip(query, 50) })
		: name;
	return {
		title: server
			? m["chat.approval.title.connector"]({ server, action })
			: m["chat.approval.title.tool"]({ tool: input.tool }),
		tags: reads ? ["readonly"] : ["connector"],
	};
}

/** Where a command runs and whatever else its ask carries. */
function commandFacts(args: Record<string, unknown>): { label: string; value: string }[] {
	const folder = workingDirOf(args);
	const { files, variables, other } = besidesCommand(args);
	return [
		...(folder ? [{ label: m["chat.approval.fact.runs_in"](), value: folder }] : []),
		...(variables ? [{ label: m["chat.approval.fact.variables"](), value: variables }] : []),
		...(files ? [{ label: m["chat.approval.fact.files"](), value: files }] : []),
		...other.map(({ name, value }) => ({ label: name, value })),
	];
}

export function summarizeApproval(input: ApprovalInput): ApprovalSummary {
	if (input.chat) return webReadSummary(input) ?? connectorSummary(input);
	const cls = classOf(input);
	const tool = input.tool.toLowerCase();
	const { args } = input;
	const kind = acpKindOf(args);
	const path =
		first(args, ["filepath", "filePath", "file_path", "path", "file"]) ||
		// Several files are never named by one of them, nor a move by one of its ends.
		(kind === "move" ? "" : (acpOnlyPathOf(args) ?? ""));
	let title: string = m["chat.approval.title.tool"]({ tool: input.tool });
	let detail: string | undefined;
	let isCommand = false;
	const tags: RiskTag[] = [];

	// An ACP call that carries a command runs it, whatever its kind and class say (galopin's rule).
	if (tool === "bash" || cls === "command" || acpCommandOf(args)) {
		const command = text(commandOf(args)) || first(args, ["cmd"]);
		if (command) {
			const analysed = analyseCommand(command);
			title = analysed.title;
			detail = bare(text(commandOf(args)) ? commandOf(args) : args.cmd);
			// Any other tool's arguments are shown whole: they may say more than its command.
			isCommand = tool === "bash" || acpCommandOf(args) !== undefined;
			tags.push(...analysed.extra);
		} else {
			title = m["chat.approval.title.run_generic"]();
		}
		if (input.readOnly === true && tags.length === 0) tags.push("readonly");
		else tags.unshift("runs");
	} else if (cls === "edit" && kind === "delete") {
		title = path
			? m["chat.approval.title.delete_path"]({ path: clip(path, 70) })
			: m["chat.approval.title.delete_generic"]();
		detail = path || undefined;
	} else if (cls === "edit" && kind === "move") {
		title = m["chat.approval.title.move_generic"]();
		tags.push("changes");
	} else if (cls === "edit") {
		title = path
			? m["chat.approval.title.edit_file"]({ name: clip(baseName(path)) })
			: m["chat.approval.title.edit_generic"]();
		detail = path || undefined;
		tags.push("changes");
	} else if (cls === "readonly") {
		const pattern = first(args, ["pattern", "query"]);
		title = pattern
			? m["chat.approval.title.search_project"]({ pattern: clip(pattern, 50) })
			: path
				? m["chat.approval.title.read_file"]({ name: clip(baseName(path)) })
				: m["chat.approval.title.read_generic"]();
		detail = path || pattern || undefined;
		tags.push("readonly");
	} else if (cls === "web") {
		const url = text(urlOf(args));
		const query = text(queryOf(args));
		title = url
			? m["chat.approval.title.open_url"]({ url: clip(url.replace(/^https?:\/\//, ""), 60) })
			: query
				? m["chat.approval.title.web_search"]({ query: clip(query, 50) })
				: m["chat.approval.title.web_generic"]();
		detail = url || query || undefined;
		tags.push("network");
	} else if (cls === "outside") {
		title = path
			? m["chat.approval.title.outside_path"]({ path: clip(path, 70) })
			: m["chat.approval.title.outside_generic"]();
		detail = path || undefined;
		tags.push("outside");
	} else if (cls === "agents") {
		title = m["chat.approval.title.agents"]();
		tags.push("agents");
	} else if (cls === "secrets") {
		title = m["chat.approval.title.secrets"]();
		tags.push("secrets");
	} else if (cls === "loop") {
		title = m["chat.approval.title.loop"]();
	} else if (cls === "tools") {
		tags.push("connector");
	}
	if (kind === "delete" && !isCommand) tags.push("deletes");
	// The machine's class always shows, even when the tool name said something else.
	if (cls === "secrets" || cls === "outside" || cls === "web") {
		const own: RiskTag = cls === "web" ? "network" : cls;
		if (!tags.includes(own)) tags.push(own);
	}
	const facts = isCommand ? commandFacts(args) : [];
	return {
		title,
		tags: [...new Set(tags)],
		detail,
		...(isCommand ? { command: true as const } : {}),
		...(facts.length ? { facts } : {}),
	};
}
