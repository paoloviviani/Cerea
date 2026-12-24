import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiV3Error } from "./apiV3.ts";
import {
	changeChat,
	deleteAllChats,
	deleteChat,
	listChats,
	refusalMessage,
	renameRefusal,
} from "./chatApi.ts";
import { regenerateChatTitle } from "./regenerateTitle.ts";

const stub = (response: Response) => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () => response);
	vi.stubGlobal("fetch", fetch);
	return fetch;
};
const problem = (status: number, code: string, detail: string, fields?: string[]) =>
	Response.json({ status, code, detail, fields }, { status });

afterEach(() => vi.unstubAllGlobals());

describe("chat calls", () => {
	it("changes and deletes a chat over the public API", async () => {
		const fetch = stub(Response.json({ id: "c1" }));
		await changeChat("c1", { title: "Trip" });
		expect(String(fetch.mock.calls[0][0])).toMatch(/\/api\/v3\/conversations\/c1$/);
		expect(fetch.mock.calls[0][1]).toMatchObject({ method: "PATCH", body: '{"title":"Trip"}' });
		const gone = stub(new Response(null, { status: 204 }));
		await deleteChat("c1");
		expect(gone.mock.calls[0][1]).toMatchObject({ method: "DELETE" });
	});

	it("regenerates a title, and rejects with the server's sentence", async () => {
		const fetch = stub(Response.json({ title: "Sea" }));
		expect(await regenerateChatTitle("c1")).toBe("Sea");
		expect(String(fetch.mock.calls[0][0])).toMatch(/\/api\/v3\/conversations\/c1\/title$/);
		stub(problem(409, "conflict", "You named this chat yourself."));
		await expect(regenerateChatTitle("c1")).rejects.toThrow("You named this chat yourself.");
	});

	it("shows the server's sentence, and the fallback when Cerea did not answer", () => {
		const said = new ApiV3Error(400, { code: "invalid_request", detail: "No." }, "Bad Request");
		expect(refusalMessage(said, "Failed")).toBe("No.");
		expect(refusalMessage(new ApiV3Error(502, null, "Bad Gateway"), "Failed")).toBe("Failed");
		expect(refusalMessage(new TypeError("offline"), "Failed")).toBe("offline");
	});

	it("shows an error's words, not its class name, when no fallback is given", () => {
		// A code whose sentence is not shown as such: the notice falls back to the error itself.
		const failed = new ApiV3Error(500, { code: "internal", detail: "Could not write." }, "");
		expect(refusalMessage(failed)).toBe("Could not write.");
		expect(renameRefusal(failed)).toBe("Could not write.");
	});

	it("says what a title may be when the contract refuses it", () => {
		const long = new ApiV3Error(
			400,
			{ code: "invalid_request", detail: "Off contract.", fields: ["body.title"] },
			""
		);
		expect(renameRefusal(long, "Failed")).toBe(
			"Title must be a string between 1 and 100 characters"
		);
	});
});

describe("the list of chats", () => {
	const at = "2026-12-01T10:00:00.000Z";
	const chat = {
		id: "c1",
		title: "Trip",
		titleByUser: true,
		model: "m",
		projectId: "p1",
		unread: false,
		archivedAt: null,
		updatedAt: at,
		lastActivityAt: at,
		snippet: { text: "the sea", spans: [{ start: 4, end: 7 }], from: "user", messageId: "u" },
	};

	it("reads a page, with dates and the snippet's ranges as the screens take them", async () => {
		const fetch = stub(Response.json({ items: [chat], nextCursor: "n" }));
		const page = await listChats();
		expect(String(fetch.mock.calls[0][0])).toMatch(/\/api\/v3\/conversations$/);
		expect(page).toEqual({
			nextCursor: "n",
			chats: [
				{
					id: "c1",
					title: "Trip",
					model: "m",
					updatedAt: new Date(at),
					lastActivityAt: new Date(at),
					projectId: "p1",
					titleByUser: true,
					snippet: { text: "the sea", spans: [[4, 7]], from: "user" },
				},
			],
		});
	});

	it("searches message text only when asked, though the API would by default", async () => {
		for (const content of [false, true]) {
			const fetch = stub(Response.json({ items: [], nextCursor: null }));
			await listChats({ q: "sea", content, archived: true, cursor: "n" });
			const url = new URL(String(fetch.mock.calls[0][0]), "http://x");
			expect(Object.fromEntries(url.searchParams)).toEqual({
				cursor: "n",
				archived: "true",
				q: "sea",
				content: String(content),
			});
		}
	});

	it("is empty when signed out, and fails for any other refusal", async () => {
		stub(problem(401, "unauthenticated", "Sign in to continue."));
		expect(await listChats()).toEqual({ chats: [], nextCursor: null });
		stub(problem(500, "internal", "Something went wrong."));
		await expect(listChats()).rejects.toThrow("Something went wrong.");
	});

	it("deletes them all with the confirmation the API asks for", async () => {
		const fetch = stub(Response.json({ deleted: 2 }));
		await deleteAllChats();
		expect(String(fetch.mock.calls[0][0])).toMatch(/\/api\/v3\/conversations\?confirm=delete-all$/);
		expect(fetch.mock.calls[0][1]).toMatchObject({ method: "DELETE" });
	});
});
