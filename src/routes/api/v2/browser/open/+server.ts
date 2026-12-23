/**
 * "Open browser" (ADR 0116, C109): opens a page on one of the user's computers with no task.
 *
 * `{deviceId, url?, conversationId?}`. With a conversation (the composer) the page is tied to it
 * as its kept page, so the next browse there continues on it with no approval; without one (a
 * computer's card in Connectors) it is just the user's own tab. Checks, in order: the user, the
 * feature switch, the conversation is theirs, the computer is theirs and its browser is ready
 * (offline: 409 "<computer> is offline"), the address (http(s) only, not on the deny list), and
 * that no browse task holds the machine ("busy", 409).
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { requireBrowserUse } from "#lib/server/browser/gate.ts";
import { openFor } from "#lib/server/browser/openRequest.ts";

const bodySchema = z.object({
	deviceId: z.string().min(1).max(64),
	url: z.string().max(4096).optional(),
	conversationId: z.string().max(64).optional(),
});

/** The refusals this route answers as errors; the rest answer their code beside the message. */
const AS_ERRORS = new Set(["no_conversation", "no_computer", "offline", "bad_url"]);

export const POST: RequestHandler = async ({ locals, request }) => {
	const { userId } = requireBrowserUse(locals);
	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid request");

	const result = await openFor(locals, userId, parsed.data);
	if (!result.ok) {
		if (AS_ERRORS.has(result.code)) error(result.status, result.message);
		return json({ error: result.code, message: result.message }, { status: result.status });
	}
	return json({
		opened: true,
		computer: result.machine,
		title: result.title,
		url: result.url,
		tied: result.tied,
	});
};
