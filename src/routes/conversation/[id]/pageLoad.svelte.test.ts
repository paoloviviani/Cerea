import { afterEach, describe, expect, it, vi } from "vitest";
import { load } from "./+page.ts";

const page = vi.hoisted(() => ({ params: { id: "c1" } as Record<string, string> }));
vi.mock("$app/state", () => ({ page }));

const chat = {
	id: "c1",
	title: "Open chat",
	model: "m",
	projectId: null,
	knowledgeBases: [],
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

const run = (fetch: typeof globalThis.fetch) =>
	load({
		params: { id: "c1" },
		depends: () => {},
		fetch,
		url: new URL("http://localhost/conversation/c1"),
	} as never);

const there: typeof fetch = async (input) =>
	Response.json(String(input).includes("/messages") ? { items: [] } : chat);
const gone: typeof fetch = async () => Response.json({ code: "not_found" }, { status: 404 });

describe("a chat deleted elsewhere while it is open", () => {
	afterEach(() => (page.params = { id: "c1" }));

	it("keeps the page as it is when read again, and only then", async () => {
		const first = await run(there);
		const again = await run(gone);
		expect(again).toEqual({ ...(first as object), deleted: true });
		expect((again as { messages: unknown }).messages).toBe(
			(first as { messages: unknown }).messages
		);
		// Coming to it from another page goes home, as for any chat that is not there.
		page.params = { id: "other" };
		await expect(run(gone)).rejects.toMatchObject({ status: 302 });
	});

	it("does not take a 404 that is not the API's for a deletion", async () => {
		await run(there);
		const proxy: typeof fetch = async () => new Response("Not Found", { status: 404 });
		await expect(run(proxy)).rejects.toMatchObject({ status: 302 });
	});
});
