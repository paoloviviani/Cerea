import { describe, expect, it } from "vitest";
import {
	DEFAULT_OFFICE_EDITOR_PREFS,
	loadOfficeEditorPrefs,
	saveOfficeEditorPrefs,
} from "./officeEditorPrefs";

const memory = () => {
	const data = new Map<string, string>();
	return {
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => void data.set(k, v),
	};
};

describe("office editor preferences", () => {
	it("start as reading first with the compact editor", () => {
		expect(loadOfficeEditorPrefs("u1", memory())).toEqual(DEFAULT_OFFICE_EDITOR_PREFS);
		expect(DEFAULT_OFFICE_EDITOR_PREFS).toEqual({ readingFirst: true, layout: "compact" });
	});

	it("are kept per user", () => {
		const store = memory();
		saveOfficeEditorPrefs("u1", { readingFirst: false, layout: "full" }, store);
		expect(loadOfficeEditorPrefs("u1", store)).toEqual({ readingFirst: false, layout: "full" });
		expect(loadOfficeEditorPrefs("u2", store)).toEqual(DEFAULT_OFFICE_EDITOR_PREFS);
	});

	it("remember the text view", () => {
		const store = memory();
		saveOfficeEditorPrefs("u1", { readingFirst: true, layout: "text" }, store);
		expect(loadOfficeEditorPrefs("u1", store).layout).toBe("text");
	});

	it("survive garbage, a missing store and a store that throws", () => {
		const store = memory();
		store.setItem("cerea.officeEditor.u1", "{not json");
		expect(loadOfficeEditorPrefs("u1", store)).toEqual(DEFAULT_OFFICE_EDITOR_PREFS);
		store.setItem("cerea.officeEditor.u1", JSON.stringify({ readingFirst: "yes", layout: "huge" }));
		expect(loadOfficeEditorPrefs("u1", store)).toEqual(DEFAULT_OFFICE_EDITOR_PREFS);
		expect(loadOfficeEditorPrefs("u1", null)).toEqual(DEFAULT_OFFICE_EDITOR_PREFS);
		expect(() => saveOfficeEditorPrefs("u1", DEFAULT_OFFICE_EDITOR_PREFS, null)).not.toThrow();
		const broken = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("blocked");
			},
		};
		expect(loadOfficeEditorPrefs("u1", broken)).toEqual(DEFAULT_OFFICE_EDITOR_PREFS);
		expect(() => saveOfficeEditorPrefs("u1", DEFAULT_OFFICE_EDITOR_PREFS, broken)).not.toThrow();
	});
});
