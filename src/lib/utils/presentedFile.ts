import type { ArtifactKind } from "#lib/utils/artifacts.ts";
import type { MessageToolUpdate, MessageUpdate } from "#lib/types/MessageUpdate.ts";
import { isMessageToolResultUpdate } from "#lib/utils/messageUpdates.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";

/**
 * A file the agent showed the user with galopin's `show_user` tool (machine
 * protocol §6 "Agent tools", §7 "Presented files"). The machine names the file
 * and never sends its bytes: Cerea fetches them through `files.read` /
 * `files.download` when the user looks. It rides the tool part, so it lives and
 * dies with the transcript, which stays on the computer.
 */
export const PRESENTED_KINDS = [
	"html",
	"svg",
	"markdown",
	"csv",
	"mermaid",
	"react",
	"code",
	"slides",
	"image",
	"pdf",
	"file",
] as const;
export type PresentedKind = (typeof PRESENTED_KINDS)[number];

/**
 * The kinds a record's `kind` may name on the wire: the ones Cerea before ADR 0150 knew,
 * so an older Cerea still takes a record a newer galopin sends. A newer chat kind (mermaid,
 * react, code, slides) rides the record's optional `view`.
 */
const WIRE_KINDS = ["html", "svg", "markdown", "csv", "image", "pdf", "file"] as const;
/** The `view`s a record may carry: the chat kinds an older Cerea does not have. */
const PRESENTED_VIEWS = ["mermaid", "react", "code", "slides"] as const;

/**
 * Source and plain-text extensions the chat shows as code, with the language it highlights them as.
 * This table and `presentedKindOfPath` exist for records that carry no `view` (a galopin older than
 * the field), and must match galopin's own (agent/agenttools_show.go `showKind`, `codeExts`): a
 * newer galopin says the kind itself, so nothing here decides for it.
 */
const CODE_LANGUAGES: Record<string, string | undefined> = {
	py: "python",
	js: "javascript",
	mjs: "javascript",
	ts: "typescript",
	go: "go",
	rs: "rust",
	java: "java",
	kt: "kotlin",
	c: "c",
	h: "c",
	cpp: "cpp",
	hpp: "cpp",
	cs: "csharp",
	rb: "ruby",
	php: "php",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	ps1: "powershell",
	sql: "sql",
	json: "json",
	yaml: "yaml",
	yml: "yaml",
	toml: "ini",
	ini: "ini",
	xml: "xml",
	css: "css",
	scss: "scss",
	txt: undefined,
	log: undefined,
};

function extensionOf(path: string): string {
	const name = path.split("/").pop() ?? "";
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * The kind a path presents as, by its extension: the one place Cerea derives it
 * (galopin's `show_user` does the same; ADR 0150 item 1). `slides` is never an
 * extension's kind (only the agent's `as` makes a deck), and Office files stay
 * `file`. A record from an older galopin that says `file` is re-read through this.
 */
export function presentedKindOfPath(path: string): PresentedKind {
	const ext = extensionOf(path);
	switch (ext) {
		case "html":
		case "htm":
			return "html";
		case "svg":
			return "svg";
		case "md":
		case "markdown":
			return "markdown";
		case "csv":
			return "csv";
		case "mmd":
		case "mermaid":
			return "mermaid";
		case "jsx":
		case "tsx":
			return "react";
		case "png":
		case "jpg":
		case "jpeg":
		case "gif":
		case "webp":
			return "image";
		case "pdf":
			return "pdf";
	}
	return Object.hasOwn(CODE_LANGUAGES, ext) ? "code" : "file";
}

/** What the machine may claim is a text page: bounded the same as machine-side. */
export const PRESENTED_TEXT_MAX = 2 << 20;

/** Languages of files that are not `code` by extension but may be shown as code (`as: code`). */
const SHOWN_AS_CODE_LANGUAGES: Record<string, string> = {
	html: "xml",
	htm: "xml",
	svg: "xml",
	md: "markdown",
	markdown: "markdown",
	mmd: "plaintext",
	mermaid: "plaintext",
	jsx: "javascript",
	tsx: "typescript",
	csv: "plaintext",
};

/** The language a `code` file is highlighted as (undefined: plain text). */
export function presentedCodeLanguage(path: string): string | undefined {
	const ext = extensionOf(path);
	return CODE_LANGUAGES[ext] ?? SHOWN_AS_CODE_LANGUAGES[ext];
}

/**
 * The kind to use for a record: what the machine said (it already applied the
 * agent's `as`), except that `file` is derived from the path, so a galopin that
 * does not know a newer kind still opens as the right one. A file too big to
 * frame stays `file`: a big log or data file is a download, not a source view.
 */
export function resolvePresentedKind(
	path: string,
	recorded: PresentedKind,
	size: number
): PresentedKind {
	return recorded === "file" && size <= PRESENTED_TEXT_MAX ? presentedKindOfPath(path) : recorded;
}

export interface PresentedFile {
	/** The tool call that showed it, which names the card. */
	callId: string;
	/** Workspace-relative, "/"-separated. */
	path: string;
	kind: PresentedKind;
	title?: string;
	note?: string;
	mime?: string;
	size: number;
	/** `files.read`'s revision of the file as shown. */
	revision: string;
	/** The machine's id of the assistant message the call is in: Cerea's copy keeps one version per turn (ADR 0150 item 3). */
	turn?: string;
}

/** Kinds the chat's artifact card and panel show, by the chat's own kind. */
const ARTIFACT_KIND: Partial<Record<PresentedKind, ArtifactKind>> = {
	html: "html",
	svg: "svg",
	markdown: "markdown",
	csv: "table",
	mermaid: "mermaid",
	react: "react",
	code: "code",
	slides: "slides",
};

/** The chat artifact kind a presented file opens as, or undefined for a file card. */
export function artifactKindOfPresented(kind: PresentedKind): ArtifactKind | undefined {
	return ARTIFACT_KIND[kind];
}

/**
 * The machine is not trusted: a `presented` record is taken only in this shape
 * (a plain relative path, a known kind, an optional known view, bounded strings). Anything else is
 * dropped, and the call stays a plain tool row.
 */
export function normalizePresented(raw: unknown, callId: string): PresentedFile | null {
	if (!raw || typeof raw !== "object") return null;
	const p = raw as Record<string, unknown>;
	const path = typeof p.path === "string" ? p.path : "";
	if (!path || path.length > 1024 || path.startsWith("/") || path.includes("\0")) return null;
	if (path.includes("\\") || path.split("/").some((s) => s === ".." || s === "")) return null;
	if (!WIRE_KINDS.includes(p.kind as (typeof WIRE_KINDS)[number])) return null;
	if (typeof p.size !== "number" || !Number.isFinite(p.size) || p.size < 0) return null;
	if (typeof p.revision !== "string" || !p.revision || p.revision.length > 200) return null;
	const text = (v: unknown, max: number) =>
		typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
	// A `view` this Cerea does not know (a future kind) is ignored: the kind, or the path, decides.
	const view = PRESENTED_VIEWS.find((v) => v === p.view);
	return {
		callId,
		path,
		kind: view ?? resolvePresentedKind(path, p.kind as PresentedKind, p.size),
		title: text(p.title, 120),
		note: text(p.note, 500),
		mime: text(p.mime, 100),
		size: p.size,
		revision: p.revision,
	};
}

/** The presented file a tool call's frames carry (its result's `presented` output). */
export function presentedOfToolUpdates(updates: MessageToolUpdate[]): PresentedFile | undefined {
	for (const update of updates) {
		if (!isMessageToolResultUpdate(update) || update.result.status !== ToolResultStatus.Success)
			continue;
		for (const out of update.result.outputs) {
			const found = normalizePresented((out as { presented?: unknown }).presented, update.uuid);
			if (found) return found;
		}
	}
	return undefined;
}

/** The base name of a path, for a card with no title. */
export function presentedName(p: Pick<PresentedFile, "path" | "title">): string {
	return p.title || p.path.split("/").pop() || p.path;
}

/** Every file shown in a transcript, in order (a call shown twice is listed twice). */
export function presentedFilesOf(
	messages: { id?: string; machineMessageId?: string; updates?: MessageUpdate[] }[]
): PresentedFile[] {
	const out: PresentedFile[] = [];
	for (const message of messages) {
		for (const update of message.updates ?? []) {
			if (!isMessageToolResultUpdate(update) || update.result.status !== ToolResultStatus.Success)
				continue;
			for (const output of update.result.outputs) {
				const found = normalizePresented(
					(output as { presented?: unknown }).presented,
					update.uuid
				);
				// The machine's own message id when it said one: it is the same after a reload.
				const turn = message.machineMessageId ?? message.id;
				if (found) out.push(turn ? { ...found, turn } : found);
			}
		}
	}
	return out;
}
