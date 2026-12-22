import { describe, expect, it } from "vitest";
import { m } from "#lib/paraglide/messages.js";

describe("the admin text for browser use", () => {
	it("mentions the browser extension in both languages", () => {
		for (const locale of ["en", "it"] as const) {
			const text = m["admin.browser.description"]({}, { locale });
			expect(text).toMatch(/browser extension|estensione del browser/);
		}
	});
});
