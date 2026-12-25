/**
 * A tool call in plain words ("Read cart.py", "Ran a command") instead of its name.
 *
 * Only names that are known to mean one thing are worded: Cerea's own chat tools
 * in a chat, and the engines' tools (opencode, goose, Vibe, the ACP kinds Claude
 * Code and Vibe report) in an agent transcript. The two tables never mix: a
 * connector or an engine may offer a tool with one of Cerea's names that does
 * something else. In a chat the caller words only calls that are marked as
 * Cerea's own (`builtin` on the call). Anything else answers null and keeps the
 * card's generic text with the tool's own name.
 *
 * Inputs come from a model and are untrusted: the object is one short line of
 * plain text, and only ever rendered as text. A missing or half-streamed input
 * gives the form without an object. A command is always the command itself, never
 * the model's own description of it, which could pass for Cerea's words.
 */
import { requestedAddress } from "./webAddress";
import { m } from "#lib/paraglide/messages.js";

export type ToolStepState = "running" | "done" | "failed";

export interface ToolStep {
	label: string;
	/** The whole path or command, when the label shows only a part of it. */
	title?: string;
}

interface Words {
	running: () => string;
	done: () => string;
	failed: () => string;
	runningObject?: (input: { object: string }) => string;
	doneObject?: (input: { object: string }) => string;
	failedObject?: (input: { object: string }) => string;
}

const WORDS = {
	search_files: {
		running: m["chat.step.search_files.running"],
		done: m["chat.step.search_files.done"],
		failed: m["chat.step.search_files.failed"],
		runningObject: m["chat.step.search_files.running_object"],
		doneObject: m["chat.step.search_files.done_object"],
		failedObject: m["chat.step.search_files.failed_object"],
	},
	read_file: {
		running: m["chat.step.read_file.running"],
		done: m["chat.step.read_file.done"],
		failed: m["chat.step.read_file.failed"],
		runningObject: m["chat.step.read_file.running_object"],
		doneObject: m["chat.step.read_file.done_object"],
		failedObject: m["chat.step.read_file.failed_object"],
	},
	change_file: {
		running: m["chat.step.change_file.running"],
		done: m["chat.step.change_file.done"],
		failed: m["chat.step.change_file.failed"],
		runningObject: m["chat.step.change_file.running_object"],
		doneObject: m["chat.step.change_file.done_object"],
		failedObject: m["chat.step.change_file.failed_object"],
	},
	write_file: {
		running: m["chat.step.write_file.running"],
		done: m["chat.step.write_file.done"],
		failed: m["chat.step.write_file.failed"],
		runningObject: m["chat.step.write_file.running_object"],
		doneObject: m["chat.step.write_file.done_object"],
		failedObject: m["chat.step.write_file.failed_object"],
	},
	delete_file: {
		running: m["chat.step.delete_file.running"],
		done: m["chat.step.delete_file.done"],
		failed: m["chat.step.delete_file.failed"],
		runningObject: m["chat.step.delete_file.running_object"],
		doneObject: m["chat.step.delete_file.done_object"],
		failedObject: m["chat.step.delete_file.failed_object"],
	},
	move_file: {
		running: m["chat.step.move_file.running"],
		done: m["chat.step.move_file.done"],
		failed: m["chat.step.move_file.failed"],
		runningObject: m["chat.step.move_file.running_object"],
		doneObject: m["chat.step.move_file.done_object"],
		failedObject: m["chat.step.move_file.failed_object"],
	},
	list_files: {
		running: m["chat.step.list_files.running"],
		done: m["chat.step.list_files.done"],
		failed: m["chat.step.list_files.failed"],
		runningObject: m["chat.step.list_files.running_object"],
		doneObject: m["chat.step.list_files.done_object"],
		failedObject: m["chat.step.list_files.failed_object"],
	},
	run_command: {
		running: m["chat.step.run_command.running"],
		done: m["chat.step.run_command.done"],
		failed: m["chat.step.run_command.failed"],
		runningObject: m["chat.step.run_command.running_object"],
		doneObject: m["chat.step.run_command.done_object"],
		failedObject: m["chat.step.run_command.failed_object"],
	},
	apply_patch: {
		running: m["chat.step.apply_patch.running"],
		done: m["chat.step.apply_patch.done"],
		failed: m["chat.step.apply_patch.failed"],
	},
	run_code: {
		running: m["chat.step.run_code.running"],
		done: m["chat.step.run_code.done"],
		failed: m["chat.step.run_code.failed"],
	},
	web_search: {
		running: m["chat.step.web_search.running"],
		done: m["chat.step.web_search.done"],
		failed: m["chat.step.web_search.failed"],
		runningObject: m["chat.step.web_search.running_object"],
		doneObject: m["chat.step.web_search.done_object"],
		failedObject: m["chat.step.web_search.failed_object"],
	},
	web_read: {
		running: m["chat.step.web_read.running"],
		done: m["chat.step.web_read.done"],
		failed: m["chat.step.web_read.failed"],
		runningObject: m["chat.step.web_read.running_object"],
		doneObject: m["chat.step.web_read.done_object"],
		failedObject: m["chat.step.web_read.failed_object"],
	},
	search_chats: {
		running: m["chat.step.search_chats.running"],
		done: m["chat.step.search_chats.done"],
		failed: m["chat.step.search_chats.failed"],
		runningObject: m["chat.step.search_chats.running_object"],
		doneObject: m["chat.step.search_chats.done_object"],
		failedObject: m["chat.step.search_chats.failed_object"],
	},
	search_knowledge: {
		running: m["chat.step.search_knowledge.running"],
		done: m["chat.step.search_knowledge.done"],
		failed: m["chat.step.search_knowledge.failed"],
		runningObject: m["chat.step.search_knowledge.running_object"],
		doneObject: m["chat.step.search_knowledge.done_object"],
		failedObject: m["chat.step.search_knowledge.failed_object"],
	},
	look: {
		running: m["chat.step.look.running"],
		done: m["chat.step.look.done"],
		failed: m["chat.step.look.failed"],
		runningObject: m["chat.step.look.running_object"],
		doneObject: m["chat.step.look.done_object"],
		failedObject: m["chat.step.look.failed_object"],
	},
	create_document: {
		running: m["chat.step.create_document.running"],
		done: m["chat.step.create_document.done"],
		failed: m["chat.step.create_document.failed"],
		runningObject: m["chat.step.create_document.running_object"],
		doneObject: m["chat.step.create_document.done_object"],
		failedObject: m["chat.step.create_document.failed_object"],
	},
	convert_document: {
		running: m["chat.step.convert_document.running"],
		done: m["chat.step.convert_document.done"],
		failed: m["chat.step.convert_document.failed"],
		runningObject: m["chat.step.convert_document.running_object"],
		doneObject: m["chat.step.convert_document.done_object"],
		failedObject: m["chat.step.convert_document.failed_object"],
	},
	extract_text: {
		running: m["chat.step.extract_text.running"],
		done: m["chat.step.extract_text.done"],
		failed: m["chat.step.extract_text.failed"],
		runningObject: m["chat.step.extract_text.running_object"],
		doneObject: m["chat.step.extract_text.done_object"],
		failedObject: m["chat.step.extract_text.failed_object"],
	},
	transcribe: {
		running: m["chat.step.transcribe.running"],
		done: m["chat.step.transcribe.done"],
		failed: m["chat.step.transcribe.failed"],
		runningObject: m["chat.step.transcribe.running_object"],
		doneObject: m["chat.step.transcribe.done_object"],
		failedObject: m["chat.step.transcribe.failed_object"],
	},
	create_image: {
		running: m["chat.step.create_image.running"],
		done: m["chat.step.create_image.done"],
		failed: m["chat.step.create_image.failed"],
	},
	create_artifact: {
		running: m["chat.step.create_artifact.running"],
		done: m["chat.step.create_artifact.done"],
		failed: m["chat.step.create_artifact.failed"],
	},
	change_artifact: {
		running: m["chat.step.change_artifact.running"],
		done: m["chat.step.change_artifact.done"],
		failed: m["chat.step.change_artifact.failed"],
	},
	read_artifact: {
		running: m["chat.step.read_artifact.running"],
		done: m["chat.step.read_artifact.done"],
		failed: m["chat.step.read_artifact.failed"],
	},
	update_plan: {
		running: m["chat.step.update_plan.running"],
		done: m["chat.step.update_plan.done"],
		failed: m["chat.step.update_plan.failed"],
	},
	read_plan: {
		running: m["chat.step.read_plan.running"],
		done: m["chat.step.read_plan.done"],
		failed: m["chat.step.read_plan.failed"],
	},
	ask_user: {
		running: m["chat.step.ask_user.running"],
		done: m["chat.step.ask_user.done"],
		failed: m["chat.step.ask_user.failed"],
	},
	delegate: {
		running: m["chat.step.delegate.running"],
		done: m["chat.step.delegate.done"],
		failed: m["chat.step.delegate.failed"],
		runningObject: m["chat.step.delegate.running_object"],
		doneObject: m["chat.step.delegate.done_object"],
		failedObject: m["chat.step.delegate.failed_object"],
	},
	research: {
		running: m["chat.step.research.running"],
		done: m["chat.step.research.done"],
		failed: m["chat.step.research.failed"],
	},
	load_skill: {
		running: m["chat.step.load_skill.running"],
		done: m["chat.step.load_skill.done"],
		failed: m["chat.step.load_skill.failed"],
		runningObject: m["chat.step.load_skill.running_object"],
		doneObject: m["chat.step.load_skill.done_object"],
		failedObject: m["chat.step.load_skill.failed_object"],
	},
	remember: {
		running: m["chat.step.remember.running"],
		done: m["chat.step.remember.done"],
		failed: m["chat.step.remember.failed"],
	},
	forget: {
		running: m["chat.step.forget.running"],
		done: m["chat.step.forget.done"],
		failed: m["chat.step.forget.failed"],
	},
	save_note: {
		running: m["chat.step.save_note.running"],
		done: m["chat.step.save_note.done"],
		failed: m["chat.step.save_note.failed"],
	},
	remove_note: {
		running: m["chat.step.remove_note.running"],
		done: m["chat.step.remove_note.done"],
		failed: m["chat.step.remove_note.failed"],
	},
	add_knowledge: {
		running: m["chat.step.add_knowledge.running"],
		done: m["chat.step.add_knowledge.done"],
		failed: m["chat.step.add_knowledge.failed"],
	},
	update_knowledge: {
		running: m["chat.step.update_knowledge.running"],
		done: m["chat.step.update_knowledge.done"],
		failed: m["chat.step.update_knowledge.failed"],
	},
	list_knowledge: {
		running: m["chat.step.list_knowledge.running"],
		done: m["chat.step.list_knowledge.done"],
		failed: m["chat.step.list_knowledge.failed"],
	},
	schedule: {
		running: m["chat.step.schedule.running"],
		done: m["chat.step.schedule.done"],
		failed: m["chat.step.schedule.failed"],
		runningObject: m["chat.step.schedule.running_object"],
		doneObject: m["chat.step.schedule.done_object"],
		failedObject: m["chat.step.schedule.failed_object"],
	},
	this_schedule: {
		running: m["chat.step.this_schedule.running"],
		done: m["chat.step.this_schedule.done"],
		failed: m["chat.step.this_schedule.failed"],
	},
	agent_list: {
		running: m["chat.step.agent_list.running"],
		done: m["chat.step.agent_list.done"],
		failed: m["chat.step.agent_list.failed"],
	},
	agent_start: {
		running: m["chat.step.agent_start.running"],
		done: m["chat.step.agent_start.done"],
		failed: m["chat.step.agent_start.failed"],
		runningObject: m["chat.step.agent_start.running_object"],
		doneObject: m["chat.step.agent_start.done_object"],
		failedObject: m["chat.step.agent_start.failed_object"],
	},
	agent_send: {
		running: m["chat.step.agent_send.running"],
		done: m["chat.step.agent_send.done"],
		failed: m["chat.step.agent_send.failed"],
	},
	agent_read: {
		running: m["chat.step.agent_read.running"],
		done: m["chat.step.agent_read.done"],
		failed: m["chat.step.agent_read.failed"],
	},
	agent_stop: {
		running: m["chat.step.agent_stop.running"],
		done: m["chat.step.agent_stop.done"],
		failed: m["chat.step.agent_stop.failed"],
	},
	agent_delete: {
		running: m["chat.step.agent_delete.running"],
		done: m["chat.step.agent_delete.done"],
		failed: m["chat.step.agent_delete.failed"],
	},
	task_start: {
		running: m["chat.step.task_start.running"],
		done: m["chat.step.task_start.done"],
		failed: m["chat.step.task_start.failed"],
		runningObject: m["chat.step.task_start.running_object"],
		doneObject: m["chat.step.task_start.done_object"],
		failedObject: m["chat.step.task_start.failed_object"],
	},
	task_read: {
		running: m["chat.step.task_read.running"],
		done: m["chat.step.task_read.done"],
		failed: m["chat.step.task_read.failed"],
	},
	task_list: {
		running: m["chat.step.task_list.running"],
		done: m["chat.step.task_list.done"],
		failed: m["chat.step.task_list.failed"],
	},
	task_cancel: {
		running: m["chat.step.task_cancel.running"],
		done: m["chat.step.task_cancel.done"],
		failed: m["chat.step.task_cancel.failed"],
	},
	helpers_list: {
		running: m["chat.step.helpers.list.running"],
		done: m["chat.step.helpers.list.done"],
		failed: m["chat.step.helpers.list.failed"],
	},
	// One "done" for the three changes: a call can end with nothing changed.
	helpers_archive: {
		running: m["chat.step.helpers.archive.running"],
		done: m["chat.step.helpers.change.done"],
		failed: m["chat.step.helpers.archive.failed"],
	},
	helpers_restore: {
		running: m["chat.step.helpers.restore.running"],
		done: m["chat.step.helpers.change.done"],
		failed: m["chat.step.helpers.restore.failed"],
	},
	helpers_delete: {
		running: m["chat.step.helpers.delete.running"],
		done: m["chat.step.helpers.change.done"],
		failed: m["chat.step.helpers.delete.failed"],
	},
	task_send: {
		running: m["chat.step.task_send.running"],
		done: m["chat.step.task_send.done"],
		failed: m["chat.step.task_send.failed"],
	},
} satisfies Record<string, Words>;

const MAX_OBJECT = 60;
const MAX_TITLE = 300;

/** One line of plain text: control and direction characters out, then clipped. */
function line(value: unknown, max = MAX_OBJECT): string {
	if (typeof value !== "string") return "";
	const one = value
		.slice(0, 2000)
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.trim();
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

type Input = Record<string, unknown>;

const first = (input: Input, keys: string[]): unknown =>
	keys.map((key) => input[key]).find((value) => typeof value === "string" && value.trim() !== "");

interface Found {
	object: string;
	title?: string;
}

const PATH_KEYS = ["filePath", "file_path", "filepath", "path", "file"];

/** A file by its name, with the whole path for the tooltip. */
function fileOf(input: Input, keys: string[] = PATH_KEYS): Found {
	const path = line(first(input, keys), MAX_TITLE);
	const parts = path.split(/[/\\]/).filter(Boolean);
	const name = line(parts.at(-1) ?? "");
	return { object: name, ...(name && name !== path ? { title: path } : {}) };
}

const textOf = (input: Input, ...keys: string[]): Found => ({ object: line(first(input, keys)) });

/** A page by its host, "example.org". */
function hostOf(input: Input): Found {
	const given = first(input, ["url"]);
	if (typeof given !== "string") return { object: "" };
	const raw = /^[a-z][a-z0-9+.-]*:/i.test(given) ? given : (requestedAddress(given) ?? given);
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:") return { object: "" };
		return { object: line(url.host), title: line(raw, MAX_TITLE) };
	} catch {
		return { object: "" };
	}
}

interface Rule {
	words: keyof typeof WORDS;
	object?: (input: Input) => Found;
}

const rule = (words: Rule["words"], object?: Rule["object"]): Rule => ({ words, object });

type Resolver = Rule | ((input: Input) => Rule | null);

const searchFiles = rule("search_files", (i) => textOf(i, "pattern", "query", "regex"));
const readFile = rule("read_file", (i) => fileOf(i));
const changeFile = rule("change_file", (i) => fileOf(i));
const writeFile = rule("write_file", (i) => fileOf(i));
const webSearch = rule("web_search", (i) => textOf(i, "query"));
const webRead = rule("web_read", hostOf);

/** An ACP "fetch" is a page read, or a web search when it only has a query. */
const fetched = (input: Input): Rule =>
	typeof input.url !== "string" && typeof input.query === "string" ? webSearch : webRead;

/** The whole of a text, without control or direction characters; newlines and tabs stay. */
const whole = (text: string): string => text.replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, " ").trim();

/** The command that was run: the start of it on the row, all of it in the tooltip. */
function commandOf(input: Input): Found {
	const raw = input.command ?? input.cmd;
	const text = Array.isArray(raw) ? raw.map(String).join(" ") : typeof raw === "string" ? raw : "";
	const full = whole(text);
	const object = line(full);
	return { object, ...(object && object !== full ? { title: full } : {}) };
}

/** A shell command. With `code` and no command it is not one: a code run under an engine's tool name. */
const command: Resolver = (input) =>
	typeof input.code === "string" && (input.command ?? input.cmd) === undefined
		? null
		: rule("run_command", commandOf);

/** Cerea's own chat tools, by the names the server offers them under. */
const BUILTIN: Record<string, Resolver> = {
	web_search: webSearch,
	web_fetch: webRead,
	web_fetch_structured: webRead,
	search_past_chats: rule("search_chats", (i) => textOf(i, "query")),
	search_knowledge: rule("search_knowledge", (i) => textOf(i, "query")),
	doc_read: readFile,
	doc_outline: readFile,
	doc_edit: changeFile,
	doc_create: rule("create_document", (i) => fileOf(i, ["file_name"])),
	doc_create_from_template: rule("create_document", (i) => fileOf(i, ["file_name"])),
	convert_document: rule("convert_document", (i) => fileOf(i, ["file"])),
	doc_extract: rule("extract_text", (i) => fileOf(i, ["file"])),
	transcribe: rule("transcribe", (i) => fileOf(i, ["file"])),
	look_doc: rule("look", (i) => fileOf(i, ["file"])),
	view_image: rule("look", (i) => fileOf(i, ["file"])),
	generate_image: rule("create_image"),
	artifact: (input) =>
		input.command === "create"
			? rule("create_artifact")
			: input.command === "update" || input.command === "rewrite"
				? rule("change_artifact")
				: input.command === "view" || input.command === "read"
					? rule("read_artifact")
					: null,
	execute_code: rule("run_code"),
	update_plan: rule("update_plan"),
	ask_user_question: rule("ask_user"),
	delegate: rule("delegate", (i) => textOf(i, "title")),
	research: rule("research"),
	load_skill: rule("load_skill", (i) => textOf(i, "name")),
	load_skill_file: rule("read_file", (i) => fileOf(i, ["path", "file"])),
	remember: rule("remember"),
	forget: rule("forget"),
	remember_for_project: rule("save_note"),
	forget_for_project: rule("remove_note"),
	add_knowledge_file: rule("add_knowledge"),
	replace_knowledge_file: rule("update_knowledge"),
	list_knowledge_files: rule("list_knowledge"),
	schedule: rule("schedule", (i) => textOf(i, "name")),
	this_schedule: rule("this_schedule"),
	agent_sessions: rule("agent_list"),
	agent_start: rule("agent_start", (i) => textOf(i, "title")),
	agent_send: rule("agent_send"),
	agent_read: rule("agent_read"),
	agent_stop: rule("agent_stop"),
	agent_delete: rule("agent_delete"),
	task_start: rule("task_start", (i) => textOf(i, "title")),
	task_read: rule("task_read"),
	tasks: rule("task_list"),
	task_cancel: rule("task_cancel"),
	task_send: rule("task_send"),
	helpers: (input) =>
		input.action === "list"
			? rule("helpers_list")
			: input.action === "archive"
				? rule("helpers_archive")
				: input.action === "restore"
					? rule("helpers_restore")
					: input.action === "delete"
						? rule("helpers_delete")
						: null,
};

/**
 * The engines' tools. opencode names its tools (`bash` is `shell` in 2.x); the
 * ACP engines are reported by the call's kind (`read`, `edit`, `execute`, …:
 * `toolName` in the machine's ACP backend), with Vibe's own names when a call
 * has no kind.
 */
const ENGINE: Record<string, Resolver> = {
	bash: command,
	shell: command,
	execute: command,
	glob: rule("search_files"),
	grep: searchFiles,
	search: searchFiles,
	read: readFile,
	read_file: readFile,
	edit: changeFile,
	multiedit: changeFile,
	multi_edit: changeFile,
	str_replace: changeFile,
	search_replace: changeFile,
	patch: changeFile,
	apply_patch: changeFile,
	write: writeFile,
	write_file: writeFile,
	delete: rule("delete_file", (i) => fileOf(i)),
	move: rule("move_file", (i) => fileOf(i)),
	list: rule("list_files", (i) => fileOf(i, ["path"])),
	tree: rule("list_files", (i) => fileOf(i, ["path"])),
	webfetch: webRead,
	websearch: webSearch,
	fetch: fetched,
	todowrite: rule("update_plan"),
	todoread: rule("read_plan"),
	todo: (input) => rule(input.action === "read" ? "read_plan" : "update_plan"),
	task: rule("delegate", (i) => textOf(i, "description")),
	subagent: rule("delegate", (i) => textOf(i, "description")),
	skill: rule("load_skill", (i) => textOf(i, "name")),
	question: rule("ask_user"),
};

/** goose titles a call with no kind "<tool> · <argument>" (`inferKind` in the ACP backend). */
const GOOSE_TITLE = /^(shell|write|edit|tree) · /;

const PATCH_HEADER = /^\*\*\* (Add File|Update File|Delete File|Move to):[ \t]*(.+?)\s*$/gm;
/** Paths named in a patch's tooltip, at most. */
const PATCH_LIST = 20;

const PATCH_COUNTS = {
	running: {
		many: m["chat.step.apply_patch.running_many"],
		mixed: m["chat.step.apply_patch.running_mixed"],
		deleted: m["chat.step.apply_patch.running_deleted"],
	},
	done: {
		many: m["chat.step.apply_patch.done_many"],
		mixed: m["chat.step.apply_patch.done_mixed"],
		deleted: m["chat.step.apply_patch.done_deleted"],
	},
	failed: {
		many: m["chat.step.apply_patch.failed_many"],
		mixed: m["chat.step.apply_patch.failed_mixed"],
		deleted: m["chat.step.apply_patch.failed_deleted"],
	},
};

/**
 * A patch in words, from its `*** Add/Update/Delete File:` and `*** Move to:` headers: one file by
 * name, several by count, and always saying that files are deleted. Null when no header parses.
 */
function patchStep(text: string, state: ToolStepState): ToolStep | null {
	const files = new Map<string, { deleted: boolean; to?: string }>();
	/** The file a `Move to:` line belongs to: the last `Update File:`. */
	let updating = "";
	for (const [, kind, path] of text.matchAll(PATCH_HEADER)) {
		const name = line(path, MAX_TITLE);
		if (!name) continue;
		if (kind === "Move to") {
			const file = files.get(updating);
			if (file) file.to = name;
			continue;
		}
		files.set(name, { deleted: kind === "Delete File" });
		updating = kind === "Update File" ? name : "";
	}
	if (files.size === 0) return null;
	const deleted = [...files.values()].filter((f) => f.deleted).length;
	const paths = [...files].map(([path, { to }]) => (to ? `${path} → ${to}` : path));
	if (files.size === 1) {
		const [path, { to }] = [...files][0];
		const words: Words = WORDS[deleted ? "delete_file" : to ? "move_file" : "change_file"];
		const { object, title } = fileOf({ path });
		const withObject = words[`${state}Object`];
		const tooltip = to ? paths[0] : title;
		return withObject
			? { label: withObject({ object }), ...(tooltip ? { title: tooltip } : {}) }
			: { label: words[state]() };
	}
	const count = files.size;
	const words = PATCH_COUNTS[state];
	const label =
		deleted === count
			? words.deleted({ count })
			: deleted
				? words.mixed({ count, deleted })
				: words.many({ count });
	const listed = paths.slice(0, PATCH_LIST);
	return { label, title: [...listed, ...(count > listed.length ? ["…"] : [])].join("\n") };
}

export function toolStep(
	name: string,
	parameters: Record<string, unknown> | undefined,
	state: ToolStepState,
	{ agent = false }: { agent?: boolean } = {}
): ToolStep | null {
	const input = parameters ?? {};
	const goose = agent ? GOOSE_TITLE.exec(name)?.[1] : undefined;
	const key = goose ?? name;
	const table = agent ? ENGINE : BUILTIN;
	if (!Object.hasOwn(table, key)) return null;
	if (agent && (key === "apply_patch" || key === "patch")) {
		// With patch text, what it says is all that counts: a `filePath` beside it is not trusted.
		const text = first(input, ["patchText", "patch", "input", "diff"]);
		if (typeof text === "string") {
			return patchStep(text, state) ?? { label: WORDS.apply_patch[state]() };
		}
		if (!fileOf(input).object) {
			return { label: WORDS.apply_patch[state]() };
		}
	}
	const resolver = table[key];
	const found = typeof resolver === "function" ? resolver(input) : resolver;
	if (!found) return null;

	const words: Words = WORDS[found.words];
	let { object, title } = found.object?.(input) ?? { object: "", title: undefined };
	// goose puts the command in the call's title when the input does not carry it.
	if (found.words === "run_command" && !object && goose) {
		({ object, title } = commandOf({ command: name.slice(name.indexOf("·") + 1) }));
	}
	const withObject = words[`${state}Object`];
	if (!object || !withObject) return { label: words[state]() };
	return { label: withObject({ object }), ...(title ? { title } : {}) };
}
