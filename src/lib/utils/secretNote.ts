import { m } from "#lib/paraglide/messages.js";
import { FILE_ITSELF, SECRET_FOLDER, UNREAD_WORD } from "./secretCheck";

/**
 * What an approval card says about the computer's secret check: only what was seen. `undefined`
 * when the sentence would have to name a file and there is none.
 */
export function secretNote({ key, file }: { key: string; file: string }): string | undefined {
	switch (key) {
		case FILE_ITSELF:
			return file ? m["chat.approval.secret_file"]({ file }) : undefined;
		case SECRET_FOLDER:
			return file ? m["chat.approval.secret_folder"]({ file }) : undefined;
		case UNREAD_WORD:
			return m["chat.approval.secret_unread"]();
		default:
			return m["chat.approval.secret_value"]({ key, file });
	}
}
