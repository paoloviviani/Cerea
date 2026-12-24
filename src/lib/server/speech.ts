/** Text to speech through the gateway, as the signed-in user. */
import { isQuotaError, routingRefusal } from "#lib/server/gatewayErrors.ts";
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
	  }
	| {
			ok: false;
			status: number;
			reason: string;
			kind: string;
			/** `reason` quotes the gateway, which only the web interface may show. */
			gatewayText?: boolean;
	  };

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
	/** The gateway is too old to know speech models. */
	unsupported?: boolean;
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
		// A gateway from before speech models refuses the kind: it answered, and has none.
		if (err instanceof GatewayCallFailed && err.status === 400) {
			return { models: [], reachable: true, configured: true, unsupported: true };
		}
		logger.warn({ err }, "speech_catalogue_unavailable");
		return { models: [], reachable: false, configured: true };
	}
}

/**
 * The model used when none is picked. A listed catalogue decides which models the user may use, so
 * the environment's model counts only when it is one of them; an unreachable one cannot say.
 */
function defaultSpeechModel(probe: { models: string[]; reachable: boolean }): string | null {
	const configured = envSpeechModel();
	if (!probe.reachable) return configured;
	if (configured && probe.models.includes(configured)) return configured;
	return probe.models[0] ?? null;
}

/** An explicitly chosen model, else the default. */
export async function resolveSpeechModel(
	token: string,
	requested?: string | null
): Promise<string | null> {
	return requested?.trim() || defaultSpeechModel(await probeSpeechModels(token));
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
	const defaultModel = defaultSpeechModel(probe);
	return {
		available: defaultModel !== null,
		reachable: probe.reachable,
		models: probe.models,
		default: defaultModel,
		maxCharacters: SPEECH_MAX_CHARACTERS,
	};
}

export interface SpeechVoices {
	/** Empty when the provider lists none. */
	voices: SpeechVoice[];
	defaultVoice: string | null;
}

/** A UUID or a long run of letters and digits: nothing a user can read. */
const OPAQUE_ID =
	/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=.*\d)[a-z0-9]{16,})$/i;

/** The name, with the ID in brackets only when it tells the user something more. */
function voiceLabel(id: string, name: string | null | undefined): string {
	if (!name) return id;
	if (name.toLowerCase().includes(id.toLowerCase()) || OPAQUE_ID.test(id)) return name;
	return `${name} (${id})`;
}

/** The voices a model offers, as the gateway lists them. */
export async function listSpeechVoices(token: string, model: string): Promise<SpeechVoices> {
	const answer = await gateway.get<{
		voices?: (string | { id: string; name?: string | null })[];
		default_voice?: string | null;
	}>(token, `audio/voices?model=${encodeURIComponent(model)}`, { timeoutMs: 10_000 });
	const voices = (answer.voices ?? []).map((entry) => {
		if (typeof entry === "string") return { id: entry, label: entry };
		return { id: entry.id, label: voiceLabel(entry.id, entry.name) };
	});
	return { voices, defaultVoice: answer.default_voice ?? null };
}

/** The type to serve the upstream's answer as, or null when it is not audio. */
function audioType(contentType: string): string | null {
	const type = contentType.split(";")[0].trim().toLowerCase();
	return type === "application/octet-stream" || /^audio\/[a-z0-9.+-]+$/.test(type) ? type : null;
}

const EXTENSIONS: Record<string, SpeechFormat> = {
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/wave": "wav",
	"audio/ogg": "opus",
	"audio/opus": "opus",
	"audio/flac": "flac",
	"audio/x-flac": "flac",
	"audio/aac": "aac",
	"audio/pcm": "pcm",
	"audio/l16": "pcm",
};

/** What to serve bytes of no stated type as: without a real type Safari will not play them. */
const FORMAT_TYPES: Record<SpeechFormat, string> = {
	mp3: "audio/mpeg",
	wav: "audio/wav",
	opus: "audio/ogg",
	flac: "audio/flac",
	aac: "audio/aac",
	pcm: "audio/pcm",
};

/** Named for what came back: some models answer WAV whatever format was asked for. */
function speechFilename(contentType: string, asked: SpeechFormat): string {
	return `speech.${EXTENSIONS[contentType] ?? asked}`;
}

export interface SynthesizeOptions {
	token: string | undefined;
	input: string;
	/** Absent or empty: the provider's default voice. */
	voice?: string;
	speed: number;
	format: SpeechFormat;
	model?: string | null;
	billHeaders?: Record<string, string>;
	/** Cancelled when the user gives up. */
	signal?: AbortSignal;
}

/** Validate and synthesize one audio file as the calling user. */
export async function synthesizeSpeech(options: SynthesizeOptions): Promise<SpeechResult> {
	const { token, input, speed, format } = options;
	const voice = options.voice?.trim() ?? "";
	if (!token) {
		return failure(401, "Sign in to use text to speech.", "no-credential");
	}
	if (!input.trim()) return failure(400, "Enter some text to speak.");
	if (input.length > SPEECH_MAX_CHARACTERS) {
		return failure(413, `Speech is limited to ${SPEECH_MAX_CHARACTERS} characters per request.`);
	}
	if ((options.voice?.length ?? 0) > 200) {
		return failure(400, "A voice ID can have at most 200 characters.");
	}
	if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) {
		return failure(400, "Speaking speed must be between 0.25 and 4.");
	}
	if (!SPEECH_FORMATS.includes(format)) return failure(400, "Choose a supported audio format.");

	const requested = options.model?.trim();
	const probe = await probeSpeechModels(token);
	const model = requested || defaultSpeechModel(probe);
	if (!model) {
		return failure(503, "No speech model is set up. An administrator can add one.", "no-model");
	}
	if (requested && probe.reachable && !probe.models.includes(model)) {
		return failure(400, `The speech model "${model}" is not available to you.`, "refused");
	}

	try {
		const answer = await gateway.postBinary<GatewayBinary>(
			token,
			"audio/speech",
			{ model, input, ...(voice ? { voice } : {}), speed, response_format: format },
			{ timeoutMs: SPEECH_TIMEOUT_MS, headers: options.billHeaders, signal: options.signal }
		);
		const answered = audioType(answer.contentType);
		const contentType = answered === "application/octet-stream" ? FORMAT_TYPES[format] : answered;
		if (!contentType) {
			logger.warn({ model, contentType: answer.contentType }, "speech_answer_not_audio");
			return failure(
				502,
				"The speech service did not return audio. Ask your administrator to check the speech model."
			);
		}
		return {
			ok: true,
			audio: answer.bytes,
			contentType,
			filename: speechFilename(contentType, format),
		};
	} catch (err) {
		if (err instanceof GatewayTimeout) {
			return failure(504, "The speech service took too long. Try shorter text.", "unreachable");
		}
		const status = err instanceof GatewayCallFailed ? err.status : 502;
		let kind = "unreachable";
		let reason = "The speech service could not be reached. Try again in a moment.";
		const privacy = routingRefusal(err);
		const code = err instanceof GatewayCallFailed ? err.code : undefined;
		let gatewayText = false;
		if (privacy || code === "content_blocked") {
			kind = "refused";
			reason = "A privacy rule does not allow this text to be sent.";
			if (privacy && privacy.rule !== "unnamed") {
				const pipeline = privacy.pipeline ? ` (pipeline '${privacy.pipeline}')` : "";
				reason += ` Withheld by the privacy rule '${privacy.rule}'${pipeline}.`;
			}
		} else if (status === 403) {
			kind = "refused";
			reason = `The speech model ${model} is not available to your groups.`;
		} else if (isQuotaError(err)) {
			reason = "Text to speech is unavailable because your usage quota is used up.";
		} else if (status === 429 || status >= 500) {
			reason = `The speech model ${model} is unavailable right now. Try again in a moment.`;
		} else if (err instanceof GatewayCallFailed) {
			kind = "refused";
			// The stand-in for an answer with no message of its own is not worth showing.
			gatewayText = err.message !== `The gateway answered ${status}.`;
			reason = gatewayText ? err.message || reason : "Could not create the audio. Try again.";
		}
		logger.warn({ model, status, err }, "speech_synthesis_failed");
		return { ...failure(status, reason, kind), ...(gatewayText ? { gatewayText } : {}) };
	}
}
