import { getContext, setContext } from "svelte";
import type { MessageAgentSessionUpdate } from "#lib/types/MessageUpdate.ts";

/**
 * What the chat that owns a session card tells it. Only ChatWindow sets this: a card
 * anywhere else is a record, with nothing to answer and nothing to follow.
 */
export interface AgentSessionChat {
	/** Whether this card is the newest of its session on the shown path. */
	isLatest(update: MessageAgentSessionUpdate): boolean;
}

const KEY = Symbol("agentSessionChat");

export function setAgentSessionChat(chat: AgentSessionChat): void {
	setContext(KEY, chat);
}

export function getAgentSessionChat(): AgentSessionChat | undefined {
	return getContext<AgentSessionChat | undefined>(KEY);
}
