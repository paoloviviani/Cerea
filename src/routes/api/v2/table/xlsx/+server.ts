/**
 * "Export to Excel" for a table artifact (ADR 0136, C273): the CSV the user is looking at, as a real
 * workbook made by the document service (`tableToXlsx`: styled header, autofilter, widths). `GET`
 * says whether this deployment can; `POST` converts the table sent in the body (the user's own
 * content, never looked up by id) and answers the file.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { canCreateFormat } from "#lib/server/documents/client.ts";
import { MAX_TABLE_CHARS, tableXlsx } from "#lib/server/tables/exportXlsx.ts";

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user && !locals.sessionId) error(401, "Login required");
	return json({ available: await canCreateFormat("xlsx") });
};

export const POST: RequestHandler = async ({ locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Login required");
	const body = (await request.json().catch(() => null)) as {
		content?: unknown;
		title?: unknown;
	} | null;
	if (!body || typeof body.content !== "string" || !body.content.trim()) {
		error(400, "Send the table as `content`.");
	}
	if (body.content.length > MAX_TABLE_CHARS) error(413, "That table is too large.");
	return tableXlsx(body.content, typeof body.title === "string" ? body.title : "", request.signal);
};
