/**
 * What `/api/v3/agents`' transcript routes ask of a computer: a page of the messages the stream
 * also builds, from the same frames.
 */
import type { AgentMessage, AgentSubagent, AgentUpdate } from "#lib/api/v3/agentTimeline.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import {
	joinedThinking,
	newThinkingState,
	parseBackgroundTaskXml,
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
}): Promise<{
	items: AgentMessage[];
	hasMore: boolean;
	before?: string;
	web?: Record<string, unknown>;
}> {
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
	// The turn's state is told apart from the messages: the web's cards show it on the answer.
	const turn =
		web && before === undefined
			? updates.findLast((update) => update.type === MessageUpdateType.TurnState)
			: undefined;
	return {
		items: transcript.messages(),
		hasMore: older.hasMore === true,
		...(older.hasMore && older.before ? { before: older.before } : {}),
		...(turn ? { web: { turn } } : {}),
	};
}

/** A tool call is looked for this many messages at a time, on the page asked for and a few older. */
const LOOKBACK_PAGE = 100;
const LOOKBACK_PAGES = 5;
/** What is read from the computer for one call stops here, as JSON characters. */
const LOOKBACK_BYTES = 32 * 1024 * 1024;

type Messages = Transcript["messages"];

/** What tells that the background task `id` ended, without the messages around it. */
const taskEnds = (messages: Messages, id: string): Messages =>
	messages.flatMap(({ message, parts }) => {
		const ends = (parts ?? []).filter(
			(part) =>
				part.type === "text" && part.synthetic && parseBackgroundTaskXml(part.text)?.id === id
		);
		return ends.length ? [{ message, parts: ends }] : [];
	});

/** One tool call's or background task's updates, whole, from what the computer holds. */
export async function agentToolUpdates({
	device,
	deviceId,
	link,
	agentId,
	messageId,
	id,
	before,
	web,
	signal,
}: {
	device: CodeDevice;
	deviceId: string;
	link: MachineLink;
	agentId: string;
	messageId: string;
	id: string;
	before?: string;
	web: boolean;
	signal?: AbortSignal;
}): Promise<AgentUpdate[]> {
	const holds = (messages: Messages) => messages.some(({ message }) => message.id === messageId);
	const sync = await callOp(() =>
		link.sessionSync({
			sessionId: agentId,
			...(canPage(device) ? { limit: LOOKBACK_PAGE } : {}),
		})
	);
	const snapshot = "snapshot" in sync ? sync.snapshot : undefined;
	let messages = snapshot?.messages ?? [];
	// Of the pages passed, only what ends the task asked for is kept: it ends in a later message.
	let ends: Messages = [];
	let read = 0;
	let cursor = before ?? (snapshot?.hasMore ? snapshot.before : undefined);
	for (let page = 0; !holds(messages); page++) {
		read += JSON.stringify(messages).length;
		ends = [...taskEnds(messages, id), ...ends];
		messages = [];
		if (cursor === undefined || page === LOOKBACK_PAGES || read > LOOKBACK_BYTES) break;
		if (signal?.aborted) break;
		const previous = cursor;
		const older = await callOp(() =>
			link.sessionHistory({ sessionId: agentId, before: previous, limit: LOOKBACK_PAGE })
		);
		messages = older.messages ?? [];
		cursor = older.hasMore && older.before !== previous ? older.before : undefined;
	}
	if (!holds(messages)) {
		throw new ApiProblem(
			"not_found",
			cursor === undefined
				? "No such tool call in this message."
				: "Not in the messages looked at: pass `before` of the page that holds the message."
		);
	}
	const transcript = new AgentTranscript({ sessionId: agentId, web, full: true });
	const updates = joinedThinking(
		transcriptMessagesToUpdates(
			{ messages: [...messages, ...ends] },
			agentImageUrl(deviceId, agentId)
		)
	);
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
