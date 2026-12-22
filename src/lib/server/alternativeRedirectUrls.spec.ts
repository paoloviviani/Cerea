import { describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/logger.ts", () => ({ logger: { warn } }));

import { isAlternativeRedirectUrl, parseAlternativeRedirectUrls } from "./alternativeRedirectUrls";

const LIST = JSON.stringify(["https://a.example/login/callback", "https://b.example/cb"]);

describe("alternative redirect URLs", () => {
	it("accepts an exact entry", () => {
		expect(isAlternativeRedirectUrl(LIST, "https://b.example/cb")).toBe(true);
	});
	it("refuses a substring of the JSON text and a prefix of an entry", () => {
		expect(isAlternativeRedirectUrl(LIST, "https://b.example")).toBe(false);
		expect(isAlternativeRedirectUrl(LIST, 'https://a.example/login/callback","https://b')).toBe(
			false
		);
		expect(isAlternativeRedirectUrl(LIST, "[")).toBe(false);
		expect(isAlternativeRedirectUrl(LIST, "")).toBe(false);
	});
	it("treats empty, [] and invalid JSON as an empty list, warning by key name only", () => {
		expect(parseAlternativeRedirectUrls("").urls).toEqual([]);
		expect(parseAlternativeRedirectUrls("[]")).toEqual({ urls: [], invalid: false });
		expect(parseAlternativeRedirectUrls("{not json")).toEqual({ urls: [], invalid: true });
		expect(parseAlternativeRedirectUrls('"https://x"').invalid).toBe(true);
		expect(isAlternativeRedirectUrl("{secret-ish", "x")).toBe(false);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-ish");
	});
	it("drops non-string entries", () => {
		expect(parseAlternativeRedirectUrls('["https://x", 3, null]').urls).toEqual(["https://x"]);
	});
});
