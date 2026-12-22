import { describe, it, expect } from "vitest";
import { parsePdfLink } from "./pdfLink";

describe("parsePdfLink", () => {
	it("offers web and mail links", () => {
		expect(parsePdfLink("https://example.com/a?b=1")?.href).toBe("https://example.com/a?b=1");
		expect(parsePdfLink("http://example.com")?.href).toBe("http://example.com/");
		expect(parsePdfLink("mailto:someone@example.com")?.href).toBe("mailto:someone@example.com");
	});

	it("offers nothing else", () => {
		for (const href of [
			"javascript:alert(1)",
			"file:///etc/passwd",
			"data:text/html,x",
			"ftp://example.com/x",
			"tel:+390110000000",
			"https://trusted.example@evil.example/",
			"calc.exe",
			"",
			undefined,
		]) {
			expect(parsePdfLink(href), String(href)).toBeUndefined();
		}
	});
});
