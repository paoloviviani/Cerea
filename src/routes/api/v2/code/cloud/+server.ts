/**
 * The signed-in user's own cloud environment (ADR 0130): status, create and delete. Everything
 * here is keyed by the session's user and nothing else: there is no id in the URL to guess.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { cloudErrorResponse, cloudUser, cloudUserEnabled } from "$lib/server/code/cloud/http";
import { createFor, deleteFor, statusFor } from "$lib/server/code/cloud/environments";

export const GET: RequestHandler = async ({ locals }) => {
	try {
		const userId = await cloudUser(locals);
		return json(
			{ environment: await statusFor(userId) },
			{ headers: { "Cache-Control": "no-store" } }
		);
	} catch (err) {
		return cloudErrorResponse(err);
	}
};

export const POST: RequestHandler = async ({ locals }) => {
	try {
		const userId = await cloudUserEnabled(locals);
		return json({ environment: await createFor(userId) }, { status: 201 });
	} catch (err) {
		return cloudErrorResponse(err);
	}
};

export const DELETE: RequestHandler = async ({ locals }) => {
	try {
		const userId = await cloudUser(locals);
		await deleteFor(userId);
		return json({ deleted: true });
	} catch (err) {
		return cloudErrorResponse(err);
	}
};
