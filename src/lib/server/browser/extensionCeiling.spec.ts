import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	clientMethodAllowed,
	EXTENSION_BROWSER_TOOLS,
	filterToolList,
	refuseToolCall,
} from "./extensionCeiling";

/** A `[]string{…}` of agent/browser_playwright.go. */
function galopinList(name: string): string[] {
	const source = readFileSync("agent/browser_playwright.go", "utf8");
	const body = new RegExp(`var ${name} = \\[\\]string\\{([^}]*)\\}`).exec(source)?.[1] ?? "";
	return [...body.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
}

const FILE_TOOLS = ["browser_file_upload", "browser_drop"];

describe("the ceiling on the Playwright MCP process Cerea runs (ADR 0149)", () => {
	it("is galopin's list less the two tools that take files", () => {
		const galopin = galopinList("playwrightTools");
		expect(galopin.length).toBeGreaterThan(10);
		expect([...EXTENSION_BROWSER_TOOLS].sort()).toEqual(
			galopin.filter((tool) => !FILE_TOOLS.includes(tool)).sort()
		);
	});

	it("refuses what galopin never offers, the file tools and anything unknown", () => {
		for (const name of [...galopinList("playwrightRefused"), ...FILE_TOOLS, "browser_new", 7]) {
			expect(refuseToolCall({ name, arguments: {} })).toBeTruthy();
		}
		expect(refuseToolCall(undefined)).toBeTruthy();
		for (const name of EXTENSION_BROWSER_TOOLS) expect(refuseToolCall({ name })).toBeNull();
	});

	it.each(["../a.png", "/etc/passwd", "a/b", "a\\b", "..", ".", "", 3, {}])(
		"takes no filename that is a path: %j",
		(filename) => {
			expect(
				refuseToolCall({ name: "browser_take_screenshot", arguments: { filename } })
			).toContain("plain file name");
		}
	);

	it("takes a plain filename, filters the list and allows only a client's methods", () => {
		expect(
			refuseToolCall({ name: "browser_snapshot", arguments: { filename: "page.md" } })
		).toBeNull();
		expect(
			filterToolList({ tools: [{ name: "browser_close" }, { name: "browser_tabs" }] })
		).toEqual({ tools: [{ name: "browser_tabs" }] });
		expect(filterToolList(null)).toEqual({ tools: [] });
		expect(clientMethodAllowed("tools/call")).toBe(true);
		for (const method of ["resources/read", "logging/setLevel", "completion/complete", "nope"]) {
			expect(clientMethodAllowed(method)).toBe(false);
		}
	});
});
