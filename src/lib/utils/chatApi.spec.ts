import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiV3Error } from "./apiV3.ts";
import { changeChat, deleteChat, refusalMessage, renameRefusal } from "./chatApi.ts";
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
