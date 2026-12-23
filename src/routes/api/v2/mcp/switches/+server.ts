/** One user's switch for one connector (ADR 0104): the Resources toggle. See `switchConnector`. */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { switchConnector } from "#lib/server/mcp/switchConnector.ts";

const body = z.object({ key: z.string().min(1).max(512), enabled: z.boolean() });

export const PUT: RequestHandler = async ({ locals, request }) => {
	const user = locals.user;
	if (!user) error(401, "Login required");
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Give the connector's key and whether it is on.");
	const { key, enabled } = parsed.data;
	return json({ key, enabled: await switchConnector(user._id, key, enabled) });
};
