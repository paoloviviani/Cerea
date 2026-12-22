import { describe, it, expect } from "vitest";
import type { PdfJs } from "#lib/utils/pdfRender.ts";
import { guardPdfEditorListeners } from "#lib/utils/pdfEditor.ts";

const PATCHED = ["keydown", "copy", "cut", "paste", "dragOver", "drop"];

/** A stand-in for the library's two classes, with whatever `without` names left out. */
function library(without: string[] = []) {
	const manager: Record<string, unknown> = {};
	for (const name of PATCHED) if (!without.includes(name)) manager[name] = () => name;
	const layer: Record<string, unknown> = {};
	if (!without.includes("addUndoableEditor")) layer.addUndoableEditor = () => undefined;
	const lib = {
		AnnotationEditorUIManager: { prototype: manager },
		...(without.includes("AnnotationEditorLayer")
			? {}
			: { AnnotationEditorLayer: { prototype: layer } }),
	} as unknown as PdfJs;
	return { lib, manager };
}

describe("guardPdfEditorListeners", () => {
	it("finds what it patches in the shipped pdf.js", async () => {
		const lib = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as PdfJs;
		expect(() => guardPdfEditorListeners(lib)).not.toThrow();
		const { AnnotationEditorUIManager: manager } = lib as unknown as {
			AnnotationEditorUIManager: { prototype: { cereaGuarded?: boolean } };
		};
		expect(manager.prototype.cereaGuarded).toBe(true);
	});

	for (const [gone, named] of [
		["addUndoableEditor", "AnnotationEditorLayer.addUndoableEditor"],
		["AnnotationEditorLayer", "AnnotationEditorLayer.addUndoableEditor"],
		["paste", "AnnotationEditorUIManager.paste"],
	]) {
		it(`fails on every call, and patches nothing, without ${gone}`, () => {
			const { lib, manager } = library([gone]);
			const keydown = manager.keydown;
			for (let call = 0; call < 2; call += 1) {
				expect(() => guardPdfEditorListeners(lib)).toThrow(named);
			}
			expect(manager.cereaGuarded).toBeUndefined();
			expect(manager.keydown).toBe(keydown);
		});
	}
});
