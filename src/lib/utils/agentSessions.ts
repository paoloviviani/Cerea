import type { Message } from "#lib/types/Message.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";

/**
 * The coding-agent sessions one conversation started or prompted, for the
 * side pane's "Agent sessions" section (ADR 0106).
 *
 * The source is the conversation's own messages (`agent_start` and
 * `agent_send` store an `AgentSession` update with the message), not the
 * `agentSessionChats` collection: that row expires 30 days after the last
 * prompt, the stored update does not, so the list survives it. The messages
 * are the owner's own conversation, so ownership is the chat's: nothing here
 * reads another user's sessions. Like the other pane items, a session whose
 * message is off the visible path (a branch switch, an edit) drops out.
 *
 * One row per session (device + session id), however many times the chat
 * prompted it: the newest message's title and the time of the last prompt.
 * A session the chat deleted has no row. Newest first.
 */
export interface ChatAgentSession {
	deviceId: string;
	workspaceId: string;
	sessionId: string;
	title: string;
	device: string;
	workspace: string;
	/** Whether this chat started it, rather than only sent it a message. */
	started: boolean;
	/** When the chat last started or prompted it (ISO), or "" when the message has no time. */
	at: string;
}

export function collectAgentSessions(
	messages: Array<Pick<Message, "updates" | "createdAt" | "updatedAt">>
): ChatAgentSession[] {
	const found = new Map<string, ChatAgentSession>();
	for (const message of messages) {
		for (const update of message.updates ?? []) {
			if (update.type !== MessageUpdateType.AgentSession) continue;
			// "ended" cards are the chat being told, not a prompt of its own.
			const prompted = update.action !== "ended";
			const key = `${update.deviceId}:${update.sessionId}`;
			// Deleted by the chat: no row to show for it.
			if (update.action === "deleted") {
				found.delete(key);
				continue;
			}
			const previous = found.get(key);
			const stamp = message.updatedAt ?? message.createdAt;
			const at = stamp ? new Date(stamp).toISOString() : "";
			found.set(key, {
				deviceId: update.deviceId,
				workspaceId: update.workspaceId,
				sessionId: update.sessionId,
				title: update.title || previous?.title || "",
				device: update.labels?.device ?? previous?.device ?? "",
				workspace: update.labels?.workspace ?? previous?.workspace ?? "",
				started: update.action === "started" || (previous?.started ?? false),
				at: prompted || !previous ? at : previous.at,
			});
		}
	}
	return [...found.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
