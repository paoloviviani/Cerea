import type { ReasoningEffort as Effort } from "#lib/utils/reasoningEfforts.ts";
import { browser } from "$app/env";
import type { Message } from "#lib/types/Message.ts";
import type { PlanState } from "#lib/types/Plan.ts";
import type { TurnStateSnapshot } from "#lib/types/TurnState.ts";

// Payload shape of GET /api/v2/conversations/[id] (post superjson-parse),
// shared by the page load and the create-conversation seed.
export interface ConversationData {
	messages: Message[];
	title: string;
	model: string;
	preprompt?: string;
	rootMessageId?: string;
	id: string;
	updatedAt: Date;
	modelId: string;
	/** Per-chat web-search state; absent means "inherit defaults at turn time". */
	webSearch?: boolean;
	/** Chat-local override of the tool-approval policy (ADR 0075); absent means "inherit the setting". */
	toolApprovalOverride?: "always-allow" | "manual";
	reasoningEffort?: Effort;
	/** Owning project, when created under one. */
	projectId?: string;
	/** That project's name, when the viewer can still read it; the way back to it. */
	projectName?: string;
	/** Project defaults for seeding per-chat state on first open. */
	projectDefaults?: { defaultWebSearch?: boolean };
	plan?: PlanState;
	prunedArtifactVersions?: string[];
	archivedSubAgents?: string[];
	deletedSubAgents?: string[];
	/** Bases attached to this conversation, resolved to names for the composer. */
	knowledgeBases?: { id: string; name: string }[];
	turnState?: TurnStateSnapshot;
}

// One-shot handoff of the conversation payload embedded in the create
// response: POST /conversation seeds it, and the very next load of that
// conversation consumes (and deletes) it, skipping the GET that otherwise
// sits between conversation creation and the first generation request.
//
// Deliberately NOT a cache: an entry lives for the milliseconds between
// goto() and the page load, is read at most once, and every later load of
// the conversation always fetches fresh data. That keeps this immune to the
// staleness classes a real cache has to manage (deletes from other tabs,
// invalidation ordering, session changes).
//
// Browser-only: module state on the server is shared across requests.
const pending = new Map<string, ConversationData>();

// An entry is only orphaned if the goto() after create never happens (e.g.
// navigation error); keep the map bounded anyway.
const MAX_ENTRIES = 2;

export function seedPendingConversation(id: string, data: ConversationData): void {
	if (!browser) return;
	pending.set(id, data);
	if (pending.size > MAX_ENTRIES) {
		const oldest = pending.keys().next().value;
		if (oldest !== undefined) pending.delete(oldest);
	}
}

/** Returns the seeded payload at most once, deleting it on read. */
export function takePendingConversation(id: string): ConversationData | undefined {
	if (!browser) return undefined;
	const data = pending.get(id);
	pending.delete(id);
	return data;
}
