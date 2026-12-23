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
	resolveSpeechModel,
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
				{ id: "alto", label: "Alto" },
				{ id: "bass", label: "bass" },
				{ id: "tenor", label: "tenor" },
			],
			defaultVoice: "bass",
		});
	});

	it.each([
		["speech-b", "speech-b"],
		["not-mine", "speech-a"],
		["", "speech-a"],
	])("takes the configured model %j only if the user may use it", async (configured, expected) => {
		state.speechModel = configured;
		get.mockResolvedValue({
			data: [
				{ id: "speech-a", kind: "speech" },
				{ id: "speech-b", kind: "speech" },
			],
		});
		expect(await speechStatus("tok")).toMatchObject({ default: expected, available: true });
		expect(await resolveSpeechModel("tok")).toBe(expected);
	});

	it("offers nothing when the user may use no speech model, whatever is configured", async () => {
		state.speechModel = "not-mine";
		get.mockResolvedValue({ data: [] });
		expect(await speechStatus("tok")).toMatchObject({ default: null, available: false });
		expect(await resolveSpeechModel("tok")).toBeNull();
	});

	it("keeps the configured model while the catalogue cannot be reached", async () => {
		state.speechModel = "configured";
		get.mockRejectedValue(new GatewayCallFailed(502, "down"));
		expect(await speechStatus("tok")).toMatchObject({ default: "configured", available: true });
		expect(await resolveSpeechModel("tok")).toBe("configured");
	});

	it("adds the ID to a voice's name only when it says something", async () => {
		get.mockResolvedValueOnce({
			voices: [
				{ id: "alloy", name: "Alloy" },
				{ id: "nova", name: "Nova (nova)" },
				{ id: "it-1", name: "Giulia" },
				{ id: "2f1c6a3e-9b4d-4c1a-8f0e-1a2b3c4d5e6f", name: "Marco" },
				{ id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel" },
				{ id: "en-US-AvaMultilingualNeural", name: "Ava" },
				{ id: "2f1c6a3e-9b4d-4c1a-8f0e-1a2b3c4d5e6f", name: null },
			],
		});
		const { voices } = await listSpeechVoices("tok", "speech-a");
		expect(voices.map((v) => v.label)).toEqual([
			"Alloy",
			"Nova (nova)",
			"Giulia (it-1)",
			"Marco",
			"Rachel",
			"Ava (en-US-AvaMultilingualNeural)",
			"2f1c6a3e-9b4d-4c1a-8f0e-1a2b3c4d5e6f",
		]);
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
		["application/octet-stream", "audio/mpeg"],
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

	it.each([
		["mp3", "audio/mpeg", "speech.mp3"],
		["wav", "audio/wav", "speech.wav"],
		["opus", "audio/ogg", "speech.opus"],
	] as const)("serves unlabelled bytes asked as %s as %s", async (format, type, filename) => {
		postBinary.mockResolvedValueOnce({
			bytes: new ArrayBuffer(1),
			contentType: "application/octet-stream",
		});
		const result = await synthesizeSpeech({ token: "tok", input: "Hi", speed: 1, format });
		expect(result).toMatchObject({ ok: true, contentType: type, filename });
	});

	const say = () => synthesizeSpeech({ token: "tok", input: "Hi", speed: 1, format: "mp3" });

	it.each([
		["content_blocked", "This request was refused: it contains EMAIL.", ""],
		[
			"routing_refused",
			"Refused by the privacy rule 'no-pii' (pipeline 'eu'): a text.",
			" Withheld by the privacy rule 'no-pii' (pipeline 'eu').",
		],
	])("says a privacy rule, not the groups, for %s", async (code, message, detail) => {
		postBinary.mockRejectedValueOnce(new GatewayCallFailed(403, message, code));
		expect(await say()).toMatchObject({
			status: 403,
			kind: "refused",
			reason: `A privacy rule does not allow this text to be sent.${detail}`,
		});
	});

	it("says the groups for any other refusal", async () => {
		postBinary.mockRejectedValueOnce(new GatewayCallFailed(403, "no", "model_not_allowed"));
		expect(await say()).toMatchObject({ reason: expect.stringContaining("your groups") });
	});

	it("shows no status code to the user", async () => {
		postBinary.mockRejectedValueOnce(new GatewayCallFailed(503, "upstream"));
		const unavailable = await say();
		expect(unavailable).toMatchObject({ reason: expect.not.stringContaining("503") });
		postBinary.mockRejectedValueOnce(new GatewayCallFailed(400, "The gateway answered 400."));
		expect(await say()).toMatchObject({ reason: "Could not create the audio. Try again." });
	});

	it("hands the caller's signal to the gateway call", async () => {
		const { signal } = new AbortController();
		await synthesizeSpeech({ token: "tok", input: "Hi", speed: 1, format: "mp3", signal });
		expect(postBinary.mock.calls[0][3]).toMatchObject({ signal });
	});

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
