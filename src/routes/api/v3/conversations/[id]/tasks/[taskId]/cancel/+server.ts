import { cancelTaskEndpoint } from "#lib/api/v3/tasks.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId, signedIn } from "#lib/server/api/v3/owned.ts";
import { taskOf } from "#lib/server/api/v3/tasks.ts";
import { cancelTask, toView } from "#lib/server/backgroundTasks/store.ts";
import { abortRun } from "#lib/server/backgroundTasks/runner.ts";

export const POST = apiRoute(cancelTaskEndpoint, async ({ locals, params }) => {
	const user = signedIn(locals);
	const id = await ownedConversationId(locals, params.id);
	const task = await taskOf(user._id, id, params.taskId);
	// A run on another instance notices on its next heartbeat.
	const cancelled = await cancelTask(user._id, task._id);
	if (cancelled) abortRun(task._id.toString());
	return toView(cancelled ?? task);
});

export const fallback = apiMethodNotAllowed;
