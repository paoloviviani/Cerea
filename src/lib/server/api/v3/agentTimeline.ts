/**
 * What `/api/v3/agents`' transcript routes ask of a computer: a page of the messages the stream
 * also builds, from the same frames.
 */
import type { AgentMessage, AgentSubagent } from "#lib/api/v3/agentTimeline.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import {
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
		updates = transcriptMessagesToUpdates({ messages }, imageUrl);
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
		updates = snapshot ? snapshotToUpdates(snapshot, imageUrl, agentId, newThinkingState()) : [];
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
