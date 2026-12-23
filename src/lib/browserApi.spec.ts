import { afterEach, describe, expect, it, vi } from "vitest";
import { listBrowserComputers, openBrowser, setBrowserDefault } from "#lib/browserApi.ts";

afterEach(() => vi.unstubAllGlobals());

const answer = (respond: (url: string) => Response) => {
	const calls: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string) => {
			calls.push(String(input));
			return respond(String(input));
		})
	);
	return calls;
};

const computer = (id: string) => ({
	id,
	name: id,
	headless: false,
	default: false,
	current: false,
});

describe("the computers whose browser is ready", () => {
	it("are read page by page", async () => {
		const calls = answer((url) =>
			url.includes("cursor=")
				? Response.json({ items: [computer("b")], nextCursor: null })
				: Response.json({ items: [computer("a")], nextCursor: "next" })
		);
		expect((await listBrowserComputers("c1")).map((c) => c.id)).toEqual(["a", "b"]);
		expect(calls).toEqual([
			"/api/v3/browser/computers?limit=100&conversationId=c1",
			"/api/v3/browser/computers?limit=100&conversationId=c1&cursor=next",
		]);
	});

	it("are none when browser use is off or the user is signed out", async () => {
		for (const status of [404, 401]) {
			answer(() => Response.json({ code: "not_found", detail: "Not found" }, { status }));
			expect(await listBrowserComputers()).toEqual([]);
		}
	});
});

describe("a refused call", () => {
	it("says the server's sentence", async () => {
		answer(() =>
			Response.json({ code: "computer_offline", detail: "Desk is offline." }, { status: 409 })
		);
		await expect(openBrowser({ deviceId: "d1" })).rejects.toMatchObject({
			name: "BrowserApiError",
			message: "Desk is offline.",
			status: 409,
		});
	});

	it("says the status when something other than Cerea answered", async () => {
		answer(() => new Response("<html></html>", { status: 502 }));
		await expect(setBrowserDefault(null)).rejects.toThrow("The request failed (502).");
	});
});
