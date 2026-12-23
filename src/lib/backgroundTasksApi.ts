/** The chat's background tasks (ADR 0143), as the side pane reads and stops them. */

import type { z } from "zod";
import type {
	cancelTaskEndpoint,
	getSubAgentEndpoint,
	getTaskEndpoint,
	listTasksEndpoint,
} from "#lib/api/v3/tasks.ts";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
import type { BackgroundTaskDetail, BackgroundTaskView } from "#lib/types/BackgroundTask.ts";
import type { SubAgentTranscriptView } from "#lib/types/SubAgentTranscript.ts";

type TaskPage = z.output<typeof listTasksEndpoint.response>;
type TaskRead = z.output<typeof getTaskEndpoint.response>;
type SubAgentRead = z.output<typeof getSubAgentEndpoint.response>;
type ApiTask = z.output<typeof cancelTaskEndpoint.response>;

/** As many entries as a transcript keeps, so that one request reads it whole. */
const TRANSCRIPT_PAGE = 2000;

const conversation = (id: string) => `/conversations/${encodeURIComponent(id)}`;
const taskPath = (conversationId: string, taskId: string) =>
	`${conversation(conversationId)}/tasks/${encodeURIComponent(taskId)}`;
const subAgentPath = (conversationId: string, uuid: string) =>
	`${conversation(conversationId)}/subagents/${encodeURIComponent(uuid)}`;

/** `path` with its query, from `cursor` on. */
const paged = (path: string, limit: number, cursor: string | null) =>
	`${path}?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;

/** The entries of a transcript after its first page. */
async function rest<T extends TaskRead | SubAgentRead>(
	path: string,
	cursor: string | null
): Promise<T["transcript"]["items"]> {
	const items: T["transcript"]["items"] = [];
	while (cursor) {
		const page: T = await apiV3<T>(paged(path, TRANSCRIPT_PAGE, cursor));
		items.push(...page.transcript.items);
		cursor = page.transcript.nextCursor;
	}
	return items;
}

const view = (task: ApiTask) => task as BackgroundTaskView;

export async function listChatTasks(conversationId: string): Promise<BackgroundTaskView[]> {
	const tasks: BackgroundTaskView[] = [];
	let cursor: string | null = null;
	do {
		const page: TaskPage = await apiV3<TaskPage>(
			paged(`${conversation(conversationId)}/tasks`, 100, cursor)
		);
		tasks.push(...page.items.map(view));
		cursor = page.nextCursor;
	} while (cursor);
	return tasks;
}

export async function getChatTask(
	conversationId: string,
	taskId: string
): Promise<BackgroundTaskDetail> {
	const path = taskPath(conversationId, taskId);
	const { task, result, error, transcript } = await apiV3<TaskRead>(
		paged(path, TRANSCRIPT_PAGE, null)
	);
	const thread = [...transcript.items, ...(await rest<TaskRead>(path, transcript.nextCursor))];
	return {
		...view(task),
		...(result ? { result } : {}),
		...(error ? { error } : {}),
		thread: thread as BackgroundTaskDetail["thread"],
	};
}

export async function cancelChatTask(
	conversationId: string,
	taskId: string
): Promise<BackgroundTaskView> {
	return view(
		await apiV3<ApiTask>(`${taskPath(conversationId, taskId)}/cancel`, { method: "POST" })
	);
}

/**
 * Ask a working sub-agent's call to carry on as a background task ("Continue in background"):
 * `ok`, `gone` (it has finished, or is not working here), `limit` (the user has the most tasks
 * running at once) or `failed`.
 */
export async function moveSubAgentToBackground(
	conversationId: string,
	cardId: string
): Promise<"ok" | "gone" | "limit" | "failed"> {
	try {
		await apiV3(`${subAgentPath(conversationId, cardId)}/background`, { method: "POST" });
		return "ok";
	} catch (err) {
		if (err instanceof ApiV3Error && err.status === 404) return "gone";
		if (err instanceof ApiV3Error && err.status === 409) return "limit";
		return "failed";
	}
}

/**
 * What a sub-agent did; null when nothing was kept for it. With `since` (the `updatedAt` already
 * held), "unchanged" when there is nothing newer.
 */
export async function getSubAgentTranscript(
	conversationId: string,
	uuid: string,
	since?: Date
): Promise<SubAgentTranscriptView | "unchanged" | null> {
	const path = subAgentPath(conversationId, uuid);
	const query = since ? `&since=${encodeURIComponent(since.toISOString())}` : "";
	let read: SubAgentRead;
	try {
		read = await apiV3<SubAgentRead>(`${paged(path, TRANSCRIPT_PAGE, null)}${query}`);
	} catch (err) {
		if (err instanceof ApiV3Error && err.status === 404) return null;
		throw err;
	}
	if (read.unchanged) return "unchanged";
	const { subAgent, transcript } = read;
	const entries = [...transcript.items, ...(await rest<SubAgentRead>(path, transcript.nextCursor))];
	return {
		uuid: subAgent.uuid,
		messageId: subAgent.messageId,
		title: subAgent.title,
		model: subAgent.model,
		...(subAgent.kind === "research" ? { preset: "research" as const } : {}),
		status: subAgent.status as SubAgentTranscriptView["status"],
		truncated: subAgent.truncated,
		// The first page's time: a change while the rest was read makes the next read fetch it.
		createdAt: new Date(subAgent.createdAt),
		updatedAt: new Date(subAgent.updatedAt),
		entries: entries as SubAgentTranscriptView["entries"],
	};
}

/** Ask for a change that answers nothing worth reading. "busy": it is still working (409). */
async function change(path: string, archived: boolean): Promise<"ok" | "busy"> {
	try {
		await apiV3(path, { method: "PATCH", body: { archived } });
	} catch (err) {
		if (err instanceof ApiV3Error && err.status === 409) return "busy";
		throw err;
	}
	return "ok";
}

/** Take a finished task or helper off the list, or put it back. */
export const archiveChatTask = (conversationId: string, taskId: string, archived: boolean) =>
	change(taskPath(conversationId, taskId), archived);
export const archiveSubAgent = (conversationId: string, uuid: string, archived: boolean) =>
	change(subAgentPath(conversationId, uuid), archived);

/** One that is not there any more (deleted in another tab) is deleted. */
async function remove(path: string): Promise<"ok" | "busy"> {
	try {
		await apiV3(path, { method: "DELETE" });
	} catch (err) {
		if (err instanceof ApiV3Error && err.status === 409) return "busy";
		if (!(err instanceof ApiV3Error && err.status === 404)) throw err;
	}
	return "ok";
}

/** Delete a finished task or helper with its transcript. */
export const deleteChatTask = (conversationId: string, taskId: string) =>
	remove(taskPath(conversationId, taskId));
export const deleteSubAgent = (conversationId: string, uuid: string) =>
	remove(subAgentPath(conversationId, uuid));
