import { writable } from "svelte/store";

/**
 * A reply that an answer just given in this tab (an approval, a question, a form) carries on. The
 * server resumes it; the chat page only has to be following it.
 */
export const answeredReply = writable<{ conversationId: string; messageId: string } | null>(null);
