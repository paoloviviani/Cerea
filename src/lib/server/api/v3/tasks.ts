/** Sub-agents and background tasks, as `/api/v3` answers them. */
import type { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { getTask, parseTaskId, toView } from "#lib/server/backgroundTasks/store.ts";
import { toDetail } from "#lib/server/backgroundTasks/view.ts";
import { transcriptUnchanged } from "#lib/server/subAgentTranscripts/unchanged.ts";
import type { SubAgentTranscript, TranscriptEntry } from "#lib/types/SubAgentTranscript.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { ApiProblem } from "./problem.ts";

const position = z.object({ i: z.number().int().min(0) });

/** A page of an array that only grows at its end. */
export function slicePage<T>(list: string, all: T[], query: { cursor?: string; limit: number }) {
	const from = query.cursor ? decodeCursor(list, position, query.cursor).i : 0;
	const end = from + query.limit;
	return {
		items: all.slice(from, end),
		nextCursor: end < all.length ? encodeCursor(list, position, { i: end }) : null,
	};
}

export const subAgentView = (row: Omit<SubAgentTranscript, "entries" | "_id">) => ({
	uuid: row.uuid,
	messageId: row.messageId,
	title: row.title,
	model: row.model,
	kind: row.preset === "research" ? ("research" as const) : ("delegate" as const),
	status: row.status,
	truncated: Boolean(row.truncated),
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
});

export async function listSubAgents(
	conversationId: ObjectId,
	query: { cursor?: string; limit: number }
) {
	const rows = await collections.subAgentTranscripts
		.find({ conversationId }, { projection: { entries: 0 } })
		.sort({ createdAt: 1, uuid: 1 })
		.toArray();
	const page = slicePage("subagents", rows, query);
	return { ...page, items: page.items.map(subAgentView) };
}

export async function readSubAgent(
	conversationId: ObjectId,
	uuid: string,
	query: { cursor?: string; limit: number; since?: string }
) {
	const key = { conversationId, uuid };
	if (query.since && (await transcriptUnchanged(key, Date.parse(query.since)))) {
		const held = await collections.subAgentTranscripts.findOne(key, {
			projection: { entries: 0 },
		});
		if (held) {
			return {
				subAgent: subAgentView(held),
				transcript: { items: [], nextCursor: null },
				unchanged: true,
			};
		}
	}
	const row = await collections.subAgentTranscripts.findOne(key);
	if (!row) throw new ApiProblem("not_found", "Transcript not found.");
	return {
		subAgent: subAgentView(row),
		transcript: slicePage<TranscriptEntry>("transcript", row.entries, query),
	};
}

export async function taskOf(userId: ObjectId, conversationId: ObjectId, id: string) {
	const taskId = parseTaskId(id);
	const task = taskId ? await getTask(userId, taskId) : null;
	if (!task || !task.conversationId.equals(conversationId)) {
		throw new ApiProblem("not_found", "Task not found.");
	}
	return task;
}

export async function readTask(
	userId: ObjectId,
	conversationId: ObjectId,
	id: string,
	query: { cursor?: string; limit: number }
) {
	const task = await taskOf(userId, conversationId, id);
	const detail = toDetail(task);
	return {
		task: toView(task),
		result: detail.result,
		error: detail.error,
		transcript: slicePage("task", detail.thread, query),
	};
}
