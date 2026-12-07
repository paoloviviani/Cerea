import { describe, expect, it } from "vitest";
import { chooseOfficeViewer, type OfficeViewer, type ViewerInput } from "./officeViewer";

const base: ViewerInput = {
	name: "report.docx",
	euroOffice: true,
	ownFile: true,
	editable: true,
	stored: true,
	withinInPageLimit: true,
	failed: new Set<OfficeViewer>(),
};

describe("chooseOfficeViewer", () => {
	it("prefers the connected Euro-Office editor for the three Office types", () => {
		for (const name of ["a.docx", "a.xlsx", "a.pptx"]) {
			expect(chooseOfficeViewer({ ...base, name })).toBe("euro-office");
		}
	});

	it("opens an older version in it too (read-only is the server's call)", () => {
		expect(chooseOfficeViewer({ ...base, editable: false })).toBe("euro-office");
	});

	it("keeps the preview for shared links, other types and files that are not stored", () => {
		expect(chooseOfficeViewer({ ...base, ownFile: false, editable: false })).toBe("preview");
		expect(chooseOfficeViewer({ ...base, name: "a.pdf" })).toBe("preview");
		expect(chooseOfficeViewer({ ...base, stored: false })).toBe("preview");
	});

	it("is today's behaviour when nothing is connected", () => {
		expect(chooseOfficeViewer({ ...base, euroOffice: false })).toBe("docx-editor");
		expect(chooseOfficeViewer({ ...base, euroOffice: false, name: "a.xlsx" })).toBe("preview");
		expect(chooseOfficeViewer({ ...base, euroOffice: false, editable: false })).toBe("preview");
	});

	it("falls back when a viewer failed, and honours ?viewer=", () => {
		const failed = new Set<OfficeViewer>(["euro-office"]);
		expect(chooseOfficeViewer({ ...base, failed })).toBe("docx-editor");
		expect(chooseOfficeViewer({ ...base, failed: new Set(["euro-office", "docx-editor"]) })).toBe(
			"preview"
		);
		expect(chooseOfficeViewer({ ...base, forced: "preview" })).toBe("preview");
		expect(chooseOfficeViewer({ ...base, forced: "docx-editor" })).toBe("docx-editor");
	});

	describe("CryptPad", () => {
		it("is the first choice for the newest version of the owner's own Office file", () => {
			for (const name of ["a.docx", "a.xlsx", "a.pptx"]) {
				expect(chooseOfficeViewer({ ...base, cryptpad: true, name })).toBe("cryptpad");
			}
		});

		it("leaves older versions, shared links and other types to the next viewer", () => {
			expect(chooseOfficeViewer({ ...base, cryptpad: true, editable: false })).toBe("euro-office");
			expect(chooseOfficeViewer({ ...base, cryptpad: true, ownFile: false, editable: false })).toBe(
				"preview"
			);
			expect(chooseOfficeViewer({ ...base, cryptpad: true, name: "a.pdf" })).toBe("preview");
		});

		it("falls back to Euro-Office when it failed, and honours ?viewer=", () => {
			const failed = new Set<OfficeViewer>(["cryptpad"]);
			expect(chooseOfficeViewer({ ...base, cryptpad: true, failed })).toBe("euro-office");
			expect(chooseOfficeViewer({ ...base, cryptpad: true, forced: "euro-office" })).toBe(
				"euro-office"
			);
		});

		it("changes nothing when it is not connected", () => {
			expect(chooseOfficeViewer({ ...base, cryptpad: false })).toBe("euro-office");
			expect(chooseOfficeViewer({ ...base })).toBe("euro-office");
		});
	});
});
