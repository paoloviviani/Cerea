/** The Office editor over `/api/v3`, on the logic the web's routes use. */
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { ApiProblem } from "./problem.ts";
import { officeExtension } from "#lib/server/euroOffice/kinds.ts";
import { euroOfficeConfig } from "#lib/server/euroOffice/config.ts";
import { ownedConversationId } from "./owned.ts";

/** The caller's chat, where the editor is set up. */
export async function editorChat(locals: App.Locals, id: string) {
	if (!euroOfficeConfig()) {
		throw new ApiProblem("unavailable", "The Office editor is not available.");
	}
	return ownedConversationId(locals, id);
}

export function officeName(name: string): string {
	if (!officeExtension(name)) {
		throw new ApiProblem("unsupported_file_type", "Not a Word, Excel or PowerPoint file.");
	}
	return name;
}

/** A record of saved files, each version's content key under the name the files endpoints use. */
export function fileListing<T extends { files: readonly PersistedDeliverableRef[] }>({
	files,
	...record
}: T) {
	return {
		...record,
		files: files.map(({ sha256, ...file }) => ({ ...file, contentKey: sha256 })),
	};
}
