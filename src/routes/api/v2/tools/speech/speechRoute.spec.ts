import { beforeEach, describe, expect, it, vi } from "vitest";

const { voices, synthesize } = vi.hoisted(() => ({ voices: vi.fn(), synthesize: vi.fn() }));
vi.mock("#lib/server/speech.ts", () => ({
	listSpeechVoices: voices,
	synthesizeSpeech: synthesize,
}));
vi.mock("#lib/server/logger.ts", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));
vi.mock("#lib/server/gatewayServer.ts", () => ({
	GatewayCallFailed: class extends Error {
		constructor(
			readonly status: number,
			message: string
		) {
			super(message);
		}
	},
}));

import { GET, POST } from "./+server";

const locals = { user: { _id: "u" }, token: "tok" } as never;

function request(body?: unknown): Request {
	return new Request("http://localhost/api/v2/tools/speech", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

beforeEach(() => vi.clearAllMocks());

describe("tools speech route", () => {
	it("returns voices for the selected model", async () => {
		voices.mockResolvedValue([{ id: "af_heart", label: "Heart" }]);
		const response = await GET({
			locals,
			url: new URL("http://localhost/api/v2/tools/speech?model=kokoro"),
		} as never);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ voices: [{ id: "af_heart", label: "Heart" }] });
		expect(voices).toHaveBeenCalledWith("tok", "kokoro");
	});

	it("returns the synthesized file as bytes with playback and download headers", async () => {
		synthesize.mockResolvedValue({
			ok: true,
			audio: new Uint8Array([1, 2, 3]).buffer,
			contentType: "audio/mpeg",
			filename: "speech.mp3",
			model: "kokoro",
			voice: "af_heart",
			speed: 1.5,
			format: "mp3",
		});
		const response = await POST({
			locals,
			request: request({
				input: "Hello",
				model: "kokoro",
				voice: "af_heart",
				speed: 1.5,
				response_format: "mp3",
			}),
		} as never);
		expect(response.status).toBe(200);
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
		expect(response.headers.get("content-type")).toBe("audio/mpeg");
		expect(response.headers.get("content-disposition")).toContain("speech.mp3");
		expect(synthesize).toHaveBeenCalledWith(
			expect.objectContaining({ input: "Hello", voice: "af_heart", speed: 1.5 })
		);
	});

	it("refuses an invalid JSON body", async () => {
		const response = await POST({ locals, request: request() } as never);
		expect(response.status).toBe(400);
		expect(synthesize).not.toHaveBeenCalled();
	});
});
