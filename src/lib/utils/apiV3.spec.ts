import { describe, expect, it, vi } from "vitest";
import { apiV3, ApiV3Error } from "./apiV3.ts";

const answering = (body: string | null, init?: ResponseInit) =>
	vi.fn<typeof fetch>(async () => new Response(body, init));

describe("apiV3", () => {
	it("sends JSON and resolves with the body", async () => {
		const fetch = answering('{"id":"a"}');
		expect(await apiV3("/conversations", { method: "POST", body: { a: 1 }, fetch })).toEqual({
			id: "a",
		});
		expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/v3\/conversations$/), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: '{"a":1}',
		});
	});

	it("resolves with nothing for an empty answer", async () => {
		expect(await apiV3("/x", { fetch: answering(null, { status: 204 }) })).toBeUndefined();
	});

	it("rejects with the problem's own sentence, code and fields", async () => {
		const problem = { detail: "No such chat.", code: "not_found", fields: ["body.a"] };
		const call = apiV3("/x", { fetch: answering(JSON.stringify(problem), { status: 404 }) });
		await expect(call).rejects.toMatchObject({
			message: "No such chat.",
			status: 404,
			code: "not_found",
			fields: ["body.a"],
		});
		await expect(call).rejects.toBeInstanceOf(ApiV3Error);
	});

	it("rejects with the status when a proxy answers", async () => {
		const fetch = answering("<html>", { status: 502, statusText: "Bad Gateway" });
		await expect(apiV3("/x", { fetch })).rejects.toMatchObject({
			message: "Bad Gateway",
			status: 502,
			code: undefined,
		});
	});
});
