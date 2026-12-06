import { describe, expect, it } from "vitest";
import { docxEdit } from "./docxEdit.svelte";

describe("docxEdit", () => {
	it("leaves at once when nothing is open or nothing changed", () => {
		docxEdit.reset();
		let left = 0;
		docxEdit.leave(() => left++);
		expect(left).toBe(1);
		docxEdit.editing = true;
		docxEdit.leave(() => left++);
		expect(left).toBe(2);
		expect(docxEdit.pendingLeave).toBeNull();
	});

	it("holds the leave until the user agrees to discard unsaved changes", () => {
		docxEdit.reset();
		docxEdit.editing = true;
		docxEdit.dirty = true;
		let left = 0;
		docxEdit.leave(() => left++);
		expect(left).toBe(0);
		expect(docxEdit.pendingLeave).not.toBeNull();
		docxEdit.pendingLeave?.();
		expect(left).toBe(1);
		docxEdit.reset();
		expect(docxEdit.pendingLeave).toBeNull();
	});
});
