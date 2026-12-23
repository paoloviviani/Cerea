import type { Message } from "#lib/types/Message.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { SessionRef } from "#lib/stores/codeNeedsYou.svelte.ts";

/**
 * The coding-agent sessions a conversation started or prompted (ADR 0106),
 * read from the `agentSession` updates its messages keep: one entry per
 * session, in first-seen order. A session the chat deleted is left out.
 */
export function agentSessionsOf(messages: Message[]): SessionRef[] {
	const seen = new Set<string>();
	const out: SessionRef[] = [];
	for (const message of messages) {
		for (const update of message.updates ?? []) {
			if (update.type !== MessageUpdateType.AgentSession) continue;
			const key = `${update.deviceId}:${update.sessionId}`;
			if (update.action === "deleted") {
				const at = out.findIndex((r) => `${r.deviceId}:${r.sessionId}` === key);
				if (at >= 0) out.splice(at, 1);
			}
			if (seen.has(key) || update.action === "deleted") continue;
			seen.add(key);
			out.push({ deviceId: update.deviceId, sessionId: update.sessionId });
		}
	}
	return out;
}
