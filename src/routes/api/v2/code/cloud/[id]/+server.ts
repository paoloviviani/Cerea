/**
 * One of the signed-in user's cloud environments (ADR 0130): its status, a rename and the delete.
 * The id in the path is only ever looked up together with the session's user.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { cloudErrorResponse, cloudUser } from "$lib/server/code/cloud/http";
import { deleteFor, renameFor, statusFor } from "$lib/server/code/cloud/environments";

export const GET: RequestHandler = async ({ locals, params }) => {
	try {
		const userId = await cloudUser(locals);
		return json(
			{ environment: await statusFor(userId, params.id ?? "") },
			{ headers: { "Cache-Control": "no-store" } }
		);
	} catch (err) {
		return cloudErrorResponse(err);
	}
};

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	try {
		const userId = await cloudUser(locals);
		const parsed = z
			.object({ name: z.string().max(200) })
			.safeParse(await request.json().catch(() => null));
		if (!parsed.success) {
			return json(
				{ error: { code: "bad_request", message: "Expected { name: string }." } },
				{ status: 400 }
			);
		}
		return json({ environment: await renameFor(userId, params.id ?? "", parsed.data.name) });
	} catch (err) {
		return cloudErrorResponse(err);
	}
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
	try {
		const userId = await cloudUser(locals);
		await deleteFor(userId, params.id ?? "");
		return json({ deleted: true });
	} catch (err) {
		return cloudErrorResponse(err);
	}
};
