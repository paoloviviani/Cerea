import type { OfficeKind } from "./ooxml";

/**
 * `tool` on the stored row of a version the Office editor saved: how the panel and the assistant
 * tell it from an edit the assistant made.
 */
export const EDITOR_TOOL = "office_editor";

const MIME: Record<OfficeKind, string> = {
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function officeExtension(name: string): OfficeKind | null {
	const ext = name.toLowerCase().split(".").pop() ?? "";
	return ext === "docx" || ext === "xlsx" || ext === "pptx" ? ext : null;
}

export function officeMime(name: string): string {
	const ext = officeExtension(name);
	return ext ? MIME[ext] : "application/octet-stream";
}

/** The part of a stored version `isOwnSave` needs. */
export interface VersionHead {
	sha256: string;
	tool?: string;
	editorSession?: string;
}

/**
 * Whether the file's newest version is what the editing session opened on `openedSha` (or one of
 * that session's own saves), so the open editor is current; false when something else wrote after
 * it (the assistant, a restore).
 */
export function isOwnSave(
	latest: VersionHead | null,
	openedSha: string,
	sessionKey: string
): boolean {
	if (!latest) return true;
	if (latest.sha256 === openedSha) return true;
	return latest.tool === EDITOR_TOOL && latest.editorSession === sessionKey;
}
