import { describe, expect, it } from "vitest";

import { CLIPBOARD_MIME, LONG_PASTE_CHARS, pastedAttachments } from "./composerFiles";

/** Enough of a DataTransfer for a paste: its text, and its files. */
function clipboard(text: string, files: File[] = []): DataTransfer {
	return { getData: () => text, files } as unknown as DataTransfer;
}

const png = new File(["x"], "a.png", { type: "image/png" });
const exe = new File(["x"], "a.exe", { type: "application/x-msdownload" });

describe("pastedAttachments", () => {
	it("leaves a short text paste to the browser", () => {
		expect(pastedAttachments(clipboard("hello"), { mimeTypes: ["image/*"] })).toEqual({
			files: [],
			preventDefault: false,
			longText: false,
		});
	});

	it("turns a long text paste into a clipboard chip, unless directPaste is on", () => {
		const long = "a".repeat(LONG_PASTE_CHARS);
		const chip = pastedAttachments(clipboard(long), { mimeTypes: [] });
		expect(chip.preventDefault).toBe(true);
		expect(chip.longText).toBe(true);
		expect(chip.files).toHaveLength(1);
		expect(chip.files[0]).toMatchObject({ name: "Pasted Content", type: CLIPBOARD_MIME });

		const direct = pastedAttachments(clipboard(long), { mimeTypes: [], directPaste: true });
		expect(direct).toEqual({ files: [], preventDefault: false, longText: false });
	});

	it("names a paste that starts like JSON with a .json extension", () => {
		const json = `  \n{"a": "${"x".repeat(LONG_PASTE_CHARS)}"}`;
		const chip = pastedAttachments(clipboard(json), { mimeTypes: [] });
		expect(chip.files[0]).toMatchObject({ name: "Pasted Content.json", type: CLIPBOARD_MIME });
	});

	it("keeps pasted files the allowlist admits, wildcards included, and drops the rest", () => {
		const pasted = pastedAttachments(clipboard("", [png, exe]), { mimeTypes: ["image/*"] });
		expect(pasted.files).toEqual([png]);
		// Refused files are still the composer's paste, not the browser's.
		expect(pasted.preventDefault).toBe(true);
	});

	it("keeps a pasted file of an unknown type where the composer takes text: the server decides", () => {
		const drawio = new File(["<mxfile/>"], "d.drawio", { type: "" });
		const scene = new File(["{}"], "s.excalidraw", { type: "application/octet-stream" });
		const pasted = pastedAttachments(clipboard("", [drawio, scene, png]), {
			mimeTypes: ["text/*"],
		});
		expect(pasted.files).toEqual([drawio, scene]);
	});

	it("tolerates a paste with no clipboard data", () => {
		expect(pastedAttachments(null, { mimeTypes: [] }).files).toEqual([]);
	});
});
