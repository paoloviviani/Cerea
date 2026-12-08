/**
 * "Export to Excel" for a table artifact (ADR 0136, C273): the CSV the user is looking at, as a real
 * workbook made by the document service (`tableToXlsx`: styled header, autofilter, widths). `GET`
 * says whether this deployment can; `POST` converts the table sent in the body (the user's own
 * content, never looked up by id) and answers the file.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { logger } from "$lib/server/logger";
import { DocumentsError, canCreateFormat, createDocument } from "$lib/server/documents/client";
import { tableToXlsx } from "$lib/server/tables/xlsxSpec";

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const MAX_TABLE_CHARS = 8_000_000;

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
	if (!(await canCreateFormat("xlsx"))) error(501, "This deployment cannot make Excel files.");
	const title = typeof body.title === "string" ? body.title.trim() : "";
	const made = tableToXlsx(body.content, title || "Table");
	if ("error" in made) {
		error(
			made.error === "empty" ? 400 : 413,
			made.error === "empty"
				? "The table is empty."
				: made.error === "too_many_rows"
					? "This table has too many rows for an Excel file."
					: "This table has too many columns for an Excel file."
		);
	}
	const stem =
		(title || "table")
			.replace(/[^\p{L}\p{N} _-]+/gu, "")
			.trim()
			.replace(/\s+/g, "-")
			.slice(0, 80) || "table";
	try {
		const file = await createDocument(
			{ format: "xlsx", spec: made.spec, file_name: `${stem}.xlsx` },
			[],
			undefined,
			{ signal: request.signal }
		);
		return new Response(new Uint8Array(file.bytes), {
			headers: {
				"Content-Type": file.content_type || XLSX_TYPE,
				"Content-Disposition": `attachment; filename="table.xlsx"; filename*=UTF-8''${encodeURIComponent(`${stem}.xlsx`)}`,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			},
		});
	} catch (err) {
		if (err instanceof DocumentsError) {
			logger.warn({ err: err.message }, "table_xlsx_failed");
			error(502, "The Excel file could not be made.");
		}
		throw err;
	}
};
