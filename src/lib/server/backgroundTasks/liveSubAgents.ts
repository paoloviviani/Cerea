/**
 * The sub-agents (`delegate`, `research`) that are working right now in this process, so a user
 * can ask one to carry on in the background (ADR 0143): the card's "Continue in background"
 * button reaches the running call by its card id. No imports on purpose: `delegateTool.ts` uses
 * it, and the code that moves a sub-agent to the background (`handoff.ts`) imports the tool.
 */

export type HandoffAnswer =
	{ ok: true } | { ok: false; reason: "limit" | "gone"; message?: string };

export interface LiveSubAgent {
	/** The card's id (the tool call's uuid). */
	uuid: string;
	userId?: string;
	conversationId?: string;
	/**
	 * Ask the call to stop and become a background task. Resolves once it is on its way.
	 * `appSession`: the app that asked, which then holds the task of a turn no app started.
	 */
	handoff(appSession?: string): Promise<HandoffAnswer>;
}

const live = new Map<string, LiveSubAgent>();

export function registerLiveSubAgent(agent: LiveSubAgent): void {
	live.set(agent.uuid, agent);
}

export function unregisterLiveSubAgent(uuid: string, agent: LiveSubAgent): void {
	if (live.get(uuid) === agent) live.delete(uuid);
}

/** Ask a working sub-agent of this user's chat to carry on in the background. */
export async function requestHandoff(
	uuid: string,
	who: { userId: string; conversationId: string; appSession?: string }
): Promise<HandoffAnswer> {
	const agent = live.get(uuid);
	// Not this user's, not this chat's, or not working here: all read as gone.
	if (!agent || agent.userId !== who.userId || agent.conversationId !== who.conversationId) {
		return { ok: false, reason: "gone" };
	}
	return agent.handoff(who.appSession);
}
