/** A chat as its page takes it, read from the public API. */
import type { ApiMessage } from "#lib/api/v3/messages.ts";
import { apiV3, type ApiV3Options } from "#lib/utils/apiV3.ts";
import { storedConversation, type ApiConversation } from "#lib/utils/apiReply.ts";

export async function loadConversation(id: string, options: ApiV3Options = {}) {
	const path = `/conversations/${encodeURIComponent(id)}`;
	// One after the other: read together, a turn that ends in between would be listed as
	// finished with the text it had before its end.
	const conversation = await apiV3<ApiConversation>(path, options);
	// The whole tree at once, which the web's own session may ask for.
	const { items } = await apiV3<{ items: ApiMessage[] }>(`${path}/messages?all=true`, options);
	return storedConversation(conversation, items);
}
