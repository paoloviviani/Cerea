/**
 * The sub-agents of a chat, as its messages record them: the card, the side pane's list and the
 * transcript view read one and the same state from here.
 */

import type { Message } from "#lib/types/Message.ts";
import {
	MessageUpdateType,
	type MessageSubAgentUpdate,
	type MessageToolUpdate,
	type SubAgentStatus,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import { isMessageToolErrorUpdate, isMessageToolResultUpdate } from "./messageUpdates";

export type SubAgentPhase = "working" | "waiting" | "done" | "failed" | "stopped" | "background";

/** Context key set by the chat surface of the chat's owner: there, a transcript can be opened. */
export const SUBAGENT_TRANSCRIPTS = Symbol("subagent-transcripts");

/** Why the delegate or research call failed, from its own updates. */
export const subAgentFailure = (tool: MessageToolUpdate[]): string | undefined =>
	tool.find(isMessageToolErrorUpdate)?.message;

/** The call's answer, from its own updates. */
export function subAgentAnswer(
	status: SubAgentStatus,
	tool: MessageToolUpdate[]
): string | undefined {
	// A call moved to the background returns a note for the assistant, not an answer.
	if (status === "background") return undefined;
	for (const entry of tool) {
		if (isMessageToolResultUpdate(entry) && entry.result.status === ToolResultStatus.Success) {
			return entry.result.outputs
				.map((out) => (typeof out["text"] === "string" ? (out["text"] as string) : ""))
				.join("");
		}
	}
	return undefined;
}

/**
 * Where a sub-agent stands. One still "running" in a message nobody is streaming (the turn was cut
 * off, or this is a reload of one) is not working: it reads as stopped.
 */
export function subAgentPhase(
	status: SubAgentStatus,
	answer: string | undefined,
	failure: string | undefined,
	loading: boolean
): SubAgentPhase {
	if (status === "background") return "background";
	if (answer !== undefined || status === "done") return "done";
	if (failure !== undefined && status !== "stopped") return "failed";
	if (status === "failed") return "failed";
	if (status === "stopped") return "stopped";
	// Paused on an approval: the turn is parked on the card, so nothing is streaming, and it is
	// waiting rather than cut off (ADR 0147).
	if (status === "waiting") return "waiting";
	return loading ? "working" : "stopped";
}

export interface SubAgentRow {
	uuid: string;
	title: string;
	model: string;
	preset?: "research";
	phase: SubAgentPhase;
	activity?: string;
	steps: MessageSubAgentUpdate["steps"];
	answer?: string;
	failure?: string;
}

/**
 * Every sub-agent on the visible message path, newest first. `loading` says whether the last
 * message is being streamed. Ones moved to the background are included, marked as such.
 */
export function collectSubAgents(
	messages: Array<Pick<Message, "updates">>,
	loading: boolean
): SubAgentRow[] {
	const found = new Map<string, SubAgentRow>();
	messages.forEach((message, index) => {
		const updates = message.updates ?? [];
		const toolOf = new Map<string, MessageToolUpdate[]>();
		for (const update of updates) {
			if (update.type !== MessageUpdateType.Tool) continue;
			const list = toolOf.get(update.uuid);
			if (list) list.push(update);
			else toolOf.set(update.uuid, [update]);
		}
		const streaming = loading && index === messages.length - 1;
		for (const update of updates) {
			if (update.type !== MessageUpdateType.SubAgent) continue;
			const tool = toolOf.get(update.uuid) ?? [];
			const answer = subAgentAnswer(update.status, tool);
			const failure = subAgentFailure(tool);
			found.set(update.uuid, {
				uuid: update.uuid,
				title: update.title,
				model: update.model,
				...(update.preset ? { preset: update.preset } : {}),
				phase: subAgentPhase(update.status, answer, failure, streaming),
				...(update.activity ? { activity: update.activity } : {}),
				steps: update.steps,
				...(answer !== undefined ? { answer } : {}),
				...(failure !== undefined ? { failure } : {}),
			});
		}
	});
	return [...found.values()].reverse();
}
