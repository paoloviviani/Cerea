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
