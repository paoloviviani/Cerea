/**
 * What `/api/v3/agents`' transcript routes ask of a computer: a page of the messages the stream
 * also builds, from the same frames.
 */
import type { AgentMessage, AgentSubagent, AgentUpdate } from "#lib/api/v3/agentTimeline.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import {
	joinedThinking,
	newThinkingState,
	snapshotToUpdates,
	transcriptMessagesToUpdates,
} from "#lib/server/code/machineTimeline.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toSubagent } from "#lib/server/code/panel/mappers.ts";
import { primeRelayCards } from "#lib/server/code/relay/cards.ts";
import { userFiles } from "#lib/server/code/timelineBridge.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import type { Transcript } from "#lib/types/machineProtocol.ts";
import { ApiProblem } from "./problem.ts";
import { AgentTranscript, agentImageUrl } from "./serialize/agentTimeline.ts";

export const canPage = (device: Pick<CodeDevice, "backends">) =>
	device.backends.some((b) => b.capabilities.historyPaging === true);

export async function agentMessages({
	device,
	deviceId,
	link,
	agentId,
	before,
	limit,
	web,
}: {
	device: CodeDevice;
	deviceId: string;
	link: MachineLink;
	agentId: string;
	before?: string;
	limit: number;
	web: boolean;
}): Promise<{ items: AgentMessage[]; hasMore: boolean; before?: string }> {
	const imageUrl = agentImageUrl(deviceId, agentId);
	const transcript = new AgentTranscript({ sessionId: agentId, web });
	let messages: Transcript["messages"];
	let updates: AgentStreamUpdate[];
	let older: { hasMore?: boolean; before?: string };
	if (before !== undefined) {
		const page = await callOp(() => link.sessionHistory({ sessionId: agentId, before, limit }));
		messages = page.messages ?? [];
		updates = joinedThinking(transcriptMessagesToUpdates({ messages }, imageUrl));
		// Older messages take nothing more.
		updates.push({ type: MessageUpdateType.TurnState, state: "done", serverNow: Date.now() });
		older = page;
	} else {
		const sync = await callOp(() =>
			link.sessionSync({ sessionId: agentId, ...(canPage(device) ? { limit } : {}) })
		);
		const snapshot = "snapshot" in sync ? sync.snapshot : undefined;
		messages = snapshot?.messages ?? [];
		await primeRelayCards(deviceId, snapshot?.permissions ?? []);
		updates = snapshot
			? snapshotToUpdates(snapshot, imageUrl, agentId, newThinkingState(), true)
			: [];
		older = snapshot ?? {};
	}
	const withFiles = userFiles(deviceId, agentId);
	transcript.describe(messages);
	const frames = [];
	for (const update of updates) frames.push({ update: await withFiles(update) });
	await transcript.apply(frames);
	return {
		items: transcript.messages(),
		hasMore: older.hasMore === true,
		...(older.hasMore && older.before ? { before: older.before } : {}),
	};
}

/** Older pages are read this many at a time to reach a message. */
const LOOKBACK_PAGE = 100;

/** One tool call's or background task's updates, whole, from what the computer holds. */
export async function agentToolUpdates({
	device,
	deviceId,
	link,
	agentId,
	messageId,
	id,
	web,
}: {
	device: CodeDevice;
	deviceId: string;
	link: MachineLink;
	agentId: string;
	messageId: string;
	id: string;
	web: boolean;
}): Promise<AgentUpdate[]> {
	const sync = await callOp(() =>
		link.sessionSync({
			sessionId: agentId,
			...(canPage(device) ? { limit: LOOKBACK_PAGE } : {}),
		})
	);
	const snapshot = "snapshot" in sync ? sync.snapshot : undefined;
	let messages = snapshot?.messages ?? [];
	let before = snapshot?.hasMore ? snapshot.before : undefined;
	// Back to the message, keeping what came after it: a background task ends in a later one.
	while (before !== undefined && !messages.some(({ message }) => message.id === messageId)) {
		const cursor = before;
		const page = await callOp(() =>
			link.sessionHistory({ sessionId: agentId, before: cursor, limit: LOOKBACK_PAGE })
		);
		messages = [...(page.messages ?? []), ...messages];
		before = page.hasMore && page.messages?.length ? page.before : undefined;
	}
	const transcript = new AgentTranscript({ sessionId: agentId, web, full: true });
	const updates = transcriptMessagesToUpdates({ messages }, agentImageUrl(deviceId, agentId));
	await transcript.apply(updates.map((update) => ({ update })));
	const found = transcript
		.messages()
		.find((message) => message.id === messageId)
		?.updates.filter(
			(update) => update.id === id && (update.type === "tool" || update.type === "backgroundTask")
		);
	if (!found?.length) throw new ApiProblem("not_found", "No such tool call in this message.");
	return found;
}

export async function agentSubagents(link: MachineLink, agentId: string): Promise<AgentSubagent[]> {
	const { sessions } = await callOp(() => link.sessionChildren({ sessionId: agentId }));
	return sessions.map((session) => {
		const { id, title, status, createdAt, updatedAt, toolCallId, provider } = toSubagent(session);
		return {
			id,
			title: title ?? undefined,
			status,
			createdAt,
			updatedAt,
			toolCallId: toolCallId ?? undefined,
			engineId: provider,
		};
	});
}
