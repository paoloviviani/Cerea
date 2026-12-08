import { describe, expect, it } from "vitest";
import { columnLetter, sheetName, tableToXlsx, MAX_XLSX_ROWS } from "./xlsxSpec";

function sheetOf(csv: string, title = "Fruit") {
	const out = tableToXlsx(csv, title);
	if ("error" in out) throw new Error(out.error);
	return out.spec.sheets[0] as {
		name: string;
		rows: unknown[][];
		freeze: string;
		autofilter: string;
		header: boolean;
		column_widths: Record<string, number>;
	};
}

describe("tableToXlsx", () => {
	it("makes one sheet with a styled header, a frozen first row, an autofilter and widths", () => {
		const sheet = sheetOf("Name,Qty\nApples,3\nPears,5\n");
		expect(sheet.name).toBe("Fruit");
		expect(sheet.header).toBe(true);
		expect(sheet.freeze).toBe("A2");
		expect(sheet.autofilter).toBe("A1:B3");
		expect(sheet.column_widths).toEqual({ A: 8, B: 8 });
		expect(sheet.rows).toEqual([
			["Name", "Qty"],
			["Apples", 3],
			["Pears", 5],
		]);
	});

	it("writes plain numbers as numbers but keeps codes, ids and dates as text", () => {
		const sheet = sheetOf("Code,Price,Date\n007,1.50,2026-12-01\n12345678901234567890,-3,\n");
		expect(sheet.rows[1]).toEqual(["007", 1.5, "2026-12-01"]);
		expect(sheet.rows[2]).toEqual(["12345678901234567890", -3, ""]);
	});

	it("never turns a cell into a formula", () => {
		const sheet = sheetOf("A\n=1+1\n+2\n");
		expect(sheet.rows[1]).toEqual(["'=1+1"]);
		expect(sheet.rows[2]).toEqual(["+2"]);
	});

	it("sizes columns from the content, within bounds", () => {
		const sheet = sheetOf(`Long,Short\n${"x".repeat(100)},y\n`);
		expect(sheet.column_widths.A).toBe(60);
		expect(sheet.column_widths.B).toBe(8);
	});

	it("refuses what the document service would, with a reason", () => {
		expect(tableToXlsx("", "x")).toEqual({ error: "empty" });
		const many = "A\n" + Array.from({ length: MAX_XLSX_ROWS }, (_, i) => String(i)).join("\n");
		expect(tableToXlsx(many, "x")).toEqual({ error: "too_many_rows" });
		const wide = Array.from({ length: 201 }, (_, i) => `c${i}`).join(",") + "\n";
		expect(tableToXlsx(wide, "x")).toEqual({ error: "too_many_columns" });
	});
});

describe("helpers", () => {
	it("names columns like a spreadsheet", () => {
		expect([0, 25, 26, 51, 52, 701, 702].map(columnLetter)).toEqual([
			"A",
			"Z",
			"AA",
			"AZ",
			"BA",
			"ZZ",
			"AAA",
		]);
	});
	it("keeps sheet names legal", () => {
		expect(sheetName("Q4: plan/budget [draft]")).toBe("Q4 plan budget draft");
		expect(sheetName("x".repeat(50))).toHaveLength(31);
		expect(sheetName("   ")).toBe("Table");
	});
});
