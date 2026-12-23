import { beforeEach, describe, expect, it, vi } from "vitest";

const { get, postBinary, state } = vi.hoisted(() => ({
	get: vi.fn(),
	postBinary: vi.fn(),
	state: { speechModel: "", gatewayUrl: "http://gw" },
}));

vi.mock("#lib/server/appConfig.ts", () => ({
	appConfig: new Proxy(
		{},
		{
			get: (_target, key: string) => {
				if (key === "OPENAI_BASE_URL") return state.gatewayUrl;
				if (key === "CHAT_SPEECH_MODEL") return state.speechModel;
				return undefined;
			},
		}
	),
}));
vi.mock("#lib/server/gatewayServer.ts", () => {
	class GatewayCallFailed extends Error {
		constructor(
			readonly status: number,
			message: string,
			readonly code?: string
		) {
			super(message);
		}
	}
	class GatewayTimeout extends GatewayCallFailed {
		constructor() {
			super(504, "timeout");
		}
	}
	return { gateway: { get, postBinary }, GatewayCallFailed, GatewayTimeout };
});
vi.mock("#lib/server/logger.ts", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));

import { GatewayCallFailed, GatewayTimeout } from "#lib/server/gatewayServer.ts";
import { listSpeechVoices, probeSpeechModels, synthesizeSpeech, type SpeechFormat } from "./speech";

beforeEach(() => {
	vi.clearAllMocks();
	state.speechModel = "";
	state.gatewayUrl = "http://gw";
	get.mockResolvedValue({ data: [{ id: "kokoro", kind: "speech" }] });
	postBinary.mockResolvedValue({
		bytes: new TextEncoder().encode("audio").buffer,
		contentType: "audio/mpeg",
	});
});

describe("speech models and voices", () => {
	it("lists only speech models and normalizes voice objects", async () => {
		expect(await probeSpeechModels("tok")).toEqual({
			models: ["kokoro"],
			reachable: true,
			configured: true,
		});
		get.mockResolvedValueOnce({ voices: [{ id: "af_heart", name: "Heart" }, "am_michael"] });
		expect(await listSpeechVoices("tok", "kokoro")).toEqual([
			{ id: "af_heart", label: "Heart (af_heart)" },
			{ id: "am_michael", label: "am_michael" },
		]);
	});
});

describe("speech synthesis", () => {
	it("sends text, voice, speed and format and returns the audio bytes", async () => {
		const result = await synthesizeSpeech({
			token: "tok",
			model: "kokoro",
			input: "Hello",
			voice: "af_heart",
			speed: 1.5,
			format: "mp3",
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(new TextDecoder().decode(result.audio)).toBe("audio");
			expect(result.contentType).toBe("audio/mpeg");
			expect(result.filename).toBe("speech.mp3");
		}
		expect(postBinary).toHaveBeenCalledWith(
			"tok",
			"audio/speech",
			{
				model: "kokoro",
				input: "Hello",
				voice: "af_heart",
				speed: 1.5,
				response_format: "mp3",
			},
			expect.objectContaining({ timeoutMs: 300_000 })
		);
	});

	it.each([
		{ input: " ", voice: "af_heart", speed: 1, format: "mp3" as SpeechFormat },
		{ input: "Hello", voice: " ", speed: 1, format: "mp3" as SpeechFormat },
		{ input: "Hello", voice: "af_heart", speed: 0, format: "mp3" as SpeechFormat },
		{ input: "Hello", voice: "af_heart", speed: 5, format: "mp3" as SpeechFormat },
		{ input: "Hello", voice: "af_heart", speed: 1, format: "docx" as SpeechFormat },
	])("refuses invalid input without calling the provider", async (options) => {
		const result = await synthesizeSpeech({ token: "tok", ...options });
		expect(result.ok).toBe(false);
		expect(postBinary).not.toHaveBeenCalled();
	});

	it("maps a timeout to a useful error", async () => {
		postBinary.mockRejectedValueOnce(new GatewayTimeout(1000, 300_000));
		const result = await synthesizeSpeech({
			token: "tok",
			input: "Hello",
			voice: "af_heart",
			speed: 1,
			format: "mp3",
		});
		expect(result).toMatchObject({ ok: false, status: 504, kind: "unreachable" });
	});

	it("maps a gateway refusal to its status and message", async () => {
		postBinary.mockRejectedValueOnce(new GatewayCallFailed(400, "bad voice"));
		const result = await synthesizeSpeech({
			token: "tok",
			input: "Hello",
			voice: "af_heart",
			speed: 1,
			format: "mp3",
		});
		expect(result).toMatchObject({ ok: false, status: 400, reason: "bad voice" });
	});
});
