import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock("#lib/server/appConfig.ts", () => ({
	appConfig: { OPENAI_BASE_URL: "http://gateway.test/v1" },
}));
vi.mock("#lib/server/gatewayFetch.ts", () => ({
	gatewayFetch: fetchMock,
	pystinoRequestIdOf: () => ({}),
}));

import { gateway } from "./gatewayServer";

beforeEach(() => fetchMock.mockReset());

describe("gateway.postBinary", () => {
	it("keeps the audio bytes and response content type", async () => {
		fetchMock.mockResolvedValue(
			new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: { "content-type": "audio/mpeg" },
			})
		);
		const result = await gateway.postBinary<{ bytes: ArrayBuffer; contentType: string }>(
			"token",
			"audio/speech",
			{ input: "Hello" }
		);
		expect(new Uint8Array(result.bytes)).toEqual(new Uint8Array([1, 2, 3]));
		expect(result.contentType).toBe("audio/mpeg");
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("http://gateway.test/v1/audio/speech");
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
		expect(JSON.parse(String(init?.body))).toEqual({ input: "Hello" });
	});
});
