/**
 * The /api content-type gate in `handle.ts` (CSRF: a body must name a type a
 * cross-site no-cors fetch cannot send) accepts `application/octet-stream`
 * on the file browser's upload-chunk route and nowhere else. Requests carry
 * an explicit content-length, as a browser's fetch adds one: `Request`
 * built from a bare body has no such header, so the gate would see no body
 * and these cases would pass for the wrong reason.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";
import { testRequest, TEST_ORIGIN } from "$lib/server/__tests__/testRequest";
import { cleanupTestData, createTestUser } from "$lib/server/api/__tests__/testHelpers";

afterEach(cleanupTestData);

const ok: RequestHandler = () => new Response("ok");
const CHUNK = "/api/v2/code/v1/workspaces/w1/files/upload/chunk?device=d&uploadId=u&offset=0";
const BYTES = new Uint8Array([1, 2, 3]);

async function post(path: string, contentType: string | null) {
	const { locals } = await createTestUser();
	return testRequest(ok, {
		method: "POST",
		path,
		body: BYTES,
		headers: {
			origin: TEST_ORIGIN,
			"content-length": String(BYTES.length),
			...(contentType ? { "content-type": contentType } : {}),
		},
		locals,
	});
}

describe("handle: upload chunk content type", () => {
	it("lets application/octet-stream through on the chunk path", async () => {
		expect((await post(CHUNK, "application/octet-stream")).status).toBe(200);
		// An encoded workspace id, as codeApi's encodeURIComponent produces.
		expect(
			(await post(CHUNK.replace("/w1/", "/code%3Aw1/"), "application/octet-stream")).status
		).toBe(200);
	});

	it("refuses application/octet-stream on any other /api path", async () => {
		for (const path of [
			"/api/v2/code/v1/workspaces/w1/files/content",
			"/api/v2/code/v1/workspaces/w1/files/upload/commit",
			"/api/v2/code/v1/workspaces/w1/files/upload/chunk/extra",
			"/api/v2/skills",
		]) {
			expect((await post(path, "application/octet-stream")).status).toBe(415);
		}
	});

	it("refuses a typeless body on the chunk path", async () => {
		expect((await post(CHUNK, null)).status).toBe(415);
	});

	it("still refuses other types on the chunk path", async () => {
		expect((await post(CHUNK, "text/plain")).status).toBe(415);
	});
});
