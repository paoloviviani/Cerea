import { json } from "@sveltejs/kit";
import { requireCodeAgents } from "$lib/server/codeDevices";
import { CloudError } from "./environments";
import { cloudEnvironmentsEnabled } from "./settings";
import type { ObjectId } from "mongodb";

/** The signed-in user's id, after the coding-agents gate (the same gate as /code: switch, capability, session). */
export async function cloudUser(locals: App.Locals): Promise<ObjectId> {
	await requireCodeAgents(locals);
	const id = locals.user?._id;
	if (!id) throw new CloudError(401, "login_required", "Login required.");
	return id;
}

/** Like `cloudUser`, and the deployment must have cloud environments on. Off answers 404: nothing to offer. */
export async function cloudUserEnabled(locals: App.Locals): Promise<ObjectId> {
	const id = await cloudUser(locals);
	if (!cloudEnvironmentsEnabled()) {
		throw new CloudError(404, "not_available", "Cloud environments are not available here.");
	}
	return id;
}

export function cloudErrorResponse(err: unknown): Response {
	if (err instanceof CloudError) {
		return json(
			{ error: { code: err.code, message: err.message } },
			{ status: err.status, headers: { "Cache-Control": "no-store" } }
		);
	}
	throw err;
}
