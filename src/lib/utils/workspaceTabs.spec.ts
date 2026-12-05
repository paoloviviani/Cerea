import { describe, expect, it } from "vitest";
import { legacyWorkspaceTarget, workspaceRedirect } from "./workspaceTabs";

const redirect = (query: string) => workspaceRedirect(new URL(`http://x/resources${query}`));

describe("workspaceRedirect", () => {
	it("sends the Local connectors tab to the machines section of Connectors", () => {
		expect(redirect("?tab=local")).toBe("?tab=mcp#on-your-machines");
	});

	it("sends the Custom models tab to its section of Models", () => {
		expect(redirect("?tab=custom")).toBe("?tab=models#custom-models");
	});

	it("keeps a custom model's id as `custom`, so it opens in its own section", () => {
		expect(redirect("?tab=custom&id=custom%3Aabc")).toBe(
			"?tab=models&custom=custom%3Aabc#custom-models"
		);
	});

	it("leaves every current address alone", () => {
		expect(redirect("")).toBeNull();
		expect(redirect("?tab=models&id=a%2Fb")).toBeNull();
		expect(redirect("?tab=mcp")).toBeNull();
		expect(redirect("?tab=kb&id=x")).toBeNull();
		expect(redirect("?tab=nonsense")).toBeNull();
	});
});

describe("legacyWorkspaceTarget (the page was /workspace, now /resources)", () => {
	const old = (path: string, rest = "") =>
		legacyWorkspaceTarget(new URL(`http://x/workspace${path}`), rest);

	it("maps the bare old page to /resources", () => {
		expect(old("")).toBe("/resources");
	});

	it("keeps the query, so a tab and an item open where they did", () => {
		expect(old("?tab=skills&id=abc")).toBe("/resources?tab=skills&id=abc");
		expect(old("?tab=models&custom=m1")).toBe("/resources?tab=models&custom=m1");
	});

	it("keeps a sub-path and its query", () => {
		expect(old("/foo/bar?tab=kb", "foo/bar")).toBe("/resources/foo/bar?tab=kb");
	});

	it("sends an old tab address straight to its section in one hop", () => {
		expect(old("?tab=local")).toBe("/resources?tab=mcp#on-your-machines");
		expect(old("?tab=custom&id=c1")).toBe("/resources?tab=models&custom=c1#custom-models");
	});

	it("honours a base path", () => {
		expect(legacyWorkspaceTarget(new URL("http://x/chat/workspace?tab=mcp"), "", "/chat")).toBe(
			"/chat/resources?tab=mcp"
		);
	});
});
