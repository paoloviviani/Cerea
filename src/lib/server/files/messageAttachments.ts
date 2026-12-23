import type { Conversation } from "#lib/types/Conversation.ts";
import { uploadFile } from "./uploadFile";

/**
 * Stores the files sent with a chat message, as every way of sending one does: each is read as the
 * user (`token`), with the reader they chose, and keeps the page images of a scan.
 */
export function uploadMessageFiles(
	files: File[],
	conv: Conversation,
	token: string | undefined,
	reader: { model: string; local: boolean } | undefined
) {
	return Promise.all(
		files.map((file) =>
			uploadFile(file, conv, token, {
				pageImages: true,
				readerModel: reader?.model,
				readerLocal: reader?.local,
			})
		)
	);
}
