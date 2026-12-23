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
import {
	listSpeechVoices,
	probeSpeechModels,
	speechStatus,
	synthesizeSpeech,
	type SpeechFormat,
} from "./speech";

beforeEach(() => {
	vi.clearAllMocks();
	state.speechModel = "";
	state.gatewayUrl = "http://gw";
	get.mockResolvedValue({ data: [{ id: "speech-a", kind: "speech" }] });
	postBinary.mockResolvedValue({
		bytes: new TextEncoder().encode("audio").buffer,
		contentType: "audio/mpeg",
	});
});

describe("speech models and voices", () => {
	it("lists only speech models and normalizes voice objects", async () => {
		expect(await probeSpeechModels("tok")).toEqual({
			models: ["speech-a"],
			reachable: true,
			configured: true,
		});
		get.mockResolvedValueOnce({
			voices: [{ id: "alto", name: "Alto" }, { id: "bass", name: null }, "tenor"],
			default_voice: "bass",
		});
		expect(await listSpeechVoices("tok", "speech-a")).toEqual({
			voices: [
				{ id: "alto", label: "Alto (alto)" },
				{ id: "bass", label: "bass" },
				{ id: "tenor", label: "tenor" },
			],
			defaultVoice: "bass",
		});
	});

	it("says no speech model is set up when the gateway is too old to know the kind", async () => {
		state.speechModel = "configured";
		get.mockRejectedValue(new GatewayCallFailed(400, "Unknown model kind"));
		expect(await speechStatus("tok")).toMatchObject({
			available: false,
			reachable: true,
			default: null,
		});
	});

	it("still says the service is unreachable for other failures", async () => {
		get.mockRejectedValue(new GatewayCallFailed(502, "down"));
		expect(await speechStatus("tok")).toMatchObject({ available: false, reachable: false });
	});
});

describe("speech synthesis", () => {
	it("sends text, voice, speed and format and returns the audio bytes", async () => {
		const result = await synthesizeSpeech({
			token: "tok",
			model: "speech-a",
			input: "Hello",
			voice: "alto",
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
				model: "speech-a",
				input: "Hello",
				voice: "alto",
				speed: 1.5,
				response_format: "mp3",
			},
			expect.objectContaining({ timeoutMs: 300_000 })
		);
	});

	it("names the file for the audio that came back, not the format asked for", async () => {
		postBinary.mockResolvedValue({
			bytes: new TextEncoder().encode("RIFF").buffer,
			contentType: "audio/wav",
		});
		const result = await synthesizeSpeech({
			token: "tok",
			input: "Hello",
			speed: 1,
			format: "mp3",
		});
		expect(result).toMatchObject({ ok: true, filename: "speech.wav" });
	});

	it.each([
		{ input: " ", voice: "alto", speed: 1, format: "mp3" as SpeechFormat },
		{ input: "Hello", voice: "v".repeat(201), speed: 1, format: "mp3" as SpeechFormat },
		{ input: "Hello", voice: "alto", speed: 0, format: "mp3" as SpeechFormat },
		{ input: "Hello", voice: "alto", speed: 5, format: "mp3" as SpeechFormat },
		{ input: "Hello", voice: "alto", speed: 1, format: "docx" as SpeechFormat },
	])("refuses invalid input without calling the provider", async (options) => {
		const result = await synthesizeSpeech({ token: "tok", ...options });
		expect(result.ok).toBe(false);
		expect(postBinary).not.toHaveBeenCalled();
	});

	it.each([undefined, "", "  "])("leaves out an absent voice (%j)", async (voice) => {
		const result = await synthesizeSpeech({
			token: "tok",
			input: "Hello",
			voice,
			speed: 1,
			format: "mp3",
		});
		expect(result.ok).toBe(true);
		expect(postBinary.mock.calls[0][2]).not.toHaveProperty("voice");
	});

	it.each([
		["audio/wav", "audio/wav"],
		["Audio/MPEG; x=1, text/html", "audio/mpeg"],
		["application/octet-stream", "application/octet-stream"],
	])("serves %s as %s", async (sent, served) => {
		postBinary.mockResolvedValueOnce({ bytes: new ArrayBuffer(1), contentType: sent });
		const result = await synthesizeSpeech({ token: "tok", input: "Hi", speed: 1, format: "mp3" });
		expect(result).toMatchObject({ ok: true, contentType: served });
	});

	it.each(["text/html", "application/json", "image/svg+xml", "audio/mpeg, text/html"])(
		"refuses an upstream answer of type %s",
		async (contentType) => {
			postBinary.mockResolvedValueOnce({ bytes: new ArrayBuffer(1), contentType });
			const result = await synthesizeSpeech({ token: "tok", input: "Hi", speed: 1, format: "mp3" });
			expect(result).toMatchObject({
				ok: false,
				status: 502,
				reason: expect.stringContaining("did not return audio"),
			});
		}
	);

	it("maps a timeout to a useful error", async () => {
		postBinary.mockRejectedValueOnce(new GatewayTimeout(1000, 300_000));
		const result = await synthesizeSpeech({
			token: "tok",
			input: "Hello",
			voice: "alto",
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
			voice: "alto",
			speed: 1,
			format: "mp3",
		});
		expect(result).toMatchObject({ ok: false, status: 400, reason: "bad voice" });
	});
});
