import { describe, expect, it } from "vitest";
import { readTextCapped } from "./readTextCapped.ts";

/** A body of 1 KB chunks that counts what was taken from it. */
function body(chunks: number, headers: Record<string, string> = {}) {
	const taken = { bytes: 0 };
	let left = chunks;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (!left--) return controller.close();
				taken.bytes += 1024;
				controller.enqueue(new Uint8Array(1024).fill(97));
			},
		},
		{ highWaterMark: 0 }
	);
	const request = new Request("http://localhost/", {
		method: "POST",
		headers,
		body: stream,
		duplex: "half",
	} as RequestInit);
	return { request, taken };
}

const MAX = 16 * 1024;

describe("a capped body", () => {
	it("is read whole up to the cap", async () => {
		const { request } = body(16);
		expect(await readTextCapped(request, MAX)).toBe("a".repeat(MAX));
	});

	it.each([
		["no Content-Length", {}],
		["a Content-Length that says it is small", { "content-length": "10" }],
	])("stops past the cap with %s", async (_, headers) => {
		const { request, taken } = body(10_000, headers as Record<string, string>);
		expect(await readTextCapped(request, MAX)).toBeNull();
		expect(taken.bytes).toBe(MAX + 1024);
	});

	it("reads nothing of a body declared too large", async () => {
		const { request, taken } = body(100, { "content-length": "100000" });
		expect(await readTextCapped(request, MAX)).toBeNull();
		expect(taken.bytes).toBe(0);
	});

	it("is empty for a request with none", async () => {
		expect(await readTextCapped(new Request("http://localhost/"), MAX)).toBe("");
	});
});
