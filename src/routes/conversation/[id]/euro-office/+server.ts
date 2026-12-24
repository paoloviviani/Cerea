import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { euroOfficeConfig } from "#lib/server/euroOffice/config.ts";
import { euroOfficeHealth } from "#lib/server/euroOffice/health.ts";
import { officeExtension } from "#lib/server/euroOffice/store.ts";
import { openEditor } from "#lib/server/euroOffice/open.ts";

const body = z.object({
	name: z.string().min(1).max(512),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	/** The message that holds the file. */
	messageId: z.string().min(1).max(128),
	mode: z.enum(["edit", "view"]),
	mobile: z.boolean().default(false),
	lang: z.enum(["en", "it"]).default("en"),
	dark: z.boolean().default(false),
});

/** The signed editor configuration (`server/euroOffice/open.ts`). */
export const POST: RequestHandler = async ({ params, locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!euroOfficeConfig()) error(404, "Not available");
	// The server is down or not healthy: the page shows the ordinary preview (the reason is in the
	// logs for an administrator, once a minute: `euroOfficeHealth`).
	if (!(await euroOfficeHealth())?.reachable) error(503, "The editor is not available");
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);

	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid request");
	if (!officeExtension(parsed.data.name)) error(400, "Not a Word, Excel or PowerPoint file");

	return json(await openEditor(locals, conversationId, parsed.data));
};
