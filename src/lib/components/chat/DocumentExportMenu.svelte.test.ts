import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import DocumentExportMenu from "./DocumentExportMenu.svelte";

const props = { conversationId: "c1", identifier: "notes", version: 2, messageId: "m1" };

describe("DocumentExportMenu", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => vi.stubGlobal("fetch", realFetch));

	async function exportAs(testId: string, status: number, problem: Record<string, unknown>) {
		const urls: string[] = [];
		vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
			if (!String(url).includes("/api/v3/")) return realFetch(url, init);
			urls.push(String(url));
			return Response.json(problem, { status });
		});
		const screen = await render(DocumentExportMenu, props);
		await screen.getByTestId("export-button").click();
		await screen.getByTestId(testId).click();
		return { screen, urls };
	}

	it.each([
		["unavailable", 503],
		["invalid_request", 400],
		["file_too_large", 413],
	])("shows the server's sentence for %s", async (code, status) => {
		const { screen, urls } = await exportAs("export-pdf", status, {
			code,
			detail: "The server says why.",
		});
		await expect
			.element(screen.getByTestId("export-note"))
			.toMatchTextContent("The server says why.");
		expect(urls[0]).toBe(
			"/api/v3/conversations/c1/documents/export?identifier=notes&version=2&messageId=m1&format=pdf"
		);
	});

	it("keeps the plain sentence for a failure that is not the user's to read", async () => {
		const { screen, urls } = await exportAs("export-make-word", 502, {
			code: "upstream_error",
			detail: "Internal detail.",
		});
		await expect.element(screen.getByTestId("export-note")).toBeVisible();
		expect(screen.getByTestId("export-note").element().textContent).not.toContain("Internal");
		expect(urls[0]).toBe("/api/v3/conversations/c1/documents/files");
	});
});
