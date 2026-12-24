import { DOCUMENT_MIME_ALLOWLIST } from "#lib/constants/mime.ts";
import { findAttachments, readAttachment } from "#lib/server/files/attachmentStore.ts";
import type { Attachment } from "#lib/types/machineProtocol.ts";
import type { MessageFile } from "#lib/types/Message.ts";
import { withheldNotice } from "#lib/server/files/missingTextNotice.ts";
import { isUnseenFile } from "#lib/server/review/context.ts";

/** Chat's long-paste chip: plain text under its own type so chat can render it as a chip. */
const CLIPBOARD_MIME = "application/vnd.chatui.clipboard";

/**
 * The files a person uploaded for one outgoing message (the attachment store, keyed by the
 * session's owner key and the message's id), as the machine's `session.prompt` attachments.
 *
 * Bytes travel inline as data URLs over the machine's own socket; the machine never reaches
 * back into Cerea for them. A document goes as the markdown the store extracted at upload
 * (the coding agent has no PDF or Office reader of its own); a long paste goes as the plain
 * text it is.
 */
export async function promptAttachments(
	ownerKey: string,
	messageId: string
): Promise<Attachment[]> {
	return attachmentsOf(ownerKey, await findAttachments(ownerKey, messageId));
}

/** The same, for files whose records the caller holds, as the store answered them. */
export async function attachmentsOf(ownerKey: string, files: MessageFile[]): Promise<Attachment[]> {
	const attachments: Attachment[] = [];
	const seen = new Set<string>();
	for (const file of files) {
		// The same file twice in one message is one attachment.
		if (file.type !== "hash" || seen.has(file.value)) continue;
		seen.add(file.value);
		attachments.push(await toAttachment(ownerKey, file));
	}
	return attachments;
}

/** How many of a prompt's attachments the reviewer cannot read (ADR 0156): recorded with it. */
export function unseenFiles(attachments: Attachment[]): number {
	return attachments.filter((a) => isUnseenFile(a.mime)).length;
}

async function toAttachment(ownerKey: string, file: MessageFile): Promise<Attachment> {
	// A privacy-withheld file goes as a plain notice: neither its bytes nor any
	// text of it may reach the agent.
	if (file.withheld) {
		const notice = withheldNotice(file.name, file.withheld);
		return dataUrl(
			"text/plain",
			`${file.name}.txt`,
			Buffer.from(notice, "utf-8").toString("base64")
		);
	}
	if (file.extracted && (DOCUMENT_MIME_ALLOWLIST as readonly string[]).includes(file.mime)) {
		const markdown = await readAttachment(file.extracted.value, ownerKey);
		return dataUrl("text/markdown", `${file.name}.md`, markdown.value);
	}
	const bytes = await readAttachment(file.value, ownerKey);
	const mime =
		(bytes.mime ?? file.mime) === CLIPBOARD_MIME ? "text/plain" : (bytes.mime ?? file.mime);
	return dataUrl(mime, file.name, bytes.value);
}

function dataUrl(mime: string, filename: string, base64: string): Attachment {
	return { type: "file", mime, filename, url: `data:${mime};base64,${base64}` };
}
