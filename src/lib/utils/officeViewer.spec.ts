import { describe, expect, it } from "vitest";
import { chooseOfficeViewer, editorTypeFor, type ViewerInput } from "./officeViewer";

const base: ViewerInput = {
	name: "report.docx",
	editorEnabled: true,
	ownFile: true,
	stored: true,
	editorFailed: false,
};

describe("chooseOfficeViewer", () => {
	it("opens Word, Excel and PowerPoint files in the editor when one is connected", () => {
		for (const name of ["a.docx", "A.XLSX", "deck.pptx"]) {
			expect(chooseOfficeViewer({ ...base, name })).toBe("editor");
		}
	});

	it("changes nothing without an editor", () => {
		expect(chooseOfficeViewer({ ...base, editorEnabled: false })).toBe("preview");
	});

	it("keeps the preview for a shared link or a read-only view (not the owner's own chat)", () => {
		expect(chooseOfficeViewer({ ...base, ownFile: false })).toBe("preview");
	});

	it("keeps the preview for a file that is not stored, or that the editor could not open", () => {
		expect(chooseOfficeViewer({ ...base, stored: false })).toBe("preview");
		expect(chooseOfficeViewer({ ...base, editorFailed: true })).toBe("preview");
	});

	it("leaves other files to the preview", () => {
		for (const name of ["a.pdf", "a.doc", "a.csv", "a.txt", "a"]) {
			expect(chooseOfficeViewer({ ...base, name })).toBe("preview");
		}
	});

	it("lets ?viewer=preview compare the two", () => {
		expect(chooseOfficeViewer({ ...base, forced: "preview" })).toBe("preview");
		expect(chooseOfficeViewer({ ...base, forced: "other" })).toBe("editor");
	});
});

describe("editorTypeFor", () => {
	it("uses the phone editor on a narrow screen and the page layout otherwise", () => {
		expect(editorTypeFor(true)).toBe("mobile");
		expect(editorTypeFor(false)).toBe("desktop");
	});
});
