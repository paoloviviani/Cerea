/**
 * Which conversation a gateway request belongs to, so that an alias with several targets keeps
 * the chat on one of them and its provider's prompt cache is used.
 *
 * A header, not the body's `prompt_cache_key`: the gateway never forwards the caller's headers to
 * providers, whereas body fields can go on to them.
 */
import { createHash } from "node:crypto";

export const SESSION_HEADER = "x-session-id";

/** The header for a call of this conversation; nothing when the call has none. */
export function sessionHeader(
	conversationId: { toString(): string } | string | undefined
): Record<string, string> {
	return conversationId ? { [SESSION_HEADER]: conversationId.toString() } : {};
}

/**
 * A sub-agent run's own session, so that it does not move the chat's. It is named by the call that
 * started it, which a resumed run keeps. Hashed: that id comes from the model and may hold
 * characters, or a length, that a header cannot carry. Without a conversation the value is `null`,
 * which removes the client's default header from the request.
 */
export function subAgentSessionHeader(
	conversationId: { toString(): string } | undefined,
	toolCallId: string
): Record<string, string | null> {
	if (!conversationId) return { [SESSION_HEADER]: null };
	const run = createHash("sha256").update(toolCallId).digest("hex").slice(0, 16);
	return { [SESSION_HEADER]: `${conversationId}:${run}` };
}
