import { deleteTaskEndpoint, getTaskEndpoint, updateTaskEndpoint } from "#lib/api/v3/tasks.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId, signedIn } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { readTask, taskOf } from "#lib/server/api/v3/tasks.ts";
import { deleteTask, setTaskArchived, toView } from "#lib/server/backgroundTasks/store.ts";

const working = () => new ApiProblem("conflict", "This task is working");

/** The caller's own task in this chat, or a 404. */
async function ownTask(locals: App.Locals, { id, taskId }: { id: string; taskId: string }) {
	const user = signedIn(locals);
	const task = await taskOf(user._id, await ownedConversationId(locals, id), taskId);
	return { userId: user._id, task };
}

export const GET = apiRoute(getTaskEndpoint, async ({ locals, params, query }) => {
	const user = signedIn(locals);
	return readTask(user._id, await ownedConversationId(locals, params.id), params.taskId, query);
});

export const PATCH = apiRoute(updateTaskEndpoint, async ({ locals, params, body }) => {
	const { userId, task } = await ownTask(locals, params);
	const updated = await setTaskArchived(userId, task._id, body.archived);
	if (!updated) throw working();
	return toView(updated);
});

export const DELETE = apiRoute(deleteTaskEndpoint, async ({ locals, params }) => {
	const { userId, task } = await ownTask(locals, params);
	if (!(await deleteTask(userId, task._id))) throw working();
	return undefined;
});

export const fallback = apiMethodNotAllowed;
