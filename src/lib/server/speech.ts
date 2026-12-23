/** Kokoro-compatible text to speech through the signed-in user's gateway call. */
import { isQuotaError } from "#lib/server/gatewayErrors.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import {
	gateway,
	GatewayCallFailed,
	GatewayTimeout,
	type GatewayBinary,
} from "#lib/server/gatewayServer.ts";
import { logger } from "#lib/server/logger.ts";

export const SPEECH_MAX_CHARACTERS = 10_000;
export const SPEECH_TIMEOUT_MS = 300_000;
export const SPEECH_FORMATS = ["mp3", "wav", "opus", "flac", "aac", "pcm"] as const;
export type SpeechFormat = (typeof SPEECH_FORMATS)[number];

export interface SpeechVoice {
	id: string;
	label: string;
}

export interface SpeechStatus {
	available: boolean;
	reachable: boolean;
	models: string[];
	default: string | null;
	maxCharacters: number;
}

export type SpeechResult =
	| {
			ok: true;
			audio: ArrayBuffer;
			contentType: string;
			filename: string;
			model: string;
			voice: string;
			speed: number;
			format: SpeechFormat;
	  }
	| { ok: false; status: number; reason: string; kind: string };

function failure(
	status: number,
	reason: string,
	kind = "unsupported"
): Extract<SpeechResult, { ok: false }> {
	return { ok: false, status, reason, kind };
}

export function envSpeechModel(): string | null {
	return appConfig.CHAT_SPEECH_MODEL?.trim() || null;
}

/** The speech models this user may use, and whether the catalogue answered. */
export async function probeSpeechModels(token: string): Promise<{
	models: string[];
	reachable: boolean;
	configured: boolean;
}> {
	if (!appConfig.OPENAI_BASE_URL) {
		return { models: [], reachable: false, configured: false };
	}
	try {
		const answer = await gateway.get<{
			data: { id: string; kind?: string | null }[];
		}>(token, "models?include=speech", { timeoutMs: 2000 });
		const models = answer.data.filter((card) => card.kind === "speech").map((card) => card.id);
		return { models, reachable: true, configured: true };
	} catch (err) {
		logger.warn({ err }, "speech_catalogue_unavailable");
		return { models: [], reachable: false, configured: true };
	}
}

/** Resolve an explicitly chosen model, then the environment default, then the first available one. */
export async function resolveSpeechModel(
	token: string,
	requested?: string | null
): Promise<string | null> {
	const chosen = requested?.trim();
	if (chosen) return chosen;
	const configured = envSpeechModel();
	if (configured) return configured;
	return (await probeSpeechModels(token)).models[0] ?? null;
}

export async function speechStatus(token: string | undefined): Promise<SpeechStatus> {
	if (!token) {
		return {
			available: false,
			reachable: false,
			models: [],
			default: null,
			maxCharacters: SPEECH_MAX_CHARACTERS,
		};
	}
	const probe = await probeSpeechModels(token);
	const configured = envSpeechModel();
	const defaultModel = configured || probe.models[0] || null;
	return {
		available: defaultModel !== null,
		reachable: probe.reachable,
		models: probe.models,
		default: defaultModel,
		maxCharacters: SPEECH_MAX_CHARACTERS,
	};
}

/** Read Kokoro's voice list, accepting both its object and string forms. */
export async function listSpeechVoices(token: string, model: string): Promise<SpeechVoice[]> {
	const answer = await gateway.get<{
		voices?: (string | { id: string; name?: string | null })[];
		data?: (string | { id: string; name?: string | null })[];
	}>(token, `audio/voices?model=${encodeURIComponent(model)}`, { timeoutMs: 10_000 });
	const entries = answer.voices ?? answer.data ?? [];
	return entries.map((entry) => {
		if (typeof entry === "string") return { id: entry, label: entry };
		return { id: entry.id, label: entry.name ? `${entry.name} (${entry.id})` : entry.id };
	});
}

export interface SynthesizeOptions {
	token: string | undefined;
	input: string;
	voice: string;
	speed: number;
	format: SpeechFormat;
	model?: string | null;
	billHeaders?: Record<string, string>;
}

/** Validate and synthesize one audio file as the calling user. */
export async function synthesizeSpeech(options: SynthesizeOptions): Promise<SpeechResult> {
	const { token, input, voice, speed, format } = options;
	if (!token) {
		return failure(401, "Sign in to use speech synthesis.", "no-credential");
	}
	if (!input.trim()) return failure(400, "Enter some text to speak.");
	if (input.length > SPEECH_MAX_CHARACTERS) {
		return failure(413, `Speech is limited to ${SPEECH_MAX_CHARACTERS} characters per request.`);
	}
	if (!voice.trim() || voice.length > 200) {
		return failure(400, "Choose a voice ID with at most 200 characters.");
	}
	if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) {
		return failure(400, "Speaking speed must be between 0.25 and 4.");
	}
	if (!SPEECH_FORMATS.includes(format)) return failure(400, "Choose a supported audio format.");

	const model = await resolveSpeechModel(token, options.model);
	if (!model) {
		return failure(
			503,
			"No speech model is set up. An administrator can add a Kokoro provider and speech model.",
			"no-model"
		);
	}
	if (options.model) {
		const probe = await probeSpeechModels(token);
		if (probe.reachable && !probe.models.includes(model)) {
			return failure(400, `The speech model "${model}" is not available to you.`, "refused");
		}
	}

	try {
		const answer = await gateway.postBinary<GatewayBinary>(
			token,
			"audio/speech",
			{ model, input, voice: voice.trim(), speed, response_format: format },
			{ timeoutMs: SPEECH_TIMEOUT_MS, headers: options.billHeaders }
		);
		return {
			ok: true,
			audio: answer.bytes,
			contentType: answer.contentType,
			filename: `speech.${format}`,
			model,
			voice: voice.trim(),
			speed,
			format,
		};
	} catch (err) {
		if (err instanceof GatewayTimeout) {
			return failure(504, "The speech service took too long. Try shorter text.", "unreachable");
		}
		const status = err instanceof GatewayCallFailed ? err.status : 502;
		let kind = "unreachable";
		let reason = "The speech service could not be reached. Try again in a moment.";
		if (status === 403) {
			kind = "refused";
			reason = `The speech model ${model} is not available to your groups.`;
		} else if (isQuotaError(err)) {
			reason = "Speech synthesis is unavailable because your usage quota is used up.";
		} else if (status === 429 || status >= 500) {
			reason = `The speech model ${model} is unavailable right now (the provider answered ${status}).`;
		} else if (err instanceof GatewayCallFailed) {
			kind = "refused";
			reason = err.message || reason;
		}
		logger.warn({ model, status, err }, "speech_synthesis_failed");
		return failure(status, reason, kind);
	}
}
