import type { Message } from "#lib/types/Message.ts";

/**
 * A user-role message the user did not write: a wake's header (the server's, with titles a model
 * chose) or another chat's hand-off. Nothing in it is trusted as theirs.
 */
export const notTheUsers = (origin: Message["origin"]): boolean =>
	origin === "wake" || origin === "chat";
