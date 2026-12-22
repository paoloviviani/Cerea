import { presentedKindOfPath, PRESENTED_KINDS, type PresentedKind } from "./presentedFile.ts";

/**
 * Which shown files Cerea keeps a copy of, and how big (ADR 0150 item 3). Shared by the browser,
 * which asks for a copy only for these, and the server, which enforces the caps on the transfer
 * ticket and decides for itself: the client's word only picks among the text kinds.
 */

/** Per agent session: at most this many copies and bytes. Mirrors `execution/deliverables.ts` (a spec checks they agree). */
export const AGENT_COPY_MAX_COPIES = 200;
export const AGENT_COPY_MAX_BYTES = 250 * 1024 * 1024;

export const AGENT_COPY_TEXT_MAX = 2 * 1024 * 1024;
export const AGENT_COPY_IMAGE_MAX = 8 * 1024 * 1024;
export const AGENT_COPY_DOCUMENT_MAX = 30 * 1024 * 1024;

const TEXT_KINDS: readonly PresentedKind[] = [
	"html",
	"svg",
	"markdown",
	"csv",
	"mermaid",
	"react",
	"code",
	"slides",
];
const OFFICE_EXTENSIONS = new Set(["docx", "xlsx", "pptx"]);

export type CopyClass = "text" | "image" | "document";

function extensionOf(path: string): string {
	const name = path.split("/").pop() ?? "";
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * What kind of copy a shown file gets, or null when it stays a reference (a download from the
 * computer). The binary classes come from the path alone; `kind` only picks among the text kinds,
 * so a wrong word can only lower the cap.
 */
export function copyClassOf(path: string, kind: string): CopyClass | null {
	if (OFFICE_EXTENSIONS.has(extensionOf(path))) return "document";
	const byPath = presentedKindOfPath(path);
	if (byPath === "pdf") return "document";
	if (byPath === "image") return "image";
	return (TEXT_KINDS as readonly string[]).includes(kind) ? "text" : null;
}

export function copyCapOf(klass: CopyClass): number {
	return klass === "text"
		? AGENT_COPY_TEXT_MAX
		: klass === "image"
			? AGENT_COPY_IMAGE_MAX
			: AGENT_COPY_DOCUMENT_MAX;
}

/**
 * What a user may edit in an agent's file and write back to the computer (ADR 0150 item 4): the
 * kinds the chat edits by hand, Markdown in the panel's editor and a table in the grid. The kind
 * comes from the path, never from the `as` the agent showed it with, and the same rule decides in
 * the browser (whether Edit is offered) and on the server (whether a save is taken).
 */
export type AgentEditKind = "markdown" | "csv";

export function agentEditKindOf(path: string): AgentEditKind | null {
	const kind = presentedKindOfPath(path);
	return kind === "markdown" || kind === "csv" ? kind : null;
}

/** A page is an html file, or an html deck: the only copies that carry their files. */
export function isPageKind(path: string, kind: string): boolean {
	const ext = extensionOf(path);
	return (kind === "html" || kind === "slides") && (ext === "html" || ext === "htm");
}

/** Whether a kind name is one the cards know. */
export function isPresentedKind(kind: unknown): kind is PresentedKind {
	return typeof kind === "string" && (PRESENTED_KINDS as readonly string[]).includes(kind);
}

/** At most this many `show_user` calls are remembered on one version (the newest stay). */
export const MAX_CALL_IDS_PER_VERSION = 50;

/** Every `show_user` call a copy stands for: the one that made it and those it was shown again for. */
export function callIdsOf(v: { callId?: string; callIds?: string[] }): string[] {
	const ids = [...(v.callIds ?? [])];
	if (v.callId !== undefined && !ids.includes(v.callId)) ids.unshift(v.callId);
	return ids;
}

/** The call ids of several versions, without repeats, bounded to the newest `MAX_CALL_IDS_PER_VERSION`. */
export function mergeCallIds(...from: { callId?: string; callIds?: string[] }[]): string[] {
	const out: string[] = [];
	for (const v of from)
		for (const id of callIdsOf(v)) {
			const at = out.indexOf(id);
			if (at !== -1) out.splice(at, 1);
			out.push(id);
		}
	return out.slice(-MAX_CALL_IDS_PER_VERSION);
}

/** Whether a text mixes CRLF with bare LF, or has a bare CR: no single line ending writes it back. */
export function hasMixedLineEndings(text: string): boolean {
	const bareCr = /\r(?!\n)/.test(text);
	const crlf = /\r\n/.test(text);
	const bareLf = /(^|[^\r])\n/.test(text);
	return bareCr || (crlf && bareLf);
}
