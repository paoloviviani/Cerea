/** The Office editor over `/api/v3`, on the logic the web's routes use. */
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
