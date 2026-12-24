import { afterEach, describe, expect, it, vi } from "vitest";
import { addDocumentPicture } from "./documentEditorApi";

describe("addDocumentPicture", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => vi.stubGlobal("fetch", realFetch));

	function stub(picture: () => Response) {
		const calls: string[] = [];
		vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
			calls.push(`${init?.method} ${String(url)}`);
			if (String(url).endsWith("/uploads")) {
				return new Response(null, { status: 201, headers: { location: "/api/v3/uploads/up1" } });
			}
			if (String(url).includes("/uploads/")) return new Response(null, { status: 204 });
			return picture();
		});
		return calls;
	}
	const file = new File(["x"], "a.png", { type: "image/png" });

	it("uploads the picture, then adds it to the chat's documents", async () => {
		const calls = stub(() =>
			Response.json({ ref: "cerea-file:abc", sha256: "abc", type: "image/png" })
		);
		expect(await addDocumentPicture("c1", file, "batch")).toBe("cerea-file:abc");
		expect(calls).toEqual([
			"POST /api/v3/uploads",
			"PATCH /api/v3/uploads/up1",
			"POST /api/v3/conversations/c1/documents/pictures",
		]);
	});

	it.each([
		["file_too_large", 413],
		["unsupported_file_type", 415],
	])("keeps the status of a %s refusal and drops the upload", async (code, status) => {
		const calls = stub(() => Response.json({ code, detail: "No." }, { status }));
		await expect(addDocumentPicture("c1", file, "batch")).rejects.toMatchObject({ status });
		expect(calls.at(-1)).toBe("DELETE /api/v3/uploads/up1");
	});
});
