/** Changing and deleting one of the user's chats over the public API. */
import type { z } from "zod";
import { m } from "#lib/paraglide/messages.js";
import type { conversationSchema, updateConversationEndpoint } from "#lib/api/v3/conversations.ts";
import { ApiV3Error, apiV3 } from "#lib/utils/apiV3.ts";

const path = (id: string) => `/conversations/${encodeURIComponent(id)}`;

export function changeChat(id: string, changes: z.input<typeof updateConversationEndpoint.body>) {
	return apiV3<z.infer<typeof conversationSchema>>(path(id), { method: "PATCH", body: changes });
}

export function deleteChat(id: string): Promise<void> {
	return apiV3(path(id), { method: "DELETE" });
}

/** The server's sentence for a refusal; `fallback` when something other than Cerea answered. */
export function refusalMessage(err: unknown, fallback: string): string {
	if (err instanceof ApiV3Error && !err.code) return fallback;
	return err instanceof Error ? err.message : fallback;
}

/** As above, for a rename: the contract's refusal of a long title is not a sentence for users. */
export function renameRefusal(err: unknown, fallback: string): string {
	if (err instanceof ApiV3Error && err.fields.includes("body.title"))
		return m["chat.title_length"]();
	return refusalMessage(err, fallback);
}
