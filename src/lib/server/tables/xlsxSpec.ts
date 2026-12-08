/**
 * A `table` artifact (CSV with a header row) as the `doc_create` xlsx spec (ADR 0136, C273): the
 * "Export to Excel" of a list the user looked at or edited by hand. One sheet, the header styled
 * with an autofilter and a frozen first row, plain numbers written as numbers, widths from the
 * content. There are no formulas: a cell that starts with `=` stays text.
 */
import { parseCsvTable } from "$lib/utils/csv";

/** The document service's limits for one sheet. */
export const MAX_XLSX_ROWS = 5000;
export const MAX_XLSX_COLUMNS = 200;

const PLAIN_NUMBER = /^-?(0|[1-9]\d{0,14})(\.\d{1,10})?$/;

export function columnLetter(index: number): string {
	let n = index + 1;
	let out = "";
	while (n > 0) {
		const rem = (n - 1) % 26;
		out = String.fromCharCode(65 + rem) + out;
		n = Math.floor((n - 1) / 26);
	}
	return out;
}

function cellValue(text: string): string | number {
	if (PLAIN_NUMBER.test(text) && Number.isFinite(Number(text))) return Number(text);
	// A string that starts with = would be written as a formula; a table holds data, not formulas
	return text.startsWith("=") ? `'${text}` : text;
}

/** Sheet names: at most 31 characters, none of []:*?/\ */
export function sheetName(title: string): string {
	const cleaned = title
		.replace(/[[\]:*?/\\]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 31)
		.trim();
	return cleaned || "Table";
}

export type TableXlsx =
	| { spec: { title: string; sheets: Array<Record<string, unknown>> } }
	| { error: "empty" | "too_many_rows" | "too_many_columns" };

export function tableToXlsx(csv: string, title: string): TableXlsx {
	const table = parseCsvTable(csv);
	if (!table) return { error: "empty" };
	const columns = table.header.length;
	if (columns > MAX_XLSX_COLUMNS) return { error: "too_many_columns" };
	if (table.rows.length + 1 > MAX_XLSX_ROWS) return { error: "too_many_rows" };
	const all = [table.header, ...table.rows];
	const widths: Record<string, number> = {};
	for (let c = 0; c < columns; c++) {
		const longest = all.reduce((max, row) => Math.max(max, [...(row[c] ?? "")].length), 0);
		widths[columnLetter(c)] = Math.min(60, Math.max(8, longest + 2));
	}
	const last = `${columnLetter(columns - 1)}${all.length}`;
	return {
		spec: {
			title: title.slice(0, 200) || "Table",
			sheets: [
				{
					name: sheetName(title),
					header: true,
					rows: [table.header, ...table.rows.map((r) => r.map(cellValue))],
					column_widths: widths,
					freeze: "A2",
					autofilter: `A1:${last}`,
				},
			],
		},
	};
}
