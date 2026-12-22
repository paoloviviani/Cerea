/** The chat's background tasks (ADR 0143), as the side pane reads and stops them. */

import superjson from "superjson";
import { base } from "#lib/utils/base.ts";
import type { BackgroundTaskDetail, BackgroundTaskView } from "#lib/types/BackgroundTask.ts";
import type { SubAgentTranscriptView } from "#lib/types/SubAgentTranscript.ts";

async function read<T>(response: Response): Promise<T> {
	const text = await response.text();
	if (!response.ok) throw new Error(`status ${response.status}`);
	return superjson.parse<T>(text);
}

const root = (conversationId: string) =>
	`${base}/api/v2/conversations/${encodeURIComponent(conversationId)}/tasks`;

export async function listChatTasks(conversationId: string): Promise<BackgroundTaskView[]> {
	const body = await read<{ tasks?: BackgroundTaskView[] }>(await fetch(root(conversationId)));
	return Array.isArray(body.tasks) ? body.tasks : [];
}

export async function getChatTask(
	conversationId: string,
	taskId: string
): Promise<BackgroundTaskDetail> {
	return (
		await read<{ task: BackgroundTaskDetail }>(
			await fetch(`${root(conversationId)}/${encodeURIComponent(taskId)}`)
		)
	).task;
}

export async function cancelChatTask(
	conversationId: string,
	taskId: string
): Promise<BackgroundTaskView> {
	return (
		await read<{ task: BackgroundTaskView }>(
			await fetch(`${root(conversationId)}/${encodeURIComponent(taskId)}/cancel`, {
				method: "POST",
			})
		)
	).task;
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
		const res = await fetch(
			`${base}/api/v2/conversations/${encodeURIComponent(conversationId)}/subagents/${encodeURIComponent(cardId)}/background`,
			{ method: "POST" }
		);
		if (res.ok) return "ok";
		if (res.status === 404) return "gone";
		if (res.status === 409) return "limit";
		return "failed";
	} catch {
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
	const query = since ? `?since=${since.getTime()}` : "";
	const response = await fetch(
		`${base}/api/v2/conversations/${encodeURIComponent(conversationId)}/subagents/${encodeURIComponent(uuid)}${query}`
	);
	if (response.status === 404) return null;
	const body = await read<{ transcript?: SubAgentTranscriptView; unchanged?: true }>(response);
	return body.unchanged ? "unchanged" : (body.transcript ?? null);
}

/** Ask for a change that answers nothing worth reading. "busy": it is still working (409). */
async function change(url: string, init: RequestInit): Promise<"ok" | "busy"> {
	const response = await fetch(url, init);
	if (response.status === 409) return "busy";
	if (!response.ok) throw new Error(`status ${response.status}`);
	return "ok";
}

const archiving = (archived: boolean): RequestInit => ({
	method: "PATCH",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ archived }),
});

const taskUrl = (conversationId: string, taskId: string) =>
	`${root(conversationId)}/${encodeURIComponent(taskId)}`;
const subAgentUrl = (conversationId: string, uuid: string) =>
	`${base}/api/v2/conversations/${encodeURIComponent(conversationId)}/subagents/${encodeURIComponent(uuid)}`;

/** Take a finished task or helper off the list, or put it back. */
export const archiveChatTask = (conversationId: string, taskId: string, archived: boolean) =>
	change(taskUrl(conversationId, taskId), archiving(archived));
export const archiveSubAgent = (conversationId: string, uuid: string, archived: boolean) =>
	change(subAgentUrl(conversationId, uuid), archiving(archived));

/** One that is not there any more (deleted in another tab) is deleted. */
async function remove(url: string): Promise<"ok" | "busy"> {
	const response = await fetch(url, { method: "DELETE" });
	if (response.status === 409) return "busy";
	if (!response.ok && response.status !== 404) throw new Error(`status ${response.status}`);
	return "ok";
}

/** Delete a finished task or helper with its transcript. */
export const deleteChatTask = (conversationId: string, taskId: string) =>
	remove(taskUrl(conversationId, taskId));
export const deleteSubAgent = (conversationId: string, uuid: string) =>
	remove(subAgentUrl(conversationId, uuid));
