import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteProject, listProjects } from "./projectsApi.ts";

afterEach(() => vi.unstubAllGlobals());

const asked: string[] = [];
const stub = (answer: (url: string) => Response) => {
	asked.length = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			asked.push(`${init?.method ?? "GET"} ${url}`);
			return answer(url);
		})
	);
};

describe("projectsApi", () => {
	it("reads every page of the projects", async () => {
		stub((url) =>
			url.includes("cursor=")
				? Response.json({ items: [{ id: "b" }], nextCursor: null })
				: Response.json({ items: [{ id: "a" }], nextCursor: "next one" })
		);
		expect((await listProjects()).map((p) => p.id)).toEqual(["a", "b"]);
		expect(asked).toEqual([
			"GET /api/v3/projects?limit=100",
			"GET /api/v3/projects?limit=100&cursor=next%20one",
		]);
	});

	it("says whether a delete keeps the conversations", async () => {
		stub(() => new Response(null, { status: 204 }));
		await deleteProject("p1", false);
		await deleteProject("p1", true);
		expect(asked).toEqual([
			"DELETE /api/v3/projects/p1",
			"DELETE /api/v3/projects/p1?keepConversations=true",
		]);
	});
});
