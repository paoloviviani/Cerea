import type { ArtifactKind } from "$lib/utils/artifacts";
import type { MessageToolUpdate, MessageUpdate } from "$lib/types/MessageUpdate";
import { isMessageToolResultUpdate } from "$lib/utils/messageUpdates";
import { ToolResultStatus } from "$lib/types/Tool";

/**
 * A file the agent showed the user with galopin's `show_user` tool (machine
 * protocol §6 "Agent tools", §7 "Presented files"). The machine names the file
 * and never sends its bytes: Cerea fetches them through `files.read` /
 * `files.download` when the user looks. It rides the tool part, so it lives and
 * dies with the transcript, which stays on the computer.
 */
export const PRESENTED_KINDS = ["html", "svg", "markdown", "csv", "image", "pdf", "file"] as const;
export type PresentedKind = (typeof PRESENTED_KINDS)[number];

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
}

/** Text kinds the chat's artifact card and panel show, by the chat's own kind. */
const ARTIFACT_KIND: Partial<Record<PresentedKind, ArtifactKind>> = {
	html: "html",
	svg: "svg",
	markdown: "markdown",
	csv: "table",
};

/** The chat artifact kind a presented file opens as, or undefined for a file card. */
export function artifactKindOfPresented(kind: PresentedKind): ArtifactKind | undefined {
	return ARTIFACT_KIND[kind];
}

/** What the machine may claim is a text page: bounded the same as machine-side. */
export const PRESENTED_TEXT_MAX = 2 << 20;

/**
 * The machine is not trusted: a `presented` record is taken only in this shape
 * (a plain relative path, a known kind, bounded strings). Anything else is
 * dropped, and the call stays a plain tool row.
 */
export function normalizePresented(raw: unknown, callId: string): PresentedFile | null {
	if (!raw || typeof raw !== "object") return null;
	const p = raw as Record<string, unknown>;
	const path = typeof p.path === "string" ? p.path : "";
	if (!path || path.length > 1024 || path.startsWith("/") || path.includes("\0")) return null;
	if (path.includes("\\") || path.split("/").some((s) => s === ".." || s === "")) return null;
	if (!PRESENTED_KINDS.includes(p.kind as PresentedKind)) return null;
	if (typeof p.size !== "number" || !Number.isFinite(p.size) || p.size < 0) return null;
	if (typeof p.revision !== "string" || !p.revision || p.revision.length > 200) return null;
	const text = (v: unknown, max: number) =>
		typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
	return {
		callId,
		path,
		kind: p.kind as PresentedKind,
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

/**
 * Whether a page refers to files of its own (a stylesheet, a script, an image
 * by a relative path): in the sandbox, which has no network and no origin,
 * those do not load, and the panel says so rather than leave a page that
 * looks broken for no reason.
 */
export function referencesRelativeFiles(html: string): boolean {
	const tag = /<(?:script|link|img|source|video|audio|iframe)\b[^>]*>/gi;
	const attr = /\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
	for (const [t] of html.matchAll(tag)) {
		const m = attr.exec(t);
		if (!m) continue;
		const value = (m[1] ?? m[2] ?? m[3] ?? "").trim();
		if (!value || value.startsWith("#")) continue;
		if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) continue; // https:, data:, blob:, //cdn
		return true;
	}
	return false;
}

/** Every file shown in a transcript, in order (a call shown twice is listed twice). */
export function presentedFilesOf(messages: { updates?: MessageUpdate[] }[]): PresentedFile[] {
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
				if (found) out.push(found);
			}
		}
	}
	return out;
}
