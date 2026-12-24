import { describe, expect, it } from "vitest";
import { addressesInText, requestedAddress } from "./webAddress";

describe("addressesInText", () => {
	it.each([
		["https://example.test/a", ["https://example.test/a"]],
		["see http://example.org/a", ["https://example.org/a"]],
		[
			"see example.org/a?b=1 and www.example.com",
			["https://example.org/a?b=1", "https://www.example.com/"],
		],
		["(example.org)", ["https://example.org/"]],
		["Example.ORG:8443/x", ["https://example.org:8443/x"]],
		["read example.org.", ["https://example.org/"]],
		["read https://example.org/a.", ["https://example.org/a.", "https://example.org/a"]],
		["in notes.md, main.py and report.pdf", []],
		["write to ada@example.org", []],
		["src/lib/index.ts or ./example.org/x", []],
		["e.g. this, 3.14 or 10.0.0.1/x", []],
		["münchen.de/a, straßeexample.org/x, www.università.it/x", []],
		["john.doe.smith@example.org or evil.com:80@example.org/x", []],
		["a.com.b.c.d.e.f.g.h.i.j.org/x", []],
		["main.py:12, package.json:3, README.md? and foo.bar()", []],
		["http://example.org:80/a", ["https://example.org/a"]],
		[
			"http://archive.test/web/https://example.org/x",
			["https://archive.test/web/https://example.org/x", "https://example.org/x"],
		],
		["https://example.org/r?to=other.org/x", ["https://example.org/r?to=other.org/x"]],
	])("%s", (text, expected) => {
		expect(addressesInText(text)).toEqual(expected);
	});

	it("reads a very long message quickly", () => {
		const started = performance.now();
		for (const piece of ["a.", "a-", "example.org/", "https://", "a"]) {
			addressesInText(piece.repeat(200_000 / piece.length));
		}
		for (const mark of [".", "_"]) {
			addressesInText(`https://example.org/${mark.repeat(200_000)}x`);
			addressesInText(`example.org/${mark.repeat(200_000)}x`);
		}
		expect(performance.now() - started).toBeLessThan(2_000);
	});
});

describe("requestedAddress", () => {
	it.each([
		["http://example.org/a", "https://example.org/a"],
		[" example.org/a ", "https://example.org/a"],
		["https://example.org", "https://example.org/"],
		["https:/example.org/a", "https://example.org/a"],
		["http://example.org:80/a", "https://example.org/a"],
		["not an address", null],
		["file:///etc/passwd", null],
		["localhost/x", null],
		["10.0.0.1/x", null],
		[7, null],
	])("%s", (value, expected) => {
		expect(requestedAddress(value)).toBe(expected);
	});
});
