import { m } from "#lib/paraglide/messages.js";
import type { MessageFile } from "#lib/types/Message.ts";

/**
 * The files of a message about to be retried, read back so that they can be sent again. A file a
 * privacy rule withholds cannot be read and is left out. Throws when another one cannot be read,
 * or when that leaves nothing to send: the caller must not have rolled anything back yet.
 */
export async function filesToSendAgain(
	text: string,
	files: MessageFile[],
	urlOf: (sha: string) => string
): Promise<File[]> {
	const refusal = m["code.view.retry_files_unreadable"]();
	const read = files
		.filter((file) => !file.withheld)
		.map(async (file) => {
			if (file.type !== "hash" || !file.value) throw new Error(refusal);
			try {
				const response = await fetch(urlOf(file.value));
				if (!response.ok) throw new Error(refusal);
				return new File([await response.blob()], file.name, { type: file.mime });
			} catch {
				throw new Error(refusal);
			}
		});
	const again = await Promise.all(read);
	if (!text.trim() && again.length === 0) throw new Error(refusal);
	return again;
}
