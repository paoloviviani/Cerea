import { downloadFile } from "$lib/server/files/downloadFile";
import type { ResolvePicture } from "./nativeExport";

/** How the editor refers to a picture stored with the conversation: `cerea-file:<sha256 of the bytes>`. */
export const CEREA_FILE = /^cerea-file:([0-9a-f]{64})$/;

/**
 * The `resolvePicture` of an export: `cerea-file:` references are read from the conversation's file store
 * (the same access checks as a download: owner, conversation, privacy withholding); any other reference is
 * not resolved, so it is refused. The chat hands the bytes to the converters (the document service as image
 * parts, Gotenberg inlined as `data:`), which reach no store of their own.
 */
export function conversationPictures(conversationId: string): ResolvePicture {
	return async (reference) => {
		const hash = CEREA_FILE.exec(reference)?.[1];
		if (!hash) return undefined;
		try {
			const file = await downloadFile(hash, conversationId, { raw: true });
			return file.bytes ? { bytes: file.bytes, mime: file.mime } : undefined;
		} catch {
			return undefined; // missing, not this owner's, or withheld: the export says it is not stored
		}
	};
}
