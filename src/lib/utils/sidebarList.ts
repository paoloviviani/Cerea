/**
 * The sidebar's one list: chats (project chats included) and the agent sessions that no chat
 * started, newest first under the chat list's date headings.
 */
import type { ConvSidebar } from "#lib/types/ConvSidebar.ts";
import type { CodeAgentSession, CodeWorkspace } from "#lib/types/CodeAgent.ts";
import {
	activityTime,
	groupConversations,
	type ConversationGroup,
} from "#lib/utils/conversationGroups.ts";
import { spawnChain, topLevelSessions } from "#lib/utils/sessionMark.ts";

/**
 * A session older than this is not listed (all of them are under Computers): the link to the chat
 * that started a session expires 30 days after its last prompt, so an older chat session would
 * otherwise turn up here as standalone.
 */
export const SESSION_LIST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface SidebarMachine {
	id: string;
	name: string;
	online: boolean;
	cloud: boolean;
	agents: CodeAgentSession[];
	workspaces: CodeWorkspace[];
}

export interface SidebarSession {
	machine: SidebarMachine;
	session: CodeAgentSession;
}

export type SidebarRow =
	| { key: string; kind: "heading"; group: ConversationGroup }
	| { key: string; kind: "chat"; conv: ConvSidebar }
	| ({ key: string; kind: "session" } & SidebarSession);

interface Item {
	updatedAt: Date;
	lastActivityAt?: Date;
	row: Exclude<SidebarRow, { kind: "heading" }>;
}

export function buildSidebarList(input: {
	chats: ConvSidebar[];
	/** False while more chat pages exist. */
	chatsComplete: boolean;
	machines: SidebarMachine[];
	/** Whether a session, as `${deviceId}:${sessionId}`, is known to belong to no chat: `chain` is
	 * it and the sessions it came from (`spawnChain`). */
	standalone: (key: string, chain: string[]) => boolean;
	/** A session waiting for the user is listed even before its chat page is loaded. */
	needsYou?: (deviceId: string, sessionId: string) => boolean;
	now?: Date;
}): SidebarRow[] {
	const now = input.now ?? new Date();
	const items: Item[] = input.chats.map((conv) => ({
		updatedAt: conv.updatedAt,
		lastActivityAt: conv.lastActivityAt,
		row: { key: `conv:${String(conv.id)}`, kind: "chat", conv },
	}));
	// While more chat pages exist, a session older than the oldest chat loaded waits for its page,
	// so that the order never has to be corrected afterwards. One that needs the user never waits.
	const oldest = now.getTime() - SESSION_LIST_WINDOW_MS;
	const loaded =
		input.chatsComplete || items.length === 0 ? 0 : Math.min(...items.map(activityTime));
	for (const machine of input.machines) {
		for (const session of topLevelSessions(machine.agents)) {
			const updatedAt = new Date(session.updatedAt ?? 0);
			if (!(updatedAt.getTime() >= oldest)) continue;
			if (updatedAt.getTime() < loaded && !input.needsYou?.(machine.id, session.id)) continue;
			const key = `${machine.id}:${session.id}`;
			if (!input.standalone(key, spawnChain(machine.id, session.id, machine.agents))) continue;
			items.push({ updatedAt, row: { key: `agent:${key}`, kind: "session", machine, session } });
		}
	}
	items.sort((a, b) => activityTime(b) - activityTime(a));
	return Object.entries(groupConversations(items, now)).flatMap(([group, rows]) =>
		rows.length
			? [
					{ key: `group:${group}`, kind: "heading" as const, group: group as ConversationGroup },
					...rows.map((item) => item.row),
				]
			: []
	);
}
