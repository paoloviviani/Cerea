/**
 * "Export to Excel" for a table artifact (ADR 0136, C273): the CSV the user is looking at, as a
 * real workbook made by the document service (`tableToXlsx`). Shared by `/api/v2/table/xlsx` and
 * `/api/v3`. Failures are SvelteKit `error()`s.
 */
import { error } from "@sveltejs/kit";
import { logger } from "#lib/server/logger.ts";
import { DocumentsError, canCreateFormat, createDocument } from "#lib/server/documents/client.ts";
import { tableToXlsx } from "./xlsxSpec";

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const MAX_TABLE_CHARS = 8_000_000;

export async function tableXlsx(
	content: string,
	rawTitle: string,
	signal: AbortSignal
): Promise<Response> {
	if (content.length > MAX_TABLE_CHARS) error(413, "That table is too large.");
	if (!(await canCreateFormat("xlsx"))) error(501, "This deployment cannot make Excel files.");
	const title = rawTitle.trim();
	const made = tableToXlsx(content, title || "Table");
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
			{ signal }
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
}
