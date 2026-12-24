/** The user's chats over the public API: listing, changing and deleting them. */
import type { z } from "zod";
import { m } from "#lib/paraglide/messages.js";
import type {
	conversationSchema,
	createConversationEndpoint,
	listConversationsEndpoint,
	updateConversationEndpoint,
} from "#lib/api/v3/conversations.ts";
import type { ConvSidebar } from "#lib/types/ConvSidebar.ts";
import type { Message } from "#lib/types/Message.ts";
import { ApiV3Error, apiV3 } from "#lib/utils/apiV3.ts";
import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
import type { ConversationData } from "#lib/utils/pendingConversation.ts";

const path = (id: string) => `/conversations/${encodeURIComponent(id)}`;

export function changeChat(id: string, changes: z.input<typeof updateConversationEndpoint.body>) {
	return apiV3<z.infer<typeof conversationSchema>>(path(id), { method: "PATCH", body: changes });
}

export function deleteChat(id: string): Promise<void> {
	return apiV3(path(id), { method: "DELETE" });
}

type Created = z.output<typeof createConversationEndpoint.response>;

export function createChat(body: z.input<typeof createConversationEndpoint.body>) {
	return apiV3<Created>("/conversations", { method: "POST", body });
}

/** A new chat as its page loads it, to hand over instead of reading it again. */
export function pageDataOf(chat: Created): ConversationData | undefined {
	if (!chat.messages?.length) return undefined;
	const messages: Message[] = chat.messages.map((message) => ({
		id: message.id,
		from: message.role as Message["from"],
		content: message.parts.map((part) => (part.type === "text" ? part.text : "")).join(""),
		createdAt: new Date(message.createdAt ?? chat.createdAt),
		updatedAt: new Date(message.updatedAt ?? chat.updatedAt),
		children: message.children,
		ancestors: [],
	}));
	return {
		id: chat.id,
		title: chat.title,
		model: chat.model,
		modelId: chat.model,
		messages,
		rootMessageId: messages[0].id,
		preprompt: messages[0].content,
		updatedAt: new Date(chat.updatedAt),
		...(chat.toolApproval
			? { toolApprovalOverride: chat.toolApproval as "always-allow" | "manual" }
			: {}),
		...(chat.projectId ? { projectId: chat.projectId } : {}),
		...(chat.projectName ? { projectName: chat.projectName } : {}),
		...(chat.knowledgeBases.length ? { knowledgeBases: chat.knowledgeBases } : {}),
	};
}

export function deleteAllChats(): Promise<void> {
	return apiV3("/conversations?confirm=delete-all", { method: "DELETE" });
}

type Summary = z.output<typeof listConversationsEndpoint.response>["items"][number];

export type ListedChat = ConvSidebar & {
	/** Set when the chat was found by what was said in it. */
	snippet?: { text: string; spans: [number, number][]; from: "user" | "assistant" };
};

function listed(chat: Summary): ListedChat {
	const { snippet } = chat;
	return {
		id: chat.id,
		title: chat.title.trim(),
		model: chat.model || undefined,
		updatedAt: new Date(chat.updatedAt),
		lastActivityAt: new Date(chat.lastActivityAt),
		...(chat.archivedAt ? { archivedAt: new Date(chat.archivedAt) } : {}),
		...(chat.projectId ? { projectId: chat.projectId } : {}),
		...(chat.titleByUser ? { titleByUser: true as const } : {}),
		...(chat.unread ? { unread: true as const } : {}),
		...(snippet
			? {
					snippet: {
						text: snippet.text,
						spans: snippet.spans.map(({ start, end }): [number, number] => [start, end]),
						from: snippet.from as "user" | "assistant",
					},
				}
			: {}),
	};
}

export interface ChatPage {
	chats: ListedChat[];
	/** Null on the last page. */
	nextCursor: string | null;
}

/** A page of the user's chats. A signed-out visitor, who is refused, has none. */
export async function listChats(
	options: {
		cursor?: string | null;
		archived?: boolean;
		/** At most 100. */
		limit?: number;
		q?: string;
		/** With `q`: search what was said too, not only the titles. */
		content?: boolean;
		fetch?: typeof fetch;
		origin?: string;
	} = {}
): Promise<ChatPage> {
	const { cursor, archived, limit, q, content, fetch, origin } = options;
	const query = new URLSearchParams();
	if (cursor) query.set("cursor", cursor);
	if (archived) query.set("archived", "true");
	if (limit) query.set("limit", String(limit));
	if (q) {
		query.set("q", q);
		// The API searches the text unless told not to.
		query.set("content", String(content === true));
	}
	const search = query.size ? `?${query}` : "";
	try {
		const page = await apiV3<z.output<typeof listConversationsEndpoint.response>>(
			`/conversations${search}`,
			{ fetch, origin }
		);
		return { chats: page.items.map(listed), nextCursor: page.nextCursor };
	} catch (err) {
		if (err instanceof ApiV3Error && err.status === 401) return { chats: [], nextCursor: null };
		throw err;
	}
}

/**
 * The server's sentence for a refusal the user can act on, `fallback` for any other failure: what
 * was thrown on the way ("Failed to fetch") is not a sentence for users.
 */
export function refusalMessage(err: unknown, fallback: string): string {
	return err instanceof ApiV3Error ? errorSentence(err, fallback, () => fallback) : fallback;
}
/** As above, for a rename: the contract's refusal of a long title is not a sentence for users. */
export function renameRefusal(err: unknown, fallback: string): string {
	if (err instanceof ApiV3Error && err.fields.includes("body.title"))
		return m["chat.title_length"]();
	return refusalMessage(err, fallback);
}
