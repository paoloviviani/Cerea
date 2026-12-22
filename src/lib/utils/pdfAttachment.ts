/**
 * Editing a PDF the user attached (ADR 0168): what the chat tells an attachment's chip, and the
 * question it asks the server before offering Edit.
 */
import { getContext, setContext } from "svelte";
import { base } from "#lib/utils/base.ts";
import type { FileArtifactVersion } from "#lib/utils/fileArtifacts.ts";

export interface PdfAttachmentHost {
	/** The user's own chat, where an attachment may be edited; undefined everywhere else. */
	conversationId: () => string | undefined;
	/** The assistant message the saved versions are listed on: the last one of the shown branch. */
	answerMessageId: () => string | undefined;
	/** Whether the file panel has a file of this name to open. */
	hasFile: (name: string) => boolean;
	/** The versions the file panel lists for a name, oldest first. */
	fileVersions: (name: string) => readonly FileArtifactVersion[];
}

/** What the plain preview of an attached PDF carries when it may be edited, or may not be. */
export interface PdfAttachmentPreview {
	sha256: string;
	name: string;
	/** Absent when the file opens read-only. */
	edit?: {
		conversationId: string;
		version: FileArtifactVersion;
		/** Asked again on Edit: false when a newer version arrived since the file was opened. */
		stillLatest: () => Promise<boolean>;
	};
	/** Why it is read-only: a newer file of this name was attached, or saved or made. */
	newer?: "attached" | "saved";
	/** The newest version can be opened in the file panel. */
	openNewest?: boolean;
}

const KEY = Symbol("pdf-attachments");

export function setPdfAttachmentHost(host: PdfAttachmentHost): void {
	setContext(KEY, host);
}

export function getPdfAttachmentHost(): PdfAttachmentHost | undefined {
	return getContext<PdfAttachmentHost | undefined>(KEY);
}

export interface PdfAttachmentStatus {
	latest: boolean;
	version: number;
	origin: "attachment" | "output";
}

/** Null when it cannot be told (offline, signed out, no such file): then no Edit is offered. */
export async function fetchPdfAttachmentStatus(input: {
	conversationId: string;
	name: string;
	sha256: string;
	messageId: string;
}): Promise<PdfAttachmentStatus | null> {
	const query = new URLSearchParams({
		name: input.name,
		sha: input.sha256,
		messageId: input.messageId,
	});
	try {
		const res = await fetch(`${base}/conversation/${input.conversationId}/pdf-edit?${query}`);
		if (!res.ok) return null;
		const body = (await res.json()) as PdfAttachmentStatus;
		return typeof body?.latest === "boolean" ? body : null;
	} catch {
		return null;
	}
}
