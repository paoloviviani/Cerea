import { error, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import {
	deleteTask,
	getTask,
	parseTaskId,
	setTaskArchived,
	toView,
} from "#lib/server/backgroundTasks/store.ts";
import { toDetail } from "#lib/server/backgroundTasks/view.ts";

/** The caller's own task in this chat, or a 404. */
async function ownTask(locals: App.Locals, params: Partial<Record<string, string>>) {
	requireAuth(locals);
	const userId = locals.user?._id;
	if (!userId) error(401, "Not logged in");
	const taskId = parseTaskId(params.taskId);
	if (!taskId || !ObjectId.isValid(params.id ?? "")) error(404, "Task not found");
	const task = await getTask(userId, taskId);
	if (!task || !task.conversationId.equals(new ObjectId(params.id))) error(404, "Task not found");
	return { userId, task };
}

/** One background task of the caller's own chat, with its thread as readable lines. */
export const GET: RequestHandler = async ({ locals, params }) => {
	const { task } = await ownTask(locals, params);
	return superjsonResponse({ task: toDetail(task) });
};

/** Archive a task that is not working (`{ archived: true }`: it leaves the list) or bring it back. */
export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	const { userId, task } = await ownTask(locals, params);
	const body = await request.json().catch(() => null);
	if (typeof body?.archived !== "boolean") error(400, "archived must be a boolean");
	const updated = await setTaskArchived(userId, task._id, body.archived);
	if (!updated) error(409, "This task is working");
	return superjsonResponse({ task: toView(updated) });
};

/** Delete a task that is not working, with its thread and result. */
export const DELETE: RequestHandler = async ({ locals, params }) => {
	const { userId, task } = await ownTask(locals, params);
	if (!(await deleteTask(userId, task._id))) error(409, "This task is working");
	return superjsonResponse({ success: true });
};
