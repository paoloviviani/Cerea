/**
 * The signed-in user's own cloud environments (ADR 0130): the list and create. Everything here is
 * keyed by the session's user; the per-environment routes under `[id]` check the id against that
 * user again, so an id that is someone else's is a 404.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { cloudErrorResponse, cloudUser, cloudUserEnabled } from "$lib/server/code/cloud/http";
import { createFor, listFor } from "$lib/server/code/cloud/environments";
import { cloudEnvironmentsPerUser } from "$lib/server/code/cloud/settings";

export const GET: RequestHandler = async ({ locals }) => {
	try {
		const userId = await cloudUser(locals);
		const environments = await listFor(userId);
		return json(
			{ environments, limit: cloudEnvironmentsPerUser(), used: environments.length },
			{ headers: { "Cache-Control": "no-store" } }
		);
	} catch (err) {
		return cloudErrorResponse(err);
	}
};

const createBody = z.object({ name: z.string().max(200).optional() });

export const POST: RequestHandler = async ({ locals, request }) => {
	try {
		const userId = await cloudUserEnabled(locals);
		// The body is optional: no body, or an empty one, is a create with the default name.
		const text = await request.text();
		let raw: unknown = {};
		if (text.trim()) {
			try {
				raw = JSON.parse(text);
			} catch {
				raw = null;
			}
		}
		const parsed = createBody.safeParse(raw);
		if (!parsed.success) {
			return json(
				{ error: { code: "bad_request", message: "Expected { name?: string }." } },
				{ status: 400 }
			);
		}
		return json({ environment: await createFor(userId, parsed.data.name) }, { status: 201 });
	} catch (err) {
		return cloudErrorResponse(err);
	}
};
